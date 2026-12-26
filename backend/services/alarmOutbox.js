'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { HistoryCapacity } = require('./historyCapacity');

// Separate from high-volume samples and the primary WAL. Reuse free pages and
// the rollback journal rather than requiring new allocations on the first fault.
function openReserve(filename) {
    const Database = require('better-sqlite3');
    const db = new Database(filename + '.reserve');
    try {
        db.pragma('journal_mode = PERSIST');
        db.pragma('synchronous = FULL');
        db.exec(`CREATE TABLE IF NOT EXISTS held (
            id INTEGER PRIMARY KEY, token TEXT NOT NULL, factory TEXT NOT NULL, payload TEXT NOT NULL)`);
        if (db.pragma('page_count',{simple:true}) < 128 && !db.prepare('SELECT 1 FROM held LIMIT 1').get()) {
            // One transaction: even an interrupted initialization cannot leave
            // a padding row that could be interpreted as a real observation.
            db.transaction(() => {
                db.prepare("INSERT INTO held VALUES(0,'','',zeroblob(524288))").run();
                db.prepare('DELETE FROM held WHERE id=0').run();
            })();
        }
        return db;
    } catch (error) { db.close(); throw error; }
}

function assertReserveEmpty(filename) {
    if (!fs.existsSync(filename + '.reserve')) return;
    const Database = require('better-sqlite3');
    const reserve = new Database(filename + '.reserve', { readonly:true, fileMustExist:true });
    try {
        if (reserve.prepare('SELECT 1 FROM held LIMIT 1').get()) throw new Error('应急报警尚未回放，暂不能备份或导入');
    } finally { reserve.close(); }
}

// Alarm transitions are reliable records. Persist them independently of a slow
// or unavailable business database, and only load a bounded delivery batch.
class AlarmOutbox {
    constructor(filename) {
        fs.mkdirSync(path.dirname(filename), { recursive: true });
        const Database = require('better-sqlite3');
        this.database = new Database(filename);
        // High-frequency history blocks use a separate WAL so alarm edges keep
        // their own small journal and never stall behind history checkpoints.
        this.historyFilename = filename + '.history';
        this.historyDatabase = null;
        this.historyCapacity = new HistoryCapacity(filename);
        this.pendingCounts = new Map();
        try {
            this.database.pragma('busy_timeout = 5000');
            this.database.pragma('journal_mode = WAL');
            this.database.pragma('synchronous = FULL');
            this.historyDatabase = new Database(this.historyFilename);
            this.historyDatabase.pragma('busy_timeout = 5000');
            this.historyDatabase.pragma('journal_mode = WAL');
            this.historyDatabase.pragma('synchronous = FULL');
            this.historyDatabase.pragma('wal_autocheckpoint = 4096');
            this.database.exec('CREATE TABLE IF NOT EXISTS alarm_replay (factory TEXT PRIMARY KEY, token TEXT NOT NULL)');
            this.replayed = this.database.prepare('SELECT token FROM alarm_replay WHERE factory=?');
            this.markReplay = this.database.prepare('INSERT OR REPLACE INTO alarm_replay VALUES (?,?)');
            this.database.exec(`CREATE TABLE IF NOT EXISTS observed_alarm (
                factory_id TEXT NOT NULL, device_id TEXT NOT NULL, alarm INTEGER NOT NULL,
                PRIMARY KEY (factory_id, device_id));
                CREATE TABLE IF NOT EXISTS pending_alarm (
                id INTEGER PRIMARY KEY AUTOINCREMENT, factory_id TEXT NOT NULL,
                event_key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS idx_pending_alarm_factory ON pending_alarm (factory_id, id);`);
            this.database.exec(`CREATE TABLE IF NOT EXISTS observed_point_alarm (
                factory_id TEXT NOT NULL, device_id TEXT NOT NULL, point_id TEXT NOT NULL,
                alarm INTEGER NOT NULL, occurrence_id TEXT, started_at INTEGER, observed_at INTEGER NOT NULL, details TEXT,
                PRIMARY KEY (factory_id, device_id, point_id));`);
            // Same reliable journal/backup boundary as alarms, separate queues.
            this.database.exec(`CREATE TABLE IF NOT EXISTS pending_point_sample (
                id INTEGER PRIMARY KEY AUTOINCREMENT, factory_id TEXT NOT NULL, sample_key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS idx_pending_sample_factory ON pending_point_sample(factory_id,id);
                CREATE TABLE IF NOT EXISTS observed_point_sample (
                scope TEXT PRIMARY KEY, sample_key TEXT NOT NULL);`);
            this.sampleCountCache=new Map();
            // Collector writes are sequential blocks in an independent WAL, not
            // thousands of random primary-key updates on the alarm journal.
            this.historyDatabase.exec(`CREATE TABLE IF NOT EXISTS pending_history_block (
                id INTEGER PRIMARY KEY AUTOINCREMENT, factory_id TEXT NOT NULL,
                samples INTEGER NOT NULL, payload TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS idx_history_block_factory ON pending_history_block(factory_id,id);`);
            const append = this.historyDatabase.prepare('INSERT INTO pending_history_block(factory_id,samples,payload) VALUES (?,?,?)');
            this.appendBlocks = this.historyDatabase.transaction((factoryId, blocks) => {
                for (const block of blocks) append.run(factoryId, block.samples, block.payload);
            });
            // Migrate any un-drained blocks from an older single-file journal.
            // Downstream sample_key deduplication makes an interrupted move safe.
            if (this.database.prepare("SELECT 1 FROM sqlite_master WHERE name='pending_history_block'").get()) {
                const nextLegacy = this.database.prepare('SELECT id,factory_id,samples,payload FROM pending_history_block WHERE id>? ORDER BY id LIMIT 64');
                for (let cursor = 0; ;) {
                    const legacyRows = nextLegacy.all(cursor);
                    if (!legacyRows.length) break;
                    this.historyDatabase.transaction(rows => {
                        for (const row of rows) append.run(row.factory_id, row.samples, row.payload);
                    })(legacyRows);
                    cursor = legacyRows[legacyRows.length - 1].id;
                }
                this.database.exec('DELETE FROM pending_history_block');
            }
            this.nextBlock = this.historyDatabase.prepare('SELECT id,samples,payload FROM pending_history_block WHERE factory_id=? ORDER BY id LIMIT 1');
            this.readBlocks = this.historyDatabase.prepare('SELECT id,samples,payload FROM pending_history_block WHERE factory_id=? ORDER BY id LIMIT 8');
            this.removeBlock = this.historyDatabase.prepare('DELETE FROM pending_history_block WHERE factory_id=? AND id=? AND samples=?');
            this.removeBlocks = this.historyDatabase.transaction((factoryId, blocks) => {
                let count = 0;
                for (const block of blocks) {
                    if (this.removeBlock.run(factoryId, block.id, block.samples).changes !== 1)
                        throw Error('History block acknowledgement mismatch');
                    count += block.samples;
                }
                return count;
            });
            this.legacySampleCount = this.database.prepare('SELECT COUNT(*) AS n FROM pending_point_sample WHERE factory_id=?');
            this.blockSampleCount = this.historyDatabase.prepare('SELECT COALESCE(SUM(samples),0) AS n FROM pending_history_block WHERE factory_id=?');
            // Change the deduplication marker and enqueue in one transaction:
            // any failure rolls both back. Exact repeats leave the marker alone.
            const saveSample=this.database.prepare(`INSERT INTO observed_point_sample(scope,sample_key) VALUES (?,?)
                ON CONFLICT(scope) DO UPDATE SET sample_key=excluded.sample_key
                WHERE observed_point_sample.sample_key<>excluded.sample_key`);
            const enqueueSample=this.database.prepare('INSERT INTO pending_point_sample(factory_id,sample_key,payload) VALUES (?,?,?) ON CONFLICT(sample_key) DO NOTHING');
            this.recordSampleBatch=this.database.transaction((records)=>{
                let added=0;for(const record of records){
                    const scope=JSON.stringify([record.factoryId,record.deviceId,record.pointId,record.sourceMode]);
                    if(!saveSample.run(scope,record.sampleKey).changes)continue;
                    added+=enqueueSample.run(record.factoryId,record.sampleKey,JSON.stringify(record)).changes;
                }return added;
            });
            this.readSamples=this.database.prepare('SELECT id,payload FROM pending_point_sample WHERE factory_id=? ORDER BY id LIMIT ?');
            this.removeSample=this.database.prepare('DELETE FROM pending_point_sample WHERE id=? AND sample_key=? AND factory_id=?');
            this.removeSampleBatch = this.database.transaction(records => {
                const removedByFactory = new Map();
                for (const record of records) {
                    const removed = this.removeSample.run(record.journalId, record.sampleKey, record.factoryId).changes;
                    if (removed) removedByFactory.set(record.factoryId, (removedByFactory.get(record.factoryId) || 0) + removed);
                }
                return removedByFactory;
            });
            this.observedPoint = this.database.prepare('SELECT * FROM observed_point_alarm WHERE factory_id=? AND device_id=? AND point_id=?');
            this.saveObservedPoint = this.database.prepare(`INSERT INTO observed_point_alarm
                (factory_id, device_id, point_id, alarm, occurrence_id, started_at, observed_at, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(factory_id, device_id, point_id) DO UPDATE SET alarm=excluded.alarm,
                occurrence_id=excluded.occurrence_id, started_at=excluded.started_at, observed_at=excluded.observed_at, details=excluded.details`);
            this.observed = this.database.prepare('SELECT alarm FROM observed_alarm WHERE factory_id = ? AND device_id = ?');
            this.saveObserved = this.database.prepare(`INSERT INTO observed_alarm (factory_id, device_id, alarm)
                VALUES (?, ?, ?) ON CONFLICT(factory_id, device_id) DO UPDATE SET alarm = excluded.alarm`);
            this.enqueue = this.database.prepare('INSERT INTO pending_alarm (factory_id, event_key, payload) VALUES (?, ?, ?)');
            this.readBatch = this.database.prepare('SELECT id, event_key, payload FROM pending_alarm WHERE factory_id = ? ORDER BY id LIMIT ?');
            this.remove = this.database.prepare('DELETE FROM pending_alarm WHERE id = ? AND event_key = ?');
            this.countPending = this.database.prepare('SELECT COUNT(*) AS count FROM pending_alarm WHERE factory_id = ?');
            // SQLite holds durable transitions. Track unchanged observations too,
            // without a FULL disk sync per point per PLC cycle.
            this.latestPointTime = new Map();
            this.recordBatch = this.database.transaction((factoryId, records, observed, token) => {
                if (token) {
                    if (this.replayed.get(factoryId)?.token === token) return 0;
                    this.markReplay.run(factoryId,token);
                }
                let added = 0;
                // Keep pending delivery, backup and actual factory IDs unchanged.
                // Only the simulator's edge detector gets an independent state key.
                let simulationScope;
                for (const record of records) {
                    const scope = record.sourceMode === 'simulation'
                        ? (simulationScope ??= 'sim:' + createHash('sha256').update(factoryId).digest('hex')) : factoryId;
                    if (record.pointId) {
                        const previous = this.observedPoint.get(scope, record.deviceId, record.pointId);
                        const key = JSON.stringify([scope, String(record.deviceId), String(record.pointId)]);
                        const last = Math.max(previous?.observed_at ?? 0, observed.get(key) ?? this.latestPointTime.get(key) ?? 0);
                        if (!Number.isSafeInteger(record.occurredAt) || record.occurredAt <= last) continue;
                        observed.set(key, record.occurredAt);
                        if (!!previous?.alarm === record.alarm) continue;
                        const eventKey = randomUUID();
                        // Text, condition and start time are captured once per occurrence.
                        // Renaming/editing a live point must not rewrite its historical alarm.
                        const details = record.alarm ? record : JSON.parse(previous.details);
                        const occurrenceId = record.alarm ? eventKey : previous.occurrence_id;
                        const startedAt = record.alarm ? record.occurredAt : previous.started_at;
                        const event = { ...details, alarm: record.alarm, quality: record.quality,
                            occurredAt: record.occurredAt, factoryId, eventKey, occurrenceId, startedAt,
                            endedAt: record.alarm ? null : record.occurredAt };
                        this.enqueue.run(factoryId, eventKey, JSON.stringify(event));
                        this.saveObservedPoint.run(scope, record.deviceId, record.pointId, record.alarm ? 1 : 0,
                            occurrenceId, startedAt, record.occurredAt, JSON.stringify(details));
                        added += 1;
                        continue;
                    }
                    const previous = !!this.observed.get(scope, record.deviceId)?.alarm;
                    if (previous === record.alarm) continue;
                    const eventKey = randomUUID();
                    this.enqueue.run(factoryId, eventKey, JSON.stringify({ ...record, factoryId, eventKey }));
                    this.saveObserved.run(scope, record.deviceId, record.alarm ? 1 : 0);
                    added += 1;
                }
                return added;
            });
            this.reserve = openReserve(filename);
            this.heldStates = new Map();
            this.volatile = new Map();
            this.volatileBytes = 0;
            this.heldCounts = new Map(this.reserve.prepare('SELECT factory,count(*) AS n FROM held GROUP BY factory').all().map(r=>[r.factory,r.n]));
            this.hold = this.reserve.prepare('INSERT INTO held(token,factory,payload) VALUES (?,?,?)');
            this.firstHeld = this.reserve.prepare('SELECT * FROM held WHERE factory=? ORDER BY id LIMIT 1');
            this.releaseHeld = this.reserve.prepare('DELETE FROM held WHERE id=? AND token=?');
        } catch (error) {
            this.reserve?.close();
            this.historyDatabase?.close();
            this.database.close();
            throw error;
        }
    }

    record(factoryId, records) {
        if (this.held(factoryId) + (this.volatile.get(factoryId)?.length || 0) > 16) {
            const error = new Error('应急报警队列正在等待分批回放');
            this.retainEdges(factoryId, records, error);
            throw error;
        }
        try {
            this.replayHeld(factoryId);
            return this.commitRecords(factoryId, records);
        } catch (error) {
            if (!/^SQLITE_(FULL|READONLY|IOERR|BUSY|LOCKED|CANTOPEN)/.test(error.code || '')) throw error;
            this.retainEdges(factoryId, records, error);
            throw error;
        }
    }
    retainEdges(factoryId, records, error) {
        const states = this.heldStates.get(factoryId) || new Map();
        const changes = new Map(), edges = [];
        let simulationScope;
        for (const record of records) {
            const scope = record.sourceMode === 'simulation'
                ? (simulationScope ??= 'sim:' + createHash('sha256').update(factoryId).digest('hex')) : factoryId;
            const key = JSON.stringify([scope,String(record.deviceId),record.pointId ? String(record.pointId) : null]);
            const last = changes.get(key) || states.get(key);
            if (record.pointId && record.occurredAt <= (last?.occurredAt ?? this.latestPointTime.get(key) ?? 0)) continue;
            if (last?.alarm !== record.alarm) edges.push(record);
            changes.set(key,{alarm:record.alarm,occurredAt:record.occurredAt,point:!!record.pointId});
        }
        const queue = this.volatile.get(factoryId) || [];
        if (edges.length) {
            const payload = JSON.stringify(edges), token = randomUUID();
            try {
                // Never let a later durable edge overtake a memory-only one.
                if (queue.length) throw new Error('等待前序报警补写');
                this.hold.run(token,factoryId,payload);
                this.heldCounts.set(factoryId,this.held(factoryId)+1);
            } catch (failure) {
                error.message += '; 应急报警未持久化: ' + failure.message;
                const bytes = Buffer.byteLength(payload);
                if (this.volatileBytes + bytes > 4*1024*1024) {
                    error.alarmNotPersisted = true;
                    error.message += '; 内存缓冲已满，存在报警缺口';
                    return;
                }
                queue.push({token,payload,bytes});
                this.volatile.set(factoryId,queue);
                this.volatileBytes += bytes;
            }
        }
        for (const [key,value] of changes) states.set(key,value);
        this.heldStates.set(factoryId,states);
        error.heldBatches = this.held(factoryId);
        error.volatileBatches = queue.length;
    }
    held(factoryId) { return this.heldCounts.get(factoryId) || 0; }
    replayHeld(factoryId, budget = Infinity) {
        while (this.held(factoryId)) {
            if (budget-- <= 0) return false;
            const row = this.firstHeld.get(factoryId);
            if (!row) throw new Error('应急报警队列计数不一致');
            // The token commits atomically with both edge state and event IDs.
            // A crash before deleting this row can only replay the last token.
            this.commitRecords(factoryId,JSON.parse(row.payload),row.token);
            this.releaseHeld.run(row.id,row.token);
            this.heldCounts.set(factoryId,this.held(factoryId)-1);
        }
        const queue = this.volatile.get(factoryId);
        while (queue?.length) {
            if (budget-- <= 0) return false;
            const row = queue[0];
            this.commitRecords(factoryId,JSON.parse(row.payload),row.token);
            this.volatileBytes -= row.bytes;
            queue.shift();
        }
        // Coalescing repeated levels must not allow an older opposite level
        // to slip through just as normal writes resume.
        const states = this.heldStates.get(factoryId);
        if (states) for (const [key,state] of states) {
            if (state.point && state.occurredAt > (this.latestPointTime.get(key) ?? 0))
                this.latestPointTime.set(key,state.occurredAt);
        }
        this.volatile.delete(factoryId);
        this.heldStates.delete(factoryId);
        return true;
    }
    commitRecords(factoryId, records, token) {
        const before = this.pending(factoryId);
        const observed = new Map();
        const added = this.recordBatch(factoryId, records, observed, token);
        // Do not suppress retries when the transaction rolled back.
        for (const [key, time] of observed) this.latestPointTime.set(key, time);
        this.pendingCounts.set(factoryId, before + added);
        return added;
    }
    batch(factoryId, limit = 32) {
        return this.readBatch.all(factoryId, limit).map(row => ({ ...JSON.parse(row.payload), journalId: row.id }));
    }
    acknowledge(event) {
        const before = this.pending(event.factoryId);
        const removed = this.remove.run(event.journalId, event.eventKey).changes;
        this.pendingCounts.set(event.factoryId, Math.max(0, before - removed));
    }
    pending(factoryId) {
        if (!this.pendingCounts.has(factoryId)) this.pendingCounts.set(factoryId, this.countPending.get(factoryId).count);
        return this.pendingCounts.get(factoryId);
    }
    close() { this.reserve.close(); this.historyDatabase.close(); this.database.close(); }
    checkHistoryCapacity(bytes = 0) {
        if (this.volatileBytes || [...this.heldCounts.values()].some(count => count > 0))
            throw Object.assign(Error('应急报警尚未回放，暂停历史写入'), { code:'HISTORY_ALARM_PRIORITY' });
        // Allow for both WAL and checkpoint writes plus B-tree overhead.
        this.historyCapacity.check(bytes * 3 + 1024 * 1024);
    }
    recordFrame(factoryId, records) {
        const blocks = [];
        let bytes = 0;
        for (let i = 0; i < records.length; i += 1024) {
            const rows = records.slice(i, i + 1024);
            const payload = JSON.stringify({ version:1, rows });
            bytes += Buffer.byteLength(payload);
            blocks.push({ samples:rows.length, payload });
        }
        this.checkHistoryCapacity(bytes);
        const before = this.pendingSamples(factoryId);
        this.appendBlocks(factoryId, blocks);
        this.sampleCountCache.set(factoryId, before + records.length);
    }
    historyBlocks(factoryId, limit) {
        if (this.pendingSamples(factoryId) < 1024) {
            const first = this.nextBlock.get(factoryId);
            return first ? [first] : [];
        }
        const blocks = [];
        let bytes = 0, count = 0;
        for (const block of this.readBlocks.iterate(factoryId)) {
            bytes += Buffer.byteLength(block.payload);
            count += block.samples;
            if (blocks.length && (count > limit || bytes > 1024 * 1024)) break;
            blocks.push(block);
            if (count >= limit) break;
        }
        return blocks;
    }
    acknowledgeBlock(factoryId, blocks) {
        const removed = this.removeBlocks(factoryId, Array.isArray(blocks) ? blocks : [blocks]);
        if (this.sampleCountCache.has(factoryId))
            this.sampleCountCache.set(factoryId, this.sampleCountCache.get(factoryId) - removed);
    }
    recordSamples(factoryId, records) {
        this.checkHistoryCapacity(records.length * 512);
        const before = this.pendingSamples(factoryId), added = this.recordSampleBatch(records);
        this.sampleCountCache.set(factoryId, before + added);
        return added;
    }
    sampleBatch(factoryId,limit=256){return this.readSamples.all(factoryId,limit).map(row=>({...JSON.parse(row.payload),journalId:row.id}));}
    acknowledgeSample(record) { return this.acknowledgeSamples([record]); }
    acknowledgeSamples(records) {
        if (!records.length) return 0;
        // Keep FULL durability, but pay for one journal commit per delivered
        // batch rather than one fsync per point. Update counts only after the
        // transaction commits; a failed delete must leave rows and cache intact.
        const removedByFactory = this.removeSampleBatch(records);
        let total = 0;
        for (const [factoryId, removed] of removedByFactory) {
            if (this.sampleCountCache.has(factoryId)) {
                this.sampleCountCache.set(factoryId, Math.max(0, this.sampleCountCache.get(factoryId) - removed));
            }
            total += removed;
        }
        return total;
    }
    pendingSamples(factoryId) {
        if (!this.sampleCountCache.has(factoryId)) {
            const total = this.legacySampleCount.get(factoryId).n + this.blockSampleCount.get(factoryId).n;
            this.sampleCountCache.set(factoryId, total);
        }
        return this.sampleCountCache.get(factoryId);
    }

    beginImportSnapshot(filename) {
        assertReserveEmpty(this.database.name);
        const snapshot = openValidatedSnapshot(filename);
        try {
            this.database.prepare('BEGIN IMMEDIATE').run();
            const addPending = this.database.prepare('INSERT OR IGNORE INTO pending_alarm (factory_id, event_key, payload) VALUES (?, ?, ?)');
            const addObserved = this.database.prepare('INSERT OR IGNORE INTO observed_alarm (factory_id, device_id, alarm) VALUES (?, ?, ?)');
            for (const row of snapshot.prepare('SELECT factory_id, event_key, payload FROM pending_alarm ORDER BY id').iterate()) {
                addPending.run(row.factory_id, row.event_key, row.payload);
            }
            // Preserve live observed states when restoring an older backup.
            for (const row of snapshot.prepare('SELECT factory_id, device_id, alarm FROM observed_alarm').iterate()) {
                addObserved.run(row.factory_id, row.device_id, row.alarm);
            }
            if(snapshot.prepare("SELECT name FROM sqlite_master WHERE name='pending_point_sample'").get()) {
                const addSample=this.database.prepare('INSERT OR IGNORE INTO pending_point_sample(factory_id,sample_key,payload) VALUES (?,?,?)');
                for(const row of snapshot.prepare('SELECT factory_id,sample_key,payload FROM pending_point_sample ORDER BY id').iterate())addSample.run(row.factory_id,row.sample_key,row.payload);
            }
            if (snapshot.prepare("SELECT name FROM sqlite_master WHERE name='observed_point_alarm'").get()) {
                const addPoint = this.database.prepare(`INSERT OR IGNORE INTO observed_point_alarm
                    (factory_id,device_id,point_id,alarm,occurrence_id,started_at,observed_at,details) VALUES (?,?,?,?,?,?,?,?)`);
                for (const row of snapshot.prepare('SELECT * FROM observed_point_alarm').iterate()) {
                    addPoint.run(row.factory_id, row.device_id, row.point_id, row.alarm, row.occurrence_id, row.started_at, row.observed_at, row.details);
                }
            }
        } catch (error) {
            if (this.database.inTransaction) this.database.prepare('ROLLBACK').run();
            throw error;
        } finally { snapshot.close(); }
        let active = true;
        const finish = command => {
            if (!active) return;
            this.database.prepare(command).run();
            active = false;
            this.pendingCounts.clear();
            this.sampleCountCache.clear();
            this.latestPointTime.clear();
        };
        return { commit: () => finish('COMMIT'), rollback: () => finish('ROLLBACK') };
    }
}

function openValidatedSnapshot(filename) {
    const Database = require('better-sqlite3');
    const snapshot = new Database(filename, { readonly: true, fileMustExist: true });
    try {
        if (snapshot.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('报警事件快照完整性检查失败');
        if (snapshot.prepare("SELECT 1 FROM sqlite_master WHERE name='pending_history_block'").get()
            && snapshot.prepare('SELECT 1 FROM pending_history_block LIMIT 1').get())
            throw Error('历史队列尚未转换为可恢复快照');
        const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
        if(snapshot.prepare("SELECT name FROM sqlite_master WHERE name='pending_point_sample'").get())for(const row of snapshot.prepare('SELECT factory_id,sample_key,payload FROM pending_point_sample').iterate()) {
            const sample=JSON.parse(row.payload);
            if(!validId(row.factory_id) || sample.factoryId!==row.factory_id || !validId(sample.deviceId) || !validId(sample.pointId)
                || !/^[a-f0-9]{64}$/.test(row.sample_key) || sample.sampleKey!==row.sample_key || !Number.isSafeInteger(sample.sampledAt) || sample.sampledAt<=0
                || !['good','bad','stale'].includes(sample.quality) || !['simulation','integrated_plc'].includes(sample.sourceMode)
                || typeof sample.pointKey!=='string' || sample.pointKey.length>255 || typeof sample.valueJson!=='string'
                || typeof sample.pointName!=='string' || sample.pointName.length>255 || typeof sample.unit!=='string' || sample.unit.length>64
                || (sample.valueNumber!==null && (typeof sample.valueNumber!=='number' || !Number.isFinite(sample.valueNumber)))
                || sample.sampledAt>8640000000000000
                || (sample.retentionUntil != null && (!Number.isSafeInteger(sample.retentionUntil) || sample.retentionUntil < sample.sampledAt || sample.retentionUntil > 8640000000000000))
                || Buffer.byteLength(row.payload)>1048576)throw Error('点位历史待入库快照包含无效记录');
            JSON.parse(sample.valueJson);
        }
        for (const row of snapshot.prepare('SELECT factory_id, device_id, alarm FROM observed_alarm').iterate()) {
            if (!validId(row.factory_id) || !validId(row.device_id) || ![0, 1].includes(row.alarm)) throw new Error('报警事件快照包含无效状态');
        }
        const validPointEvent = event => validId(event.pointId) && typeof event.pointName === 'string' && event.pointName.length <= 256
            && typeof event.alarmText === 'string' && event.alarmText.length <= 4000 && typeof event.condition === 'string' && event.condition.length <= 64;
        if (snapshot.prepare("SELECT name FROM sqlite_master WHERE name='observed_point_alarm'").get()) {
            for (const row of snapshot.prepare('SELECT * FROM observed_point_alarm').iterate()) {
                const details = JSON.parse(row.details);
                if (!validId(row.factory_id) || !validId(row.device_id) || !validId(row.point_id) || ![0,1].includes(row.alarm)
                    || !validPointEvent(details) || details.pointId !== row.point_id || details.deviceId !== row.device_id
                    || !Number.isSafeInteger(row.started_at) || row.started_at <= 0 || row.started_at > 8640000000000000
                    || !Number.isSafeInteger(row.observed_at) || row.observed_at < row.started_at || row.observed_at > 8640000000000000
                    || !/^[a-f0-9-]{36}$/i.test(row.occurrence_id)) throw new Error('报警点位快照包含无效状态');
            }
        }
        for (const row of snapshot.prepare('SELECT factory_id, event_key, payload FROM pending_alarm ORDER BY id').iterate()) {
            if (Buffer.byteLength(row.payload) > 32768) throw new Error('报警事件快照的单条记录过大');
            const event = JSON.parse(row.payload);
            if (!validId(row.factory_id) || !validId(event.deviceId) || event.factoryId !== row.factory_id || event.eventKey !== row.event_key
                || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(event.eventKey)
                || typeof event.deviceName !== 'string' || event.deviceName.length > 180 || typeof event.alarm !== 'boolean'
                || !['good', 'bad', 'stale'].includes(event.quality) || !Number.isSafeInteger(event.occurredAt)
                || event.occurredAt < 0 || event.occurredAt > 8640000000000000) throw new Error('报警事件快照包含无效记录');
            if (event.pointId && (!validPointEvent(event) || !/^[a-f0-9-]{36}$/i.test(event.occurrenceId)
                || !Number.isSafeInteger(event.startedAt) || event.startedAt <= 0 || event.startedAt > event.occurredAt
                || (event.alarm ? event.endedAt !== null : event.endedAt !== event.occurredAt))) throw new Error('报警点位快照包含无效记录');
        }
        return snapshot;
    } catch (error) { snapshot.close(); throw error; }
}

function verifyAlarmOutboxSnapshot(filename) {
    const snapshot = openValidatedSnapshot(filename);
    snapshot.close();
}

async function snapshotAlarmOutbox(source, destination) {
    assertReserveEmpty(source);
    const Database = require('better-sqlite3');
    const database = new Database(source, { readonly: true, fileMustExist: true });
    try { await database.backup(destination); }
    finally { database.close(); }
    // Expand only the private backup copy. Portable snapshots keep their
    // previous row format, validations, imports and sample-key deduplication.
    const historySource = source + '.history';
    const copy = new Database(destination, { fileMustExist: true });
    let historyDb = null;
    try {
        const { decodeHistoryBlock } = require('./pointHistory');
        const hasLegacyBlocks = copy.prepare("SELECT 1 FROM sqlite_master WHERE name='pending_history_block'").get();
        if (fs.existsSync(historySource)) {
            historyDb = new Database(historySource, { readonly: true, fileMustExist: true });
        }
        const hasSeparateBlocks = historyDb && historyDb.prepare("SELECT 1 FROM sqlite_master WHERE name='pending_history_block'").get();
        if (hasLegacyBlocks || hasSeparateBlocks) {
            copy.exec(`CREATE TABLE IF NOT EXISTS pending_point_sample (
                id INTEGER PRIMARY KEY AUTOINCREMENT, factory_id TEXT NOT NULL, sample_key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL)`);
            const insert = copy.prepare(`INSERT INTO pending_point_sample(factory_id,sample_key,payload)
                VALUES (?,?,?) ON CONFLICT(sample_key) DO NOTHING`);
            copy.transaction(() => {
                if (hasLegacyBlocks) {
                    const next = copy.prepare('SELECT * FROM pending_history_block WHERE id>? ORDER BY id LIMIT 1');
                    for (let block = next.get(0); block; block = next.get(block.id)) {
                        const records = decodeHistoryBlock(block.factory_id, block);
                        for (const record of records) insert.run(block.factory_id, record.sampleKey, JSON.stringify(record));
                    }
                    copy.exec('DELETE FROM pending_history_block');
                }
                if (hasSeparateBlocks) {
                    const next = historyDb.prepare('SELECT * FROM pending_history_block WHERE id>? ORDER BY id LIMIT 1');
                    for (let block = next.get(0); block; block = next.get(block.id)) {
                        const records = decodeHistoryBlock(block.factory_id, block);
                        for (const record of records) insert.run(block.factory_id, record.sampleKey, JSON.stringify(record));
                    }
                }
            })();
        }
    } finally { historyDb?.close(); copy.close(); }
    assertReserveEmpty(source);
    verifyAlarmOutboxSnapshot(destination);
}

let sharedOutbox;
function getAlarmOutbox() {
    if (!sharedOutbox) {
        const dataDirectory = process.env.APP_DATA_DIR ? path.resolve(process.env.APP_DATA_DIR) : path.join(__dirname, '..', 'data');
        sharedOutbox = new AlarmOutbox(path.join(dataDirectory, 'alarm-outbox.db'));
    }
    return sharedOutbox;
}
function closeAlarmOutbox() {
    if (sharedOutbox) sharedOutbox.close();
    sharedOutbox = null;
}

module.exports = { AlarmOutbox, getAlarmOutbox, closeAlarmOutbox, verifyAlarmOutboxSnapshot, snapshotAlarmOutbox };
