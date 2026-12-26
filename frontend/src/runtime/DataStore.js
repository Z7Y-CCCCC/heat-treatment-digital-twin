import { reactive, ref } from 'vue';
import { API_BASE, getWebSocketUrl } from './backendEndpoint.js';
import { adminFetch } from './adminSession.js';
import { getFactoryScope } from './factoryScope.js';

// Only stores whose owners already requested a realtime channel participate.
// A header action never creates a telemetry/metrics subscription by itself.
const activeDashboardChannels = new Set();
let activeChannelReconnect = null;
export const getActiveDashboardChannelCount = () => activeDashboardChannels.size;
export function reconnectActiveDashboardChannels(options = {}) {
    if (activeChannelReconnect) return activeChannelReconnect;
    if (!activeDashboardChannels.size) return Promise.reject(Object.assign(new Error('当前页面没有活跃实时通道'), { code: 'NO_ACTIVE_CHANNEL' }));
    const operation = Promise.allSettled([...activeDashboardChannels].map(channel => channel.reconnect(options)))
        .then(settled => {
            const failed = settled.find(result => result.status === 'rejected');
            if (failed) throw failed.reason;
            const results = settled.map(result => result.value);
            return { success: true, channels: results.length, results };
        });
    activeChannelReconnect = operation;
    const clear = () => { if (activeChannelReconnect === operation) activeChannelReconnect = null; };
    operation.then(clear, clear);
    return operation;
}

function validField(data, group, field) {
    const quality = data.quality?.[group]?.[field]
    if (quality && quality !== 'good') return null
    return data[group]?.[field]
}

function getDeviceQuality(data) {
    const groups = data?.quality || {};
    const values = Object.values(groups).flatMap(group => Object.values(group || {}));
    if (values.includes('bad')) return 'bad';
    if (values.includes('stale')) return 'stale';
    return 'good';
}

function formatEvent(row) {
    const parsedDate = row?.occurred_at ? new Date(row.occurred_at) : new Date();
    const date = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
    return {
        id: row?.id ?? `${Date.now()}-${Math.random()}`,
        time: formatEventTime(date),
        occurred_at: row?.occurred_at || null,
        msg: row?.title || row?.message || '系统事件',
        level: row?.level || 'info',
        // These identities survive presentation formatting: the component's
        // current-device filter must operate on the real record owner.
        ...Object.fromEntries(['source_id', 'sourceId', 'device_id', 'deviceId',
            'factory_id', 'factoryId', 'event_type', 'quality'].filter(key => row?.[key] !== undefined)
            .map(key => [key, row[key]]))
    };
}

function formatEventTime(date) {
    const now = new Date();
    const sameDay = date.getFullYear() === now.getFullYear()
        && date.getMonth() === now.getMonth()
        && date.getDate() === now.getDate();
    if (sameDay) return date.toLocaleTimeString();
    return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${date.toLocaleTimeString()}`;
}

function clampNumber(value, min, max, fallback) {
    const next = Number(value);
    if (!Number.isFinite(next)) return fallback;
    return Math.max(min, Math.min(max, next));
}

export function createDashboardDataStore(options = {}) {
    const staleMs = ref(options.staleMs || 6000);
    const metricsRefreshIntervalMs = options.metricsRefreshIntervalMs || 5000;
    const eventsRefreshIntervalMs = options.eventsRefreshIntervalMs || 5000;
    const trendUpdateIntervalMs = options.trendUpdateIntervalMs || 5000;
    const wsConnected = ref(false);
    const plcStatusText = ref('等待连接...');
    const health = reactive({
        status: 'unknown',
        readiness: { status: 'unknown', displayReady: false, failures: ['backend'] },
        components: {},
        checkedAt: null
    });
    const selectedDeviceId = ref(null);
    const selectedDeviceData = reactive({});
    const deviceStatusMap = reactive({});
    const deviceDataMap = reactive({});
    const unavailableMetrics = { current_output: null, daily_target: null, overall_oee: null, energy_consumption: null };
    const metrics = reactive({
        ...unavailableMetrics,
        running_devices: 0,
        alarm_devices: 0,
        online_devices: 0,
        total_devices: 0
    });
    const events = ref([{ id: 'boot', time: new Date().toLocaleTimeString(), msg: '等待实时事件接入', level: 'info', placeholder: true }]);
    const trendPoints = ref([]);
    const eventQueryOptions = reactive({
        limit: options.eventLimit || 20,
        eventWindowHours: options.eventWindowHours ?? 24,
        eventType: options.eventType || ''
    });

    const latestDeviceDataMap = new Map();
    const latestMotionDataMap = new Map();
    const lastSeenMap = new Map();
    let configuredDeviceIds = null;
    let wsClient = null;
    let manualReconnect = null;
    const channelControl = { reconnect };
    let connectedOnce = false;
    let reconnectTimer = null;
    let connectionTimer = null;
    let staleTimer = null;
    let disposed = false;
    let onDeviceData = null;
    let onMotionInput = null;
    let onMessage = null;
    let lastMetricsRefreshAt = 0;
    let lastEventsRefreshAt = 0;
    let lastTrendUpdateAt = 0;
    let lastRealtimeFrameAt = 0;
    let metricsInFlight = false;
    let eventsInFlight = false;
    let healthInFlight = false;
    let lastHealthRefreshAt = 0;
    let collectionStatusTimestamp = -Infinity;
    let collectionStatusMessage = '';
    let collectionScopeGeneration = 0;
    let eventsRequestId = 0;
    const pendingRequests = new Set();

    async function readJson(url, options = {}) {
        const controller = new AbortController();
        pendingRequests.add(controller);
        const timeout = setTimeout(() => controller.abort(), 10000);
        try {
            const response = await adminFetch(url, { ...options, signal: controller.signal });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return await response.json();
        } finally {
            clearTimeout(timeout);
            pendingRequests.delete(controller);
        }
    }

    function setStaleMs(value) {
        const next = Number(value);
        if (Number.isFinite(next) && next > 0) staleMs.value = next;
    }

    function setEventQueryOptions(options = {}) {
        eventQueryOptions.limit = Math.round(clampNumber(options.limit, 1, 200, eventQueryOptions.limit || 20));
        eventQueryOptions.eventWindowHours = clampNumber(
            options.eventWindowHours ?? options.windowHours ?? options.sinceHours,
            0,
            87600,
            eventQueryOptions.eventWindowHours ?? 24
        );
        eventQueryOptions.eventType = String(options.eventType || options.event_type || '').trim();
    }

    function setDeviceDataHandler(handler) {
        onDeviceData = handler;
        Object.keys(deviceStatusMap).forEach((deviceId) => {
            const cachedData = latestDeviceDataMap.get(deviceId);
            if (cachedData) {
                onDeviceData?.(cachedData);
            } else {
                onDeviceData?.(createDeviceConnectionData(deviceId, deviceStatusMap[deviceId]?.quality || 'bad'));
            }
        });
        recomputeMetricsFromRuntime();
    }

    function setMessageHandler(handler) {
        onMessage = typeof handler === 'function' ? handler : null;
    }

    function suspendMotionInputs() {
        const invalidate = input => ({ ...input, value:null, quality:'bad',
            ...(input?.endpointFeedback ? { endpointFeedback:Object.fromEntries(Object.entries(input.endpointFeedback)
                .map(([key, endpoint]) => [key, { ...endpoint, value:null, quality:'bad' }])) } : {}) });
        for (const { data } of [...latestMotionDataMap.values()]) {
            // This is a display-connection fault, never a new PLC read. Keep
            // source timestamps and telemetry/lastSeen unchanged; cached good
            // animation data must not continue after the socket has failed.
            applyDeviceRealtimeData({ furnace_id:data.furnace_id, timestamp:Date.now(), motionInputOnly:true,
                motionInputs:Object.fromEntries(Object.entries(data.motionInputs || {}).map(([key, input]) => [key, invalidate(input)])) });
        }
    }

    function setMotionInputHandler(handler) {
        onMotionInput = typeof handler === 'function' ? handler : null;
        latestMotionDataMap.forEach(record => {
            const stamp = typeof record.data.timestamp === 'number' ? record.data.timestamp : Date.parse(record.data.timestamp);
            // Cache replay advances the clock bridge, never the source-read
            // timestamp. Reattaching a preview cannot resurrect expired data.
            onMotionInput?.({ ...record.data, motionInputOnly: true,
                timestamp: Number.isFinite(stamp) ? stamp + Math.max(0, Date.now() - record.receivedAt) : Date.now() });
        });
    }

    function registerDevice(deviceCfg, deferMetrics = false) {
        if (disposed || !deviceCfg?.id) return;
        if (deviceStatusMap[deviceCfg.id]) {
            deviceStatusMap[deviceCfg.id].name = deviceCfg.name;
            return;
        }
        deviceStatusMap[deviceCfg.id] = {
            name: deviceCfg.name,
            temp: '--',
            carbon: '--',
            running: false,
            alarm: false,
            online: false,
            quality: 'bad',
            lastSeen: null
        };
        if (onDeviceData) onDeviceData(createDeviceConnectionData(deviceCfg.id, 'bad'));
        if (!deferMetrics) recomputeMetricsFromRuntime();
    }

    function syncDevices(devices) {
        if (disposed) return;
        const configured = (Array.isArray(devices) ? devices : []).filter(device => device?.id);
        const nextIds = new Set(configured.map(device => String(device.id)));
        if (configuredDeviceIds && (configuredDeviceIds.size !== nextIds.size || [...nextIds].some(id => !configuredDeviceIds.has(id)))) {
            collectionScopeGeneration++;
            collectionStatusTimestamp = -Infinity;
            collectionStatusMessage = '';
            plcStatusText.value = '等待采集状态...';
        }
        configuredDeviceIds = nextIds;
        for (const deviceId of new Set([...Object.keys(deviceStatusMap), ...Object.keys(deviceDataMap), ...latestDeviceDataMap.keys(), ...latestMotionDataMap.keys(), ...lastSeenMap.keys()])) {
            if (configuredDeviceIds.has(String(deviceId))) continue;
            delete deviceStatusMap[deviceId];
            delete deviceDataMap[deviceId];
            latestDeviceDataMap.delete(deviceId);
            latestMotionDataMap.delete(deviceId);
            lastSeenMap.delete(deviceId);
        }
        if (selectedDeviceId.value != null && !configuredDeviceIds.has(String(selectedDeviceId.value))) selectDevice(null);
        for (const device of configured) registerDevice(device, true);
        recomputeMetricsFromRuntime();
    }

    function acceptsDevice(deviceId) {
        return configuredDeviceIds === null || configuredDeviceIds.has(String(deviceId));
    }

    function selectDevice(deviceId) {
        selectedDeviceId.value = deviceId;
        const cachedData = latestDeviceDataMap.get(deviceId);
        Object.keys(selectedDeviceData).forEach(key => delete selectedDeviceData[key]);
        if (cachedData) Object.assign(selectedDeviceData, cachedData);
    }

    let sourceMode = null, sourceFactory = '';
    // A single collector session owns all devices in this factory. Keep its
    // lower bound even while the mode switch empties the presentation maps.
    let sessionFloor = 0, activeSession = 0;
    function changeSource(mode, factoryId = '') {
        const nextFactory = factoryId ? String(factoryId) : sourceFactory;
        const factoryChanged = !!factoryId && String(factoryId) !== sourceFactory;
        const explicitMode = ['simulation', 'integrated_plc', 'external'].includes(mode) ? mode : null;
        const nextMode = explicitMode || (factoryChanged ? 'external' : sourceMode);
        if (!explicitMode && !factoryChanged) return;
        if (sourceMode === nextMode && sourceFactory === nextFactory) return;
        if (factoryChanged) sessionFloor = 0;
        else if (activeSession) sessionFloor = activeSession + 1;
        activeSession = 0;
        collectionStatusTimestamp = -Infinity;
        collectionStatusMessage = '';
        plcStatusText.value = '等待采集状态...';
        sourceMode = nextMode;
        sourceFactory = nextFactory;
        collectionScopeGeneration++;
        eventsRequestId++;
        eventsInFlight = false;
        events.value = [];
        trendPoints.value = [];
        lastRealtimeFrameAt = lastTrendUpdateAt = lastEventsRefreshAt = lastMetricsRefreshAt = 0;
        latestDeviceDataMap.clear();
        latestMotionDataMap.clear();
        lastSeenMap.clear();
        for (const key of Object.keys(deviceDataMap)) delete deviceDataMap[key];
        for (const key of Object.keys(selectedDeviceData)) delete selectedDeviceData[key];
        for (const [id, status] of Object.entries(deviceStatusMap)) {
            deviceStatusMap[id] = { name: status.name, temp: '--', carbon: '--', running: false, alarm: false, online: false, quality: 'unknown', lastSeen: null };
        }
        recomputeMetricsFromRuntime();
    }

    function acceptsSource(data) {
        const factory = data.factoryId || data.factory_id
        return !(sourceFactory && factory && String(factory) !== sourceFactory)
            && !(sourceMode && data.sourceMode && data.sourceMode !== sourceMode)
            && (data.sessionId == null || (Number.isSafeInteger(data.sessionId) && data.sessionId >= sessionFloor))
    }

    function observeSession(session) {
        if (!session || session <= activeSession) return;
        activeSession = sessionFloor = session;
        collectionStatusTimestamp = -Infinity;
        collectionStatusMessage = '';
    }

    function applyDeviceRealtimeData(data, deferMetrics = false) {
        if (disposed || !data?.furnace_id || !acceptsDevice(data.furnace_id)) return;
        if (!acceptsSource(data)) return;
        const previous = latestDeviceDataMap.get(data.furnace_id);
        if (previous?.sessionId && data.sessionId && data.sessionId < previous.sessionId) return;
        if (!data.motionInputOnly && previous) {
            // A disconnect invalidates the last scan without creating a new one.
            const invalidation = data.communicationOnline === false && data.connectionStatusTimestamp;
            if (previous.sessionId) {
                if (!data.sessionId || !Number.isSafeInteger(data.sequence)) return;
                if (data.sessionId === previous.sessionId && (data.sequence < previous.sequence
                    || (data.sequence === previous.sequence && !invalidation))) return;
            } else if (data.sourceMode && !data.sessionId && previous.sourceMode === data.sourceMode
                && data.timestamp > 0 && previous.timestamp > 0 && (data.timestamp < previous.timestamp
                    || (data.timestamp === previous.timestamp && !invalidation))) return;
        }
        if (data.motionInputs) latestMotionDataMap.set(data.furnace_id, { data, receivedAt: Date.now() });
        if (data.motionInputOnly === true) {
            // An independent data-table read is not a PLC acquisition. Keep
            // device status, telemetry, trends and lastSeen untouched.
            if (previous) {
                const merged = { ...previous, motionInputs: data.motionInputs || {} };
                latestDeviceDataMap.set(data.furnace_id, merged);
                // Motion-only publications must notify motion readers without
                // invalidating every telemetry/point reader for this device.
                // Snapshot copies below keep received frames immutable while
                // this reactive presentation object retains its identity.
                deviceDataMap[data.furnace_id].motionInputs = merged.motionInputs;
                if (selectedDeviceId.value === data.furnace_id) selectedDeviceData.motionInputs = merged.motionInputs;
            }
            onMotionInput?.(data);
            return;
        }

        observeSession(data.sessionId);
        lastRealtimeFrameAt = Date.now();
        latestDeviceDataMap.set(data.furnace_id, data);
        deviceDataMap[data.furnace_id] = { ...data };
        lastSeenMap.set(data.furnace_id, Date.now());

        const quality = getDeviceQuality(data);
        deviceStatusMap[data.furnace_id] = {
            name: data.furnace_name,
            temp: validField(data, 'analog', 'actual_temp') ?? '--',
            carbon: validField(data, 'analog', 'actual_carbon') ?? '--',
            running: !!validField(data, 'status', 'running'),
            alarm: data.alarmSummary ? (data.alarmSummary.quality === 'good' && data.alarmSummary.active === true) : !!validField(data, 'status', 'alarm'),
            online: data.communicationOnline ?? (quality !== 'bad'),
            quality,
            lastSeen: Date.now()
        };

        if (selectedDeviceId.value === data.furnace_id) {
            Object.keys(selectedDeviceData).forEach(key => delete selectedDeviceData[key]);
            Object.assign(selectedDeviceData, data);
        }

        if (onDeviceData) onDeviceData(data);
        if (!deferMetrics) recomputeMetricsFromRuntime();
        return true;
    }

    function qualityFromPlcStatus(status) {
        const value = String(status || '').toLowerCase();
        if (value === 'connected') return 'good';
        if (['connecting', 'retrying', 'idle', 'no_points'].includes(value)) return 'stale';
        if (['offline', 'error', 'disabled', 'unsupported', 'unconfigured'].includes(value)) return 'bad';
        return 'bad';
    }

    function createDeviceConnectionData(deviceId, quality, patch = {}) {
        const status = deviceStatusMap[deviceId] || {};
        return {
            furnace_id: deviceId,
            furnace_name: status.name || patch.deviceName || deviceId,
            analog: {},
            status: {
                running: false,
                alarm: false,
                connection_status: patch.status || quality
            },
            motors: {},
            doors: {},
            mechanisms: {},
            gas: {},
            quality: {
                status: {
                    _connection: quality,
                    running: quality,
                    alarm: quality
                }
            },
            plc: {
                status: patch.status || quality,
                message: patch.message || '',
                lastConnectedAt: patch.lastConnectedAt || null,
                lastReadAt: patch.lastReadAt || null,
                lastError: patch.lastError || ''
            }
        };
    }

    function resolveCollectionStatus(payload) {
        const message = typeof payload?.message === 'string' ? payload.message.trim() : '';
        if (!message) return null;
        const timestamp = typeof payload.timestamp === 'number' ? payload.timestamp : Date.parse(payload.timestamp);
        // HTTP health and WebSocket PLC status describe the same collector.
        // Their arrival order must not replace a newer observation with an old
        // request's response (or collapse its details into display readiness).
        if (Number.isFinite(timestamp) && timestamp < collectionStatusTimestamp) return collectionStatusMessage;
        if (Number.isFinite(timestamp)) collectionStatusTimestamp = timestamp;
        collectionStatusMessage = message;
        return message;
    }

    function applyPlcStatus(payload) {
        if (disposed || !payload || !acceptsSource(payload)) return;
        observeSession(payload.sessionId);
        plcStatusText.value = resolveCollectionStatus(payload) || payload?.status || '状态未知';
        (Array.isArray(payload?.devices) ? payload.devices : []).forEach((deviceStatus) => {
            const deviceId = deviceStatus.deviceId;
            if (!deviceId || !acceptsDevice(deviceId) || !acceptsSource(deviceStatus)) return;
            if (payload.sessionId && payload.sessionId < latestDeviceDataMap.get(deviceId)?.sessionId) return;
            const quality = deviceStatus.quality || qualityFromPlcStatus(deviceStatus.status);
            const previous = deviceStatusMap[deviceId] || {};
            const nextOnline = deviceStatus.online ?? (quality === 'good');
            // Once telemetry was invalidated, a status heartbeat is not a new scan.
            if (nextOnline && lastSeenMap.has(deviceId) && !deviceStatus.noReadablePoints
                && (previous.online === false || (previous.quality === 'stale' && quality === 'good'))) return;
            deviceStatusMap[deviceId] = {
                ...previous,
                name: previous.name || deviceStatus.deviceName || deviceId,
                ...(nextOnline ? {} : { temp: '--', carbon: '--', running: false, alarm: false }),
                online: nextOnline,
                quality,
                plcStatus: deviceStatus.status,
                lastConnectedAt: deviceStatus.lastConnectedAt || previous.lastConnectedAt || null,
                lastReadAt: deviceStatus.lastReadAt || previous.lastReadAt || null,
                lastError: deviceStatus.lastError || ''
            };

            if ((quality !== 'good' && deviceStatus.online !== true) || !latestDeviceDataMap.has(deviceId)) {
                const cachedData = latestDeviceDataMap.get(deviceId);
                const connectionData = cachedData
                    ? {
                        ...cloneDataWithQuality(cachedData, quality),
                        plc: {
                            ...(cachedData.plc || {}),
                            status: deviceStatus.status || quality,
                            message: deviceStatus.message || '',
                            lastConnectedAt: deviceStatus.lastConnectedAt || null,
                            lastReadAt: deviceStatus.lastReadAt || null,
                            lastError: deviceStatus.lastError || ''
                        }
                    }
                    : createDeviceConnectionData(deviceId, quality, deviceStatus);
                latestDeviceDataMap.set(deviceId, connectionData);
                deviceDataMap[deviceId] = { ...connectionData };
                if (selectedDeviceId.value === deviceId) {
                    Object.keys(selectedDeviceData).forEach(key => delete selectedDeviceData[key]);
                    Object.assign(selectedDeviceData, connectionData);
                }
                if (onDeviceData) onDeviceData(connectionData);
            }
        });
        recomputeMetricsFromRuntime();
    }

    function cloneDataWithQuality(data, quality) {
        const next = {
            ...data,
            ...(quality === 'bad' ? { communicationOnline: false, status: { ...(data?.status || {}), online: false } } : {}),
            ...(quality !== 'good' && data?.alarmSummary ? { alarmSummary: { active: null, quality: 'unknown' } } : {}),
            quality: {}
        };
        Object.entries(data?.quality || {}).forEach(([groupName, group]) => {
            next.quality[groupName] = {};
            Object.keys(group || {}).forEach(fieldName => {
                next.quality[groupName][fieldName] = quality;
            });
        });
        if (!next.quality.status) next.quality.status = {};
        next.quality.status._connection = quality;
        return next;
    }

    function applyFrame(payload) {
        const telemetry = [];
        // Preserve every source update and its order, including multiple
        // transitions for one device. Only the aggregate HUD work is batched.
        for (const device of Array.isArray(payload?.devices) ? payload.devices : []) {
            if (applyDeviceRealtimeData(device, true)) telemetry.push(device);
        }
        if (!telemetry.length) return;
        updateRollingTrend(telemetry);
        recomputeMetricsFromRuntime();
        refreshMetrics();
        refreshEvents();
    }

    function hasRecentRealtimeFrame() {
        const now = Date.now();
        if (lastSeenMap.size > 0) {
            for (const [deviceId, lastSeen] of lastSeenMap.entries()) {
                if (now - lastSeen <= deviceStaleMs(deviceId) * 2) return true;
            }
            return false;
        }
        return lastRealtimeFrameAt > 0 && now - lastRealtimeFrameAt <= staleMs.value * 2;
    }

    function recomputeMetricsFromRuntime() {
        const statuses = Object.values(deviceStatusMap);
        let online = 0, running = 0, alarms = 0;
        for (const status of statuses) {
            if (!status.online) continue;
            online++;
            if (status.running) running++;
            if (status.alarm) alarms++;
        }
        metrics.total_devices = statuses.length;
        metrics.online_devices = online;
        metrics.running_devices = running;
        metrics.alarm_devices = alarms;

        if (!hasRecentRealtimeFrame() || metrics.online_devices === 0) {
            Object.assign(metrics, unavailableMetrics);
        }
    }

    function updateRollingTrend(devices) {
        const timestamp = Date.now();
        if (timestamp - lastTrendUpdateAt < trendUpdateIntervalMs) return;
        const temps = devices
            .filter(d => validField(d, 'analog', 'actual_temp') != null && String(d.analog.actual_temp).trim() !== '')
            .map(d => Number(d.analog.actual_temp)).filter(Number.isFinite);
        if (!temps.length) return;
        lastTrendUpdateAt = timestamp;
        const avgTemp = temps.reduce((sum, value) => sum + value, 0) / temps.length;
        const now = new Date().toLocaleTimeString().slice(0, 5);
        const points = [...trendPoints.value, { time: now, value: Number(avgTemp.toFixed(1)) }];
        trendPoints.value = points.slice(-8);
    }

    function deviceStaleMs(deviceId) {
        const cachedData = latestDeviceDataMap.get(deviceId);
        let minPointWindow = Infinity;
        for (const meta of Object.values(cachedData?.pointMeta || {})) {
            const ttl = Number(meta?.ttlMs);
            if (Number.isFinite(ttl) && ttl > 0) {
                minPointWindow = Math.min(minPointWindow, ttl);
                continue;
            }
            const interval = Number(meta?.sample_interval_ms);
            if (Number.isFinite(interval) && interval > 0) {
                minPointWindow = Math.min(minPointWindow, Math.max(6000, interval * 3));
            }
        }
        return Number.isFinite(minPointWindow) ? Math.max(staleMs.value, minPointWindow) : staleMs.value;
    }

    function checkStaleDevices() {
        const now = Date.now();
        Object.entries(deviceStatusMap).forEach(([deviceId, status]) => {
            const lastSeen = lastSeenMap.get(deviceId);
            if (!lastSeen) return;
            const limit = deviceStaleMs(deviceId);
            const age = now - lastSeen;
            if (age > limit) {
                // Silence can downgrade health, never restore connectivity.
                const nextOnline = status.online === true && age <= limit * 2;
                const nextQuality = nextOnline ? 'stale' : 'bad';
                if (status.quality !== nextQuality || status.online !== nextOnline
                    || status.temp !== '--' || status.carbon !== '--' || status.running || status.alarm) {
                    status.quality = nextQuality;
                    status.online = nextOnline;
                    status.temp = '--';
                    status.carbon = '--';
                    status.running = false;
                    status.alarm = false;
                    const cachedData = latestDeviceDataMap.get(deviceId);
                    if (cachedData) {
                        const staleData = cloneDataWithQuality(cachedData, nextQuality);
                        latestDeviceDataMap.set(deviceId, staleData);
                        deviceDataMap[deviceId] = { ...staleData };
                        if (selectedDeviceId.value === deviceId) {
                            Object.keys(selectedDeviceData).forEach(key => delete selectedDeviceData[key]);
                            Object.assign(selectedDeviceData, staleData);
                        }
                        if (onDeviceData) onDeviceData(staleData);
                    }
                }
            }
        });
        recomputeMetricsFromRuntime();
    }

    async function refreshEvents(force = false) {
        const now = Date.now();
        if (disposed) return;
        if (!force && (eventsInFlight || now - lastEventsRefreshAt < eventsRefreshIntervalMs)) return;
        const requestId = ++eventsRequestId;
        eventsInFlight = true;
        try {
            const params = new URLSearchParams();
            params.set('limit', String(Math.round(clampNumber(eventQueryOptions.limit, 1, 200, 20))));
            const windowHours = clampNumber(eventQueryOptions.eventWindowHours, 0, 87600, 24);
            if (windowHours > 0) params.set('window_hours', String(windowHours));
            if (eventQueryOptions.eventType) params.set('event_type', eventQueryOptions.eventType);
            let rows = await readJson(`${API_BASE}/platform/events?${params.toString()}`);
            if (disposed || requestId !== eventsRequestId || !Array.isArray(rows)) return;
            if (sourceMode) rows = rows.filter(row => (row.event_type && row.event_type !== 'alarm') || (row.source_mode === 'simulation') === (sourceMode === 'simulation'));
            const emptyMsg = windowHours > 0
                ? `最近 ${windowHours} 小时暂无报警履历`
                : '暂无报警履历';
            events.value = rows.length ? rows.map(formatEvent) : [{ id: 'empty', time: new Date().toLocaleTimeString(), msg: emptyMsg, level: 'info', placeholder: true }];
        } catch (e) {
            // 离线时保留当前列表。
        } finally {
            if (requestId === eventsRequestId) {
                lastEventsRefreshAt = Date.now();
                eventsInFlight = false;
            }
        }
    }

    async function refreshMetrics(force = false) {
        const now = Date.now();
        if (disposed || metricsInFlight || (!force && now - lastMetricsRefreshAt < metricsRefreshIntervalMs)) return;
        if (Object.keys(deviceStatusMap).length > 0 && !hasRecentRealtimeFrame()) {
            recomputeMetricsFromRuntime();
            lastMetricsRefreshAt = now;
            return;
        }
        metricsInFlight = true;
        const generation = collectionScopeGeneration;
        try {
            const data = await readJson(`${API_BASE}/platform/metrics/latest`);
            if (disposed || generation !== collectionScopeGeneration || !data || typeof data !== 'object' || Array.isArray(data)) return;
            Object.assign(metrics, unavailableMetrics, data);
            recomputeMetricsFromRuntime();
        } catch (e) {
            // 离线时用实时帧聚合兜底。
            if (!disposed) recomputeMetricsFromRuntime();
        } finally {
            lastMetricsRefreshAt = Date.now();
            metricsInFlight = false;
        }
    }

    function healthLabel(payload) {
        if (!payload) return '后端不可用';
        const failures = payload.readiness?.failures || [];
        if (payload.readiness?.displayReady) {
            const mode = String(payload.engine?.mode || '').toLowerCase();
            if (mode === 'external') return '外部接口模式';
            if (mode === 'simulation') return '模拟数据正常';
            return mode === 'integrated_plc' ? '等待现场采集状态' : '数据来源未确认';
        }
        if (failures.includes('unity')) return 'Unity 未连接';
        if (failures.includes('database')) return '数据库异常';
        if (failures.includes('data_engine')) return '采集器未就绪';
        if (failures.includes('data_freshness')) return '数据已过期';
        return '系统未就绪';
    }

    async function refreshHealth(force = false) {
        const now = Date.now();
        if (disposed || healthInFlight || (!force && now - lastHealthRefreshAt < 5000)) return;
        healthInFlight = true;
        const scopeGeneration = collectionScopeGeneration;
        try {
            const payload = await readJson(`${API_BASE}/health`, { cache: 'no-store' });
            if (disposed || scopeGeneration !== collectionScopeGeneration) return;
            if (!payload) throw new Error('健康检查失败');
            if ((sourceMode && payload.engine?.mode && payload.engine.mode !== sourceMode)
                || (payload.engine?.plcStatus && !acceptsSource(payload.engine.plcStatus))) return;
            health.status = payload.status || 'unknown';
            health.readiness = payload.readiness || { status: 'unknown', displayReady: false, failures: ['backend'] };
            health.components = payload.components || {};
            health.checkedAt = payload.timestamp || new Date().toISOString();
            // "当前采集状态" is the collector's real, detailed summary, not
            // whether Unity/database/display readiness happens to be healthy.
            const collection = String(payload.engine?.mode || '').toLowerCase() === 'integrated_plc'
                ? resolveCollectionStatus(payload.engine?.plcStatus) : null;
            plcStatusText.value = collection || healthLabel(payload);
        } catch (error) {
            if (disposed || scopeGeneration !== collectionScopeGeneration) return;
            health.status = 'offline';
            health.readiness = { status: 'not_ready', displayReady: false, failures: ['backend'] };
            health.components = { backend: { status: 'error' } };
            health.checkedAt = new Date().toISOString();
            plcStatusText.value = '后端不可用';
        } finally {
            lastHealthRefreshAt = Date.now();
            healthInFlight = false;
        }
    }

    function releaseSocket() {
        clearTimeout(connectionTimer);
        connectionTimer = null;
        const socket = wsClient;
        wsClient = null;
        if (!socket) return;
        socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
        try { socket.close(); } catch { /* transport already closed */ }
    }

    function scheduleRecovery() {
        releaseSocket();
        wsConnected.value = false;
        suspendMotionInputs();
        plcStatusText.value = '连接断开，重连中...';
        if (!disposed && !reconnectTimer) reconnectTimer = setTimeout(connect, 5000);
    }

    function finishReconnect(error, result) {
        const operation = manualReconnect;
        if (!operation) return;
        manualReconnect = null;
        clearTimeout(operation.timer);
        if (error) operation.reject(error);
        else operation.resolve(result);
    }

    function reconnect({ timeoutMs = 15000 } = {}) {
        if (disposed) return Promise.reject(Object.assign(new Error('实时通道已销毁'), { code: 'CHANNEL_DISPOSED' }));
        if (manualReconnect) return manualReconnect.promise;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        releaseSocket();
        wsConnected.value = false;
        suspendMotionInputs();
        plcStatusText.value = '正在重建实时通道...';
        let resolve, reject;
        const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
        const operation = { promise, resolve, reject, socket: null, timer: null };
        manualReconnect = operation;
        operation.timer = setTimeout(() => {
            if (manualReconnect !== operation) return;
            const socket = operation.socket;
            finishReconnect(Object.assign(new Error('实时通道新握手超时'), { code: 'CHANNEL_HANDSHAKE_TIMEOUT' }));
            if (socket && wsClient === socket) scheduleRecovery();
        }, clampNumber(timeoutMs, 1000, 60000, 15000));
        connect();
        return promise;
    }

    function connect() {
        if (disposed) return;
        activeDashboardChannels.add(channelControl);
        if (wsClient && wsClient.readyState < 2) return;
        // A caller may replace a CLOSING socket before its close event arrives.
        if (wsClient) releaseSocket();
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }

        const retry = socket => {
            if (disposed || (socket && wsClient !== socket)) return;
            if (manualReconnect && (!socket || manualReconnect.socket === socket)) {
                finishReconnect(Object.assign(new Error('实时通道重连失败，未收到新握手'), { code: 'CHANNEL_RECONNECT_FAILED' }));
            }
            scheduleRecovery();
        };

        let socket;
        try { socket = new WebSocket(getWebSocketUrl('/ws')); }
        catch { retry(); }
        if (socket) {
            wsClient = socket;
            if (manualReconnect) manualReconnect.socket = socket;
            // A TCP connection whose upgrade never completes must not hold the
            // dashboard in CONNECTING forever and suppress all future attempts.
            connectionTimer = setTimeout(() => retry(socket), 15000);

            socket.onopen = () => {
                if (disposed || wsClient !== socket) return;
                clearTimeout(connectionTimer);
                connectionTimer = null;
                wsConnected.value = true;
                plcStatusText.value = '通信正常';
                try { socket.send(JSON.stringify({ type: 'client_hello', role: 'web', client: 'dashboard-overlay' })); } catch (e) { /* ignore */ }
                if(options.sceneProjection===true) {
                    try {socket.send(JSON.stringify({type:'scene_projection_subscribe',enabled:true}));} catch { /* reconnect retries the subscription */ }
                }
                if (connectedOnce) {
                    // A bounded server queue may disconnect before a configuration
                    // event is delivered. Reload authoritative state on reconnect.
                    try {
                        Promise.resolve(onMessage?.({ type: 'realtime_resync_required', payload: { reason: 'websocket_reconnect' } }))
                            .catch(error => console.warn('[DataStore] 重连配置同步失败:', error));
                    } catch (error) { console.warn('[DataStore] 重连配置同步失败:', error); }
                }
                connectedOnce = true;
            };

            socket.onmessage = (event) => {
                if (disposed || wsClient !== socket) return;
                try {
                    const msg = JSON.parse(event.data);
                    if (msg.type === 'configuration_changed' && msg.payload?.settings?.data_mode) {
                        const scope = options.factoryScope?.() || getFactoryScope();
                        if (!msg.payload.factoryId || scope === msg.payload.factoryId) changeSource(msg.payload.settings.data_mode, scope);
                    }
                    if (msg.type === 'welcome' && manualReconnect?.socket === socket && socket.readyState === 1
                        && Number.isFinite(msg.payload?.timestamp) && msg.payload.timestamp > 0) {
                        finishReconnect(null, { success: true, handshakeAt: Date.now(), serverTimestamp: msg.payload.timestamp });
                    }
                    if (msg.type === 'configuration_changed' && msg.payload?.keys?.includes('global_view_navigation')) {
                        window.dispatchEvent(new CustomEvent('global-view-navigation-changed', { detail:msg.payload }));
                    }
                    if (msg.type === 'configuration_changed' && msg.payload?.settings?.loading_experience_config) {
                        window.dispatchEvent(new CustomEvent('loading-appearance-updated', { detail: msg.payload.settings.loading_experience_config }));
                    }
                    if (msg.type === 'realtime_frame') {
                        applyFrame(msg.payload);
                    } else if (msg.type === 'device_data') {
                        applyDeviceRealtimeData(msg.payload);
                        if (msg.payload?.motionInputOnly !== true) refreshMetrics();
                    } else if (msg.type === 'plc_status') {
                        applyPlcStatus(msg.payload);
                    }
                    Promise.resolve(onMessage?.(msg)).catch(error => console.warn('[DataStore] 实时消息处理失败:', error));
                } catch (e) {
                    // 忽略非 JSON 消息。
                }
            };

            // Some hosts deliver only error. A later close is harmless because
            // retry verifies ownership and detaches the retired handlers first.
            socket.onclose = socket.onerror = () => retry(socket);
        }

        if (!staleTimer) {
            staleTimer = setInterval(() => {
                checkStaleDevices();
                refreshMetrics();
                refreshEvents();
                refreshHealth();
            }, 1000);
        }
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        activeDashboardChannels.delete(channelControl);
        finishReconnect(Object.assign(new Error('实时通道已销毁'), { code: 'CHANNEL_DISPOSED' }));
        wsConnected.value = false;
        eventsRequestId += 1;
        pendingRequests.forEach(controller => controller.abort());
        pendingRequests.clear();
        onDeviceData = null;
        onMotionInput = null;
        latestMotionDataMap.clear();
        onMessage = null;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        if (staleTimer) clearInterval(staleTimer);
        releaseSocket();
        reconnectTimer = staleTimer = null;
        configuredDeviceIds = null;
        latestDeviceDataMap.clear();
        lastSeenMap.clear();
        for (const cache of [deviceDataMap, deviceStatusMap, selectedDeviceData]) {
            for (const key of Object.keys(cache)) delete cache[key];
        }
    }

    return {
        staleMs,
        wsConnected,
        plcStatusText,
        health,
        selectedDeviceId,
        selectedDeviceData,
        deviceStatusMap,
        deviceDataMap,
        metrics,
        events,
        trendPoints,
        latestDeviceDataMap,
        setStaleMs,
        setEventQueryOptions,
        setDeviceDataHandler,
        setMotionInputHandler,
        setMessageHandler,
        registerDevice,
        syncDevices,
        selectDevice,
        connect,
        reconnect,
        dispose,
        refreshEvents,
        refreshMetrics,
        changeSource,
        refreshHealth
    };
}
