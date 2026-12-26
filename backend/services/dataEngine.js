const { getDb, getDbStatus } = require('../db/database');
const PlcReader = require('./runtimeEngine').collectorAvailable() ? require('./plcReader') : null;
const Simulator = require('./simulator');
const { getAlarmOutbox } = require('./alarmOutbox');
const { assertNoPendingSiteRecovery } = require('./siteRecoveryIntent');
const { deliverTelemetry } = require('./telemetryDelivery');
const { pointAlarmReadings } = require('./pointAlarm');
const { observedSamples } = require('./pointHistory');
const { disconnectedFrame, sampleQuality, readSnapshotPoints, observedFields } = require('./pointReadQuality');
const { resolveDataMode } = require('./dataMode');
const { DEFAULT_POLICY, readPolicy, readHistoryPoints, normalizePointPolicy, DAY_MS } = require('./historyPolicy');

// Ordered within this collector, including two starts in the same millisecond.
let lastSessionId = 0;
function nextSessionId() {
    lastSessionId = Math.max(Date.now(), lastSessionId + 1);
    return lastSessionId;
}

class DataEngine {
    constructor(wsServer, options = {}) {
        this.wsServer = wsServer;
        this.writer = options.writer;
        this.fixedFactoryId = String(options.factoryId || '');
        this.isSecondary = options.isSecondary === true;
        this.displayOnly = options.displayOnly === true;
        this.factoryEngines = new Map();
        this.plcReader = null;
        this.simulator = null;
        this.currentMode = null;
        this.plcStatus = { status: 'idle', message: '未启动' };
        this.collectorStatus = {
            status: 'idle',
            message: '内置低延迟采集器未启动',
            lastFrameAt: null,
            frames: 0,
            devices: 0
        };
        this.alarmState = new Map();
        this.alarmOutboxProvider = options.alarmOutbox || getAlarmOutbox;
        this.alarmWritePending = null;
        this.alarmRetryTimer = null;
        this.alarmRetryCount = 0;
        this.alarmStorageStopped = false;
        this.eventStorageStatus = { status: 'idle', pendingEvents: 0, lastError: null };
        this.deviceSnapshots = new Map();
        this.lastMetricSnapshotAt = 0;
        this.lastMetricSavedAt = 0;
        this.metricSummary = null;
        this.metricSnapshotIntervalMs = 5000;
        this.metricWritePending = null;
        this.historyWritePending=null;this.historyRetryTimer=null;this.historyStopped=false;
        this.historyStorageStatus={status:'idle',pendingSamples:0,lastError:null};
        this.historyJournalError=null;
        this.historyGap = null;
        this.historyPolicy = { ...DEFAULT_POLICY };
        this.pointHistoryPolicies = new Map();
        this.runVersion = 0;
        this.sessionId = nextSessionId();
        this.sequence = 0;
    }

    async start({ ownFactoryOnly = false, globalSettings = null, factoryRow = null } = {}) {
        assertNoPendingSiteRecovery();
        const runVersion = ++this.runVersion;
        this.sessionId = nextSessionId();
        this.sequence = 0;
        this.alarmStorageStopped = false;
        this.historyStopped=false;
        clearTimeout(this.historyRetryTimer);this.historyRetryTimer=null;
        clearTimeout(this.alarmRetryTimer);
        this.alarmRetryTimer = null;
        if (!ownFactoryOnly) await this._stopSecondaryEngines();
        this._stopSources();
        this.deviceSnapshots.clear();
        this.alarmState.clear();
        this.lastMetricSnapshotAt = 0;
        this.lastMetricSavedAt = 0;
        this.metricSummary = null;
        this.currentMode = null;
        const db = await getDb();
        if (runVersion !== this.runVersion) return;
        const activeFactory = this.fixedFactoryId ? null : await db.get('SELECT value FROM settings WHERE `key` = ?', ['active_factory_id']);
        if (runVersion !== this.runVersion) return;
        const factoryId = this.fixedFactoryId || String(activeFactory?.value || 'factory_default');
        if (this.activeFactoryId !== factoryId) {
            this.historyGap = null;
            this.historyJournalError = null;
        }
        this.activeFactoryId = factoryId;
        this._flushPointSamples().catch(()=>{});
        const factory = factoryRow || await db.get('SELECT collection_enabled FROM factories WHERE id = ?', [factoryId]);
        if (runVersion !== this.runVersion) return;
        let sharedSettings = globalSettings;
        if (Number(factory?.collection_enabled ?? 1) === 0) {
            if (this.displayOnly) this.currentMode = 'external';
            // Disabling new reads must not strand already committed alarms.
            this._drainAlarmEvents().catch(() => {});
            this.plcStatus = { status: 'stopped', message: '工厂采集已停用', timestamp: Date.now() };
            this.collectorStatus = { status: 'stopped', message: '工厂采集已停用', lastFrameAt: null, frames: 0, devices: 0 };
            if (!this.isSecondary && !ownFactoryOnly) await this._startSecondaryEngines(db, runVersion, sharedSettings);
            return;
        }
        if (!sharedSettings) {
            const rows = await db.all('SELECT * FROM settings');
            if (runVersion !== this.runVersion) return;
            sharedSettings = {};
            rows.forEach(r => { sharedSettings[r.key] = r.value; });
        }
        const settings = { ...sharedSettings };
        const factoryRows = await db.all('SELECT `key`, value FROM factory_settings WHERE factory_id = ?', [factoryId]);
        if (runVersion !== this.runVersion) return;
        factoryRows.forEach(row => { settings[row.key] = row.value; });
        if (!await this._loadHistoryPolicies(db, factoryId, runVersion)) return;
        this._drainAlarmEvents().catch(() => {});

        const mode = this._normalizeMode(settings.data_mode);
        this.currentMode = mode;
        console.log(`\n[DataEngine] 启动，模式: ${mode}`);

        try {
            switch (mode) {
                case 'external':
                    this.plcStatus = { status: 'idle', message: '外部接口模式', timestamp: Date.now() };
                    this.collectorStatus = { status: 'idle', message: '外部接口模式', lastFrameAt: null, frames: 0, devices: 0 };
                    break;
                case 'integrated_plc':
                    await this._startIntegratedPlcMode();
                    break;
                case 'simulation':
                    await this._startSimulationMode(sharedSettings);
                    break;
                default: throw new Error('数据来源无效');
            }
        } catch (error) {
            if (runVersion === this.runVersion) {
                this._stopSources();
                this.currentMode = null;
                this.plcStatus = { status: 'error', message: error.message, timestamp: Date.now() };
                this.collectorStatus = { ...this.collectorStatus, ...this.plcStatus };
            }
            throw error;
        }
        if (!this.isSecondary && !ownFactoryOnly && runVersion === this.runVersion) await this._startSecondaryEngines(db, runVersion, sharedSettings);
        if (runVersion === this.runVersion) this.configLoadedAt = Date.now();
    }

    async _loadHistoryPolicies(db, factoryId, runVersion = this.runVersion) {
        const policy = await readPolicy(db, factoryId), points = await readHistoryPoints(db, factoryId);
        if (runVersion !== this.runVersion) return false;
        this.historyPolicy = policy;
        this.pointHistoryPolicies = new Map(points.map(p => [String(p.id), {
            ...normalizePointPolicy({mode:p.history_mode ?? 'recent',days:p.history_days ?? 30}), deviceId:String(p.device_id)
        }]));
        return true;
    }

    async _startSecondaryEngines(db, runVersion, globalSettings = null) {
        const factories = await db.all('SELECT id, collection_enabled FROM factories');
        if (runVersion !== this.runVersion) return;
        let sharedSettings = globalSettings;
        if (!sharedSettings && factories.some(factory => String(factory.id) !== this.activeFactoryId && Number(factory.collection_enabled ?? 1) !== 0)) {
            const rows = await db.all('SELECT * FROM settings');
            if (runVersion !== this.runVersion) return;
            sharedSettings = {};
            rows.forEach(r => { sharedSettings[r.key] = r.value; });
        }
        const silentWs = { broadcastDeviceData() {}, broadcastStatus() {} };
        await Promise.all(factories.filter(factory => String(factory.id) !== this.activeFactoryId).map(async factory => {
            const id = String(factory.id);
            const engine = new DataEngine(silentWs, { factoryId: id, isSecondary: true, displayOnly: this.displayOnly, writer: this.writer });
            this.factoryEngines.set(id, engine);
            try { await engine.start({ globalSettings: sharedSettings, factoryRow: factory }); }
            catch (error) { console.warn(`[DataEngine] 工厂 ${id} 采集启动失败:`, error.message); }
            if (runVersion !== this.runVersion) engine.stop();
        }));
    }

    async setFactoryCollectionEnabled(factoryId) {
        const id = String(factoryId);
        let engine = id === this.activeFactoryId ? this : this.factoryEngines.get(id);
        if (!engine) {
            engine = new DataEngine({ broadcastDeviceData() {}, broadcastStatus() {} }, { factoryId: id, isSecondary: true, displayOnly: this.displayOnly, writer: this.writer });
            this.factoryEngines.set(id, engine);
        }
        const previous = [...engine.deviceSnapshots.values()];
        const previousMode = engine.currentMode;
        // Read the persisted switch in start(), not an out-of-order IPC value.
        // Keep every other factory's readers, timers and metric state intact.
        await engine.start({ ownFactoryOnly: true });
        if (engine.collectorStatus.status === 'stopped' || previousMode !== engine.currentMode) {
            const missing = previous.filter(device => !engine.deviceSnapshots.has(device.furnace_id));
            if (missing.length) engine.wsServer.broadcastDeviceData(missing.map(disconnectedFrame));
        }
        return { factoryId: id, status: engine.getStatus() };
    }

    async reloadFactoryConfiguration(factoryId) {
        const id = String(factoryId), source = id === this.activeFactoryId ? this : this.factoryEngines.get(id);
        if (!source) return this.setFactoryCollectionEnabled(id);
        const previousIds = [...source.deviceSnapshots.keys()];
        const db = await getDb();
        const factory = await db.get('SELECT collection_enabled FROM factories WHERE id=?', [id]);
        const local = await db.get('SELECT value FROM factory_settings WHERE factory_id=? AND `key`=?', [id,'data_mode']);
        const mode = source._normalizeMode(local?.value ?? (await db.get('SELECT value FROM settings WHERE `key`=?', ['data_mode']))?.value);
        // Configuration reloads deliberately keep the running reader/timers;
        // retention policy must still refresh before the next sampling frame.
        if (!await source._loadHistoryPolicies(db, id)) return {factoryId:id,status:source.getStatus(),removedDeviceIds:[]};
        if (Number(factory?.collection_enabled ?? 1) !== 0 && source.currentMode === mode && source.plcReader) {
            await source.plcReader.reloadConfiguration(); source.configLoadedAt = Date.now();
        } else if (Number(factory?.collection_enabled ?? 1) !== 0 && source.currentMode === mode && mode === 'simulation' && source.simulator) {
            await source.simulator.reloadConfiguration(); source.configLoadedAt = Date.now();
        } else await source.start({ ownFactoryOnly: true });
        const present = source.plcReader ? new Set(source.plcReader.deviceStatus.keys()) : new Set((source.simulator?.devices || []).map(d => d.id));
        for (const key of source.deviceSnapshots.keys()) if (!present.has(key)) source.deviceSnapshots.delete(key);
        for (const key of source.alarmState.keys()) if (!present.has(key)) source.alarmState.delete(key);
        return { factoryId:id, status:source.getStatus(), removedDeviceIds:previousIds.filter(key => !present.has(key)) };
    }

    _stopSecondaryEngines() {
        const stopping = [...this.factoryEngines.values()].map(engine => engine.stop());
        this.factoryEngines.clear();
        return Promise.allSettled(stopping);
    }

    getFactoryStatuses() {
        const result = {};
        if (this.activeFactoryId) result[this.activeFactoryId] = { ...this.getStatus(), lastMetricSnapshotAt: this.lastMetricSnapshotAt, lastMetricSavedAt: this.lastMetricSavedAt, metricSummary: this.metricSummary };
        for (const [id, engine] of this.factoryEngines) result[id] = { ...engine.getStatus(), lastMetricSnapshotAt: engine.lastMetricSnapshotAt, lastMetricSavedAt: engine.lastMetricSavedAt, metricSummary: engine.metricSummary };
        return result;
    }

    _stopSources() {
        const reader = this.plcReader;
        const simulator = this.simulator;
        this.plcReader = null;
        this.simulator = null;
        reader?.stop();
        simulator?.stop();
        this.deviceSnapshots.clear();
        this.alarmState.clear();
        this.lastMetricSnapshotAt = 0;
        this.lastMetricSavedAt = 0;
        this.metricSummary = null;
    }

    stop() {
        this.runVersion += 1;
        this.alarmStorageStopped = true;
        this.historyStopped=true;clearTimeout(this.historyRetryTimer);this.historyRetryTimer=null;
        clearTimeout(this.alarmRetryTimer);
        this.alarmRetryTimer = null;
        const secondaryStopping = this._stopSecondaryEngines();
        this._stopSources();
        this.currentMode = null;
        this.plcStatus = { status: 'stopped', message: '采集器已停止', timestamp: Date.now() };
        this.collectorStatus = { ...this.collectorStatus, ...this.plcStatus };
        console.log('[DataEngine] 所有数据源已停止');
        return Promise.allSettled([secondaryStopping, this.alarmWritePending, this.metricWritePending, this.historyWritePending]);
    }

    async restart() {
        console.log('[DataEngine] 正在重启数据引擎...');
        this.stop();
        const runVersion = this.runVersion;
        await new Promise(resolve => setTimeout(resolve, 500));
        if (runVersion !== this.runVersion) return;
        await this.start();
    }

    getStatus() {
        const observedAt = Date.now();
        const simulationDevices = this.currentMode === 'simulation' ? this._simulationDeviceStatuses(observedAt) : null;
        return {
            observedAt,
            configLoadedAt: this.configLoadedAt || null,
            configuredDevices: simulationDevices ? simulationDevices.length : this.plcReader?.deviceStatus?.size ?? 0,
            mode: this.currentMode,
            plcStatus: simulationDevices ? { ...this.plcStatus, devices: simulationDevices } : this.plcStatus,
            collectorStatus: this.collectorStatus,
            eventStorageStatus: { ...this.eventStorageStatus },
            historyStorageStatus:{...this.historyStorageStatus,retention:'configured',policy:{...this.historyPolicy},
                gap:this.historyGap ? { ...this.historyGap } : null}
        };
    }

    _simulationStatusContext(observedAt) {
        const simulator = this.simulator;
        const interval = Number(simulator?.pollIntervalMs);
        const freshnessMs = Math.max(6000, (Number.isFinite(interval) && interval >= 100 && interval <= 60000 ? interval : 2000) * 3);
        const plcState = String(this.plcStatus?.status || '').toLowerCase();
        const collectorState = String(this.collectorStatus?.status || '').toLowerCase();
        const stopped = !simulator || simulator.stopped === true || ['stopped', 'stopping', 'disabled'].includes(plcState)
            || ['stopped', 'stopping', 'disabled'].includes(collectorState);
        const failed = ['error', 'offline', 'disconnected'].includes(plcState)
            || ['error', 'offline', 'disconnected', 'recovering', 'unresponsive'].includes(collectorState);
        const running = !stopped && !failed && ['simulating', 'connected'].includes(plcState);
        return { observedAt, freshnessMs, stopped, failed, running };
    }

    _simulationDeviceStatus(device, context) {
        const deviceId = String(device?.id ?? '').trim();
        if (!deviceId) return null;
        const { observedAt, freshnessMs, stopped, failed, running } = context;
        const stored = this.deviceSnapshots.get(deviceId);
        // A configured device is never assigned a different device's last
        // frame, and snapshot counts cannot identify which devices work.
        const snapshot = String(stored?.furnace_id ?? '') === deviceId ? stored : null;
        const rawTimestamp = snapshot?.timestamp;
        const timestamp = rawTimestamp == null || rawTimestamp === '' ? NaN : Number.isFinite(Number(rawTimestamp))
            ? Number(rawTimestamp) : Date.parse(rawTimestamp);
        const lastReadAt = Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
        const qualityValues = Object.values(snapshot?.quality || {}).flatMap(group => Object.values(group || {}));
        const reportedQuality = snapshot ? this._deviceQuality(snapshot) : 'good';
        const quality = reportedQuality !== 'good' ? reportedQuality
            : !qualityValues.length || qualityValues.some(value => value !== 'good') ? 'unknown' : 'good';
        const stale = lastReadAt !== null && (lastReadAt > observedAt || observedAt - lastReadAt > freshnessMs);
        let status = 'starting', connectionQuality = 'unknown';
        if (stopped) { status = 'stopped'; connectionQuality = 'bad'; }
        else if (failed || snapshot?.status?.online === false || quality === 'bad') { status = 'error'; connectionQuality = 'bad'; }
        else if (stale || quality === 'stale') { status = 'stale'; connectionQuality = 'stale'; }
        else if (running && lastReadAt !== null && quality === 'good') { status = 'connected'; connectionQuality = 'good'; }
        return { deviceId, deviceName: String(device.name || deviceId), status, quality: connectionQuality, lastReadAt, freshnessMs };
    }

    _simulationDeviceStatuses(observedAt) {
        const context = this._simulationStatusContext(observedAt);
        const seen = new Set();
        return (this.simulator?.devices || []).flatMap(device => {
            const deviceId = String(device?.id ?? '').trim();
            if (!deviceId || seen.has(deviceId)) return [];
            seen.add(deviceId);
            const row = this._simulationDeviceStatus(device, context);
            return row ? [row] : [];
        });
    }

    getPointRuntimeValues(deviceId, points = []) {
        if (this.currentMode === 'integrated_plc' && this.plcReader?.getPointRuntimeValues) {
            return { ...this.plcReader.getPointRuntimeValues(deviceId, points), sourceMode: this.currentMode };
        }

        let deviceStatus = null;
        if (this.currentMode === 'simulation') {
            const device = this.simulator?.devicesById?.get(String(deviceId))
                || (this.simulator?.devices || []).find(item => String(item?.id) === String(deviceId));
            deviceStatus = device ? this._simulationDeviceStatus(device, this._simulationStatusContext(Date.now())) : null;
        } else {
            deviceStatus = (this.plcStatus?.devices || []).find(device => device.deviceId === deviceId) || null;
        }
        return readSnapshotPoints(this.deviceSnapshots.get(deviceId), deviceId, points, {
            mode:this.currentMode, deviceStatus, stopped:this.simulator?.stopped,
            pollMs:this.simulator?.pollIntervalMs || 0
        });
    }

    setSimulationPointValue(point, value, reset = false, factoryId = '') {
        const id = String(factoryId || this.activeFactoryId || ''), source = id === this.activeFactoryId ? this : this.factoryEngines.get(id);
        if (!source || source.currentMode !== 'simulation' || !source.simulator || source.simulator.stopped) throw new Error('仅运行中的模拟模式允许修改模拟值；不会写入 PLC');
        return source.simulator.setPointValue(point, value, reset);
    }

    _normalizeMode(mode) {
        return resolveDataMode(mode, !this.displayOnly && !!PlcReader);
    }

    _publishRealtimeData(deviceDataArray) {
        if (!Array.isArray(deviceDataArray) || deviceDataArray.length === 0) return;
        const factoryId = this.activeFactoryId || this.fixedFactoryId || 'factory_default';
        if (!['integrated_plc','simulation'].includes(this.currentMode)) return;
        deviceDataArray = deviceDataArray.filter(frame => frame?.furnace_id &&
            (frame.sessionId == null || frame.sessionId === this.sessionId) &&
            (!frame.sourceMode || frame.sourceMode === this.currentMode) &&
            (!frame.factoryId || String(frame.factoryId) === String(factoryId)));
        if (!deviceDataArray.length) return;
        const now = Date.now();
        const alarmsByDevice = new Map();
        for (const device of deviceDataArray) {
            device.factoryId = String(factoryId);
            device.sourceMode = this.currentMode;
            device.sessionId = this.sessionId;
            device.sequence = ++this.sequence;
            // Merged slow fields retain the sequence of their own scan.
            const scanned = device[observedFields] || device.pointMeta;
            const connection = device.communicationOnline == null ? device.status : {online:device.communicationOnline};
            if (scanned) for (const [key,meta] of Object.entries(scanned)) {
                if (!meta.id) continue;
                meta.sampleSequence = device.sequence;
                const dot = key.indexOf('.'), group = key.slice(0,dot), field = key.slice(dot+1);
                const qualities = device.quality?.[group];
                if (qualities?.[field] !== 'good') continue;
                const value = device[group]?.[field];
                qualities[field] = (meta.sourceMode && meta.sourceMode !== this.currentMode)
                    || value == null || (typeof value === 'number' && !Number.isFinite(value)) ? 'bad'
                    : sampleQuality('good',meta.timestamp,meta.sample_interval_ms,connection,now);
            }
            const pointAlarms = pointAlarmReadings(device,now);
            alarmsByDevice.set(device, pointAlarms);
            if (pointAlarms.length) {
                const active = pointAlarms.some(point => point.alarm === true);
                const unknown = pointAlarms.some(point => point.alarm === null);
                device.alarmSummary = { active: active ? true : unknown ? null : false, quality: !active && unknown ? 'stale' : 'good' };
                // A configured status.alarm is also a raw point reading; don't overwrite
                // it with an aggregate boolean (e.g. an inverted =0 or numeric threshold).
                if (!device.pointMeta?.['status.alarm']) {
                    device.status = { ...device.status, alarm: device.alarmSummary.active };
                    device.quality = { ...device.quality, status: { ...device.quality?.status, alarm: device.alarmSummary.quality } };
                }
            }
            this.deviceSnapshots.set(device.furnace_id, device);
        }
        const snapshots = [...this.deviceSnapshots.values()];
        // A failure/disconnect frame (communicationOnline === false and all-bad
        // quality) must never overwrite collectorStatus back to 'connected' or
        // fabricate a fresh lastFrameAt timestamp.
        const hasLiveFrame = deviceDataArray.some(device => device?.communicationOnline === true
            || (device?.communicationOnline !== false && this._deviceQuality(device) !== 'bad'));

        this.collectorStatus = {
            ...this.collectorStatus,
            ...(hasLiveFrame ? {
                status: 'connected',
                message: `内置采集器数据正常 (${snapshots.length} 台设备)`,
                lastFrameAt: Date.now()
            } : {}),
            frames: this.collectorStatus.frames + 1,
            devices: snapshots.length
        };

        // Persist observed alarm edges first; history and display consume
        // these very same committed frames, never a second protocol read.
        this._recordAlarmEvents(deviceDataArray, alarmsByDevice).catch(() => {});
        // Collector IPC must not wait for history encoding or database delivery.
        // A failed display transport must not prevent journaling the scan.
        try { this.wsServer.broadcastDeviceData(deviceDataArray); }
        catch (error) { console.warn('[DataEngine] 实时帧发送失败:', error.message); }
        if (!this.historyStopped) {
            let uncommitted = 0;
            try {
                const records=observedSamples(factoryId,deviceDataArray,this.currentMode,this.historyPolicy,this.pointHistoryPolicies,!!this.writer);
                if (records.length) {
                    uncommitted = records.length;
                    const journal = this.alarmOutboxProvider();
                    if (this.writer) journal.recordFrame(factoryId, records);
                    else journal.recordSamples(factoryId, records);
                    uncommitted = 0;
                    if (this.historyGap?.paused) {
                        this.historyGap.paused = false;
                        console.warn('[PointHistory] 历史写入恢复，本次运行未入队采样数:', this.historyGap.samples);
                    }
                    this.historyJournalError = null;
                    // Keep journaling every observation, but let the scheduled
                    // retry own delivery while the business DB is unavailable.
                    if (journal.pendingSamples) this.historyStorageStatus.pendingSamples = journal.pendingSamples(factoryId);
                    const backingOff = this.historyRetryTimer && this.historyStorageStatus.status === 'error';
                    if (!backingOff && !this.historyWritePending) {
                        this._flushPointSamples().catch(() => {});
                    }
                }
            } catch (error) {
                if (uncommitted) {
                    this.historyGap = { samples:(this.historyGap?.samples || 0) + uncommitted,
                        firstAt:this.historyGap?.firstAt || now, lastAt:now, paused:true, reason:error.message };
                }
                if (this.historyJournalError !== error.message)
                    console.warn('[PointHistory] 原始采样持久记录失败:', error.message);
                this.historyJournalError = error.message;
                this.historyStorageStatus = { status:'error', stage:'journal',
                    pendingSamples:this.historyStorageStatus.pendingSamples, lastError:error.message };
            }
        }
        this._recordMetrics(snapshots).catch(e => {
            console.warn('[DataEngine] 指标快照写入失败:', e.message);
        });
    }

    _recordMetrics(deviceDataArray) {
        // A slow/unavailable database must not create one pending write per
        // snapshot interval. The next live frame retries after this write ends.
        if (this.metricWritePending) return Promise.resolve();
        const pending = this._writeMetrics(deviceDataArray);
        this.metricWritePending = pending.finally(() => {
            if (this.metricWritePending === tracked) this.metricWritePending = null;
        });
        const tracked = this.metricWritePending;
        return tracked;
    }

    _deliver(type, payload, active) {
        return this.writer ? this.writer.send(type, payload)
            : deliverTelemetry({ getDb, getDbStatus }, type, payload, active);
    }

    _flushPointSamples() {
        if(this.historyStopped)return Promise.resolve();
        if(this.historyWritePending)return this.historyWritePending;
        const factoryId=this.activeFactoryId || this.fixedFactoryId || 'factory_default';
        const tracked=(async()=>{
            const journal=this.alarmOutboxProvider();
            if(typeof journal.sampleBatch!=='function')return;
            try {
                for(let batch=0;batch<16 && !this.historyStopped;batch++) {
                    journal.checkHistoryCapacity?.();
                    const records = journal.sampleBatch(factoryId, 128);
                    const blocks = !records.length && journal.historyBlocks?.(factoryId, this.writer ? 4096 : 1024);
                    if (!records.length && !blocks?.length) break;
                    if (blocks) await this._deliver('block', { factoryId, blocks });
                    else await this._deliver('history', records);
                    // The business transaction above is durable before any
                    // queue removal. Lost batch acknowledgements replay safely
                    // through sample_key deduplication on the next attempt.
                    if (blocks) journal.acknowledgeBlock(factoryId, blocks);
                    else journal.acknowledgeSamples(records);
                    this.historyStorageStatus.pendingSamples = journal.pendingSamples(factoryId);
                    await new Promise(resolve=>setImmediate(resolve));
                }
                this.historyStorageStatus=this.historyJournalError?{status:'error',stage:'journal',pendingSamples:journal.pendingSamples(factoryId),lastError:this.historyJournalError}:{status:'healthy',pendingSamples:journal.pendingSamples(factoryId),lastError:null};
            }catch(error){this.historyStorageStatus={status:'error',pendingSamples:journal.pendingSamples(factoryId),lastError:error.message};}
            finally {
                if(!this.historyStopped && (this.historyStorageStatus.pendingSamples || this.historyStorageStatus.status==='error')) {
                    clearTimeout(this.historyRetryTimer);this.historyRetryTimer=setTimeout(()=>{this.historyRetryTimer=null;this._flushPointSamples().catch(()=>{});},this.historyStorageStatus.status==='error'?3000:10);this.historyRetryTimer.unref?.();
                }
            }
        })().finally(()=>{if(this.historyWritePending===tracked)this.historyWritePending=null;});
        this.historyWritePending=tracked;return tracked;
    }

    async _writeMetrics(deviceDataArray) {
        const runVersion = this.runVersion;
        const now = Date.now();
        if (now - this.lastMetricSnapshotAt < this.metricSnapshotIntervalMs) return;
        this.lastMetricSnapshotAt = now;

        const factoryId = this.activeFactoryId || 'factory_default';
        const deviceIsOnline = (d) => Boolean(this.plcReader?.deviceStatus?.get(d.furnace_id)?.online
            ?? d.communicationOnline ?? (this._deviceQuality(d) !== 'bad'));
        const validStatusField = (d, field, online) => {
            if (!online) return null;
            const quality = d.quality?.status?.[field];
            if (quality && quality !== 'good') return null;
            const meta = d.pointMeta?.[`status.${field}`];
            if (meta && Number.isFinite(Number(meta.timestamp)) && Number(meta.timestamp) > 0) {
                if (sampleQuality(quality || 'good', Number(meta.timestamp), meta.sample_interval_ms, { online }, now) !== 'good') return null;
            }
            return d.status?.[field];
        };
        const hasActiveDeviceAlarm = (d, online) => {
            if (!online) return false;
            const pointAlarms = pointAlarmReadings(d, now);
            if (pointAlarms.length) return pointAlarms.some(point => point.alarm === true);
            if (d.alarmSummary) return d.alarmSummary.quality === 'good' && d.alarmSummary.active === true;
            return !!validStatusField(d, 'alarm', online);
        };
        const totalDevices = deviceDataArray.length;
        let runningDevices = 0;
        let alarmDevices = 0;
        let onlineDevices = 0;
        for (const d of deviceDataArray) {
            const online = deviceIsOnline(d);
            if (!online) continue;
            onlineDevices += 1;
            if (validStatusField(d, 'running', online)) runningDevices += 1;
            if (hasActiveDeviceAlarm(d, online)) alarmDevices += 1;
        }
        // No approved production sources/formulas. Explicit NULL avoids the
        // legacy column defaults turning missing business data into zero.
        this.metricSummary = { runningDevices, alarmDevices, onlineDevices, totalDevices };
        if (this.historyPolicy.metricMode === 'off') return;
        if (this.writer) this.alarmOutboxProvider().checkHistoryCapacity?.();
        await this._deliver('metrics', [
            factoryId,
            null, null, null, null,
            runningDevices,
            alarmDevices,
            onlineDevices,
            totalDevices,
            this.historyPolicy.metricMode === 'permanent' ? null : now + this.historyPolicy.metricDays * DAY_MS
        ], () => runVersion === this.runVersion);
        if (runVersion === this.runVersion) {
            this.lastMetricSavedAt = Date.now();
        }
    }

    _recordAlarmEvents(deviceDataArray, alarmsByDevice) {
        if (this.alarmStorageStopped) return Promise.resolve();
        try { assertNoPendingSiteRecovery(); }
        catch (error) { this._alarmStorageFailure(error, 'recovery'); return Promise.reject(error); }
        const factoryId = this.activeFactoryId || this.fixedFactoryId || 'factory_default';
        try {
            const records = [];
            for (const device of deviceDataArray) {
                if (!device.furnace_id) continue;
                const pointAlarms = alarmsByDevice?.get(device) ?? pointAlarmReadings(device);
                if (pointAlarms.length) {
                    records.push(...pointAlarms.filter(point => point.observed && point.alarm !== null));
                    continue; // No duplicate device-total event for configured trigger points.
                }
                if (device.communicationOnline === false || device.status?.alarm == null) continue;
                const statusAlarmQuality = device.quality?.status?.alarm;
                if (statusAlarmQuality ? statusAlarmQuality !== 'good' : this.currentMode === 'integrated_plc') continue;
                if (this.eventStorageStatus.status !== 'error' && this.alarmState.get(device.furnace_id) === !!device.status.alarm) continue;
                records.push({ deviceId: String(device.furnace_id), deviceName: String(device.furnace_name || device.furnace_id).slice(0, 180),
                    alarm: !!device.status.alarm, quality: this._deviceQuality(device), occurredAt: Date.now() });
            }
            if (!records.length) return Promise.resolve();
            for (const record of records) record.sourceMode = this.currentMode;
            const outbox = this.alarmOutboxProvider();
            const added = outbox.record(factoryId, records);
            for (const record of records) if (!record.pointId) this.alarmState.set(record.deviceId, record.alarm);
            this.eventStorageStatus.pendingEvents = outbox.pending(factoryId);
            // Unchanged samples never create pending Promise chains or retain
            // full PLC frames while the business database is blocked.
            const replayed = this.eventStorageStatus.heldBatches || this.eventStorageStatus.volatileBatches;
            if (replayed) {
                clearTimeout(this.alarmRetryTimer);
                this.alarmRetryTimer = null;
            }
            if ((!added && !replayed) || this.alarmWritePending || this.alarmRetryTimer) return Promise.resolve();
            return this._drainAlarmEvents();
        } catch (error) {
            this._alarmStorageFailure(error, 'journal');
            this._scheduleAlarmRetry();
            return Promise.reject(error);
        }
    }

    _alarmStorageFailure(error, stage) {
        const message = `${stage}: ${error.message}`;
        if (this.eventStorageStatus.lastError !== message) console.warn('[DataEngine] 报警事件持久化降级:', message);
        this.eventStorageStatus = { ...this.eventStorageStatus, status: 'error', lastError: message, failedAt: Date.now(),
            heldBatches: error.heldBatches ?? this.eventStorageStatus.heldBatches ?? 0,
            volatileBatches: error.volatileBatches ?? this.eventStorageStatus.volatileBatches ?? 0,
            unpersistedBatches: (this.eventStorageStatus.unpersistedBatches || 0) + (error.alarmNotPersisted ? 1 : 0) };
    }

    _scheduleAlarmRetry() {
        if (this.alarmStorageStopped || this.alarmRetryTimer) return;
        const delay = Math.min(60000, 1000 * 2 ** Math.min(this.alarmRetryCount++, 6));
        this.alarmRetryTimer = setTimeout(() => {
            this.alarmRetryTimer = null;
            this._drainAlarmEvents().catch(() => {});
        }, delay);
        this.alarmRetryTimer.unref?.();
    }

    _drainAlarmEvents() {
        if (this.alarmStorageStopped || this.alarmWritePending || this.alarmRetryTimer) return Promise.resolve();
        try { assertNoPendingSiteRecovery(); }
        catch (error) { this._alarmStorageFailure(error, 'recovery'); return Promise.reject(error); }
        const runVersion = this.runVersion;
        const factoryId = this.activeFactoryId || this.fixedFactoryId || 'factory_default';
        let outbox;
        const pending = (async () => {
            outbox = this.alarmOutboxProvider();
            while (!this.alarmStorageStopped && runVersion === this.runVersion) {
                if (outbox.replayHeld?.(factoryId, 16) === false) {
                    await new Promise(resolve => setImmediate(resolve));
                    continue;
                }
                this.eventStorageStatus.heldBatches = 0;
                this.eventStorageStatus.volatileBatches = 0;
                const batch = outbox.batch(factoryId, 32);
                if (!batch.length) break;
                for (const event of batch) {
                    if (this.alarmStorageStopped || runVersion !== this.runVersion) return;
                    const active = () => !this.alarmStorageStopped && runVersion === this.runVersion;
                    await this._deliver('alarm', event, active);
                    if (!active()) return; // leave committed but unconfirmed rows for idempotent replay
                    outbox.acknowledge(event);
                }
                await new Promise(resolve => setImmediate(resolve));
            }
            this.alarmRetryCount = 0;
            const missing = this.eventStorageStatus.unpersistedBatches || 0;
            this.eventStorageStatus = { status: missing ? 'error' : 'healthy', pendingEvents: outbox.pending(factoryId),
                heldBatches: 0, volatileBatches: 0, unpersistedBatches: missing,
                lastError: missing ? '存在未持久化报警批次，请核查' : null, lastSavedAt: Date.now() };
        })().catch(error => {
            this._alarmStorageFailure(error, outbox ? 'delivery' : 'journal');
            if (runVersion === this.runVersion) this._scheduleAlarmRetry();
            throw error;
        }).finally(() => {
            if (this.alarmWritePending === pending) this.alarmWritePending = null;
            if (!this.alarmStorageStopped && runVersion !== this.runVersion) this._drainAlarmEvents().catch(() => {});
        });
        this.alarmWritePending = pending;
        return pending;
    }

    _deviceQuality(deviceData) {
        const groups = deviceData.quality || {};
        const values = Object.values(groups).flatMap(group => Object.values(group || {}));
        if (values.includes('bad')) return 'bad';
        if (values.includes('stale')) return 'stale';
        return 'good';
    }


    async _startIntegratedPlcMode() {
        if (this.displayOnly) throw new Error('请先安装采集插件');
        if (!PlcReader) throw new Error('采集插件实现缺失');
        console.log('[DataEngine] 内置低延迟采集模式: PLC -> 后端采集器 -> WebSocket');
        const runVersion = this.runVersion;

        this.collectorStatus = {
            status: 'starting',
            message: '内置低延迟采集器正在启动',
            lastFrameAt: null,
            frames: 0,
            devices: 0
        };

        const plcReader = new PlcReader({ profile: 'low_latency', factoryId: this.activeFactoryId }, this.deviceSnapshots);
        this.plcReader = plcReader;
        await plcReader.start(
            (deviceDataArray) => {
                if (this.runVersion !== runVersion || this.plcReader !== plcReader) return;
                this._publishRealtimeData(deviceDataArray);
            },
            (statusInfo) => {
                if (this.runVersion !== runVersion || this.plcReader !== plcReader) return;
                this.plcStatus = { ...statusInfo, factoryId: this.activeFactoryId, sourceMode: this.currentMode, sessionId: this.sessionId };
                this.collectorStatus = {
                    ...this.collectorStatus,
                    status: statusInfo.status,
                    message: statusInfo.message,
                    lastStatusAt: statusInfo.timestamp || Date.now()
                };
                this.wsServer.broadcastStatus(this.plcStatus);
            }
        );
    }

    async _startSimulationMode(globalSettings = null) {
        console.log('[DataEngine] 模拟模式: 生成模拟数据 -> WebSocket');
        const runVersion = this.runVersion;

        const simulator = new Simulator({ factoryId: this.activeFactoryId });
        this.simulator = simulator;
        await simulator.start(
            (deviceDataArray) => {
                if (this.runVersion !== runVersion || this.simulator !== simulator) return;
                this._publishRealtimeData(deviceDataArray);
            },
            (statusInfo) => {
                if (this.runVersion !== runVersion || this.simulator !== simulator) return;
                this.plcStatus = { ...statusInfo, factoryId: this.activeFactoryId, sourceMode: this.currentMode, sessionId: this.sessionId };
                this.collectorStatus = {
                    status: statusInfo.status,
                    message: statusInfo.message,
                    lastFrameAt: Date.now(),
                    frames: this.collectorStatus.frames,
                    devices: this.collectorStatus.devices
                };
                this.wsServer.broadcastStatus(this.plcStatus);
            },
            { globalSettings }
        );
    }
}

module.exports = DataEngine;
