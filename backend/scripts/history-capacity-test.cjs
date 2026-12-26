'use strict';
// Inject available-space readings, never fill a real volume.
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const { createRunDirectory } = require('./integration-test-utils.cjs');
const root = createRunDirectory('history-capacity');
const filename = path.join(root, 'business.db');
for (const key of Object.keys(process.env)) {
    if (/^(MYSQL_|DB_|SQLITE_|DATABASE_|PLC_)/.test(key)) delete process.env[key];
}
Object.assign(process.env, { APP_DATA_DIR:root, DB_TYPE:'sqlite', SQLITE_FILE:filename,
    DB_BACKUP_DIR:path.join(root,'backup'), DB_RECOVERY_DIR:path.join(root,'recovery'),
    APP_EMPTY_INSTALL:'1', LICENSE_ENFORCE:'false' });
const database = require('../db/database');
const config = database.loadDatabaseConfig();
assert.equal(config.type, 'sqlite');
assert.equal(path.resolve(config.filename), filename);
const { HistoryCapacity } = require('../services/historyCapacity');
const { AlarmOutbox, snapshotAlarmOutbox } = require('../services/alarmOutbox');
const { collectorHealth } = require('../services/collectorHealth');
const DataEngine = require('../services/dataEngine');
const { TelemetryWriter } = require('../services/telemetryWriter');
const { deliverTelemetry } = require('../services/telemetryDelivery');
const capacity = mb => ({ bavail:mb * 256, bsize:4096 });
const tuple = i => ['D', '1', 'analog.temp', '温度', '℃', 'simulation', 1700000000000+i, i, 'good', null];
after(() => database.closeDb());

test('low journal capacity protects alarm edges, retains backlog and reports unsaved observations', async t => {
    const db = await database.getDb();
    const journal = new AlarmOutbox(path.join(root, 'low.db'));
    const writer = new TelemetryWriter();
    let free = 1024, sent = 0;
    journal.historyCapacity.stat = () => capacity(free);
    const engine = new DataEngine({ broadcastDeviceData:() => sent++ }, { factoryId:'low', writer, alarmOutbox:() => journal });
    t.after(async () => { await engine.stop(); await writer.close(); journal.close(); });
    engine.activeFactoryId = 'low';
    engine.currentMode = 'integrated_plc';
    engine.historyPolicy = { ...engine.historyPolicy, metricMode:'off' };
    journal.recordFrame('low', [tuple(1)]);
    free = 400;
    await engine._flushPointSamples();
    assert.equal(engine.historyStorageStatus.status, 'error');
    const start = Date.now() - 2000;
    const publish = i => {
        const timestamp = start + i * 100;
        engine._publishRealtimeData([{ furnace_id:'D', communicationOnline:true, timestamp,
            status:{alarm:i%2 === 0}, quality:{status:{alarm:'good'}},
            pointMeta:{'status.alarm':{id:'2',is_alarm:true,timestamp,sample_interval_ms:100}} }]);
    };
    for (let i=0; i<10; i++) publish(i);
    await engine.alarmWritePending;
    assert.equal(sent, 10);
    assert.equal(journal.pendingSamples('low'), 1);
    assert.equal(journal.pending('low'), 0);
    const events = await db.all("SELECT value FROM event_logs WHERE factory_id='low'");
    assert.equal(events.length, 10);
    assert.equal(new Set(events.map(row => JSON.parse(row.value).occurrenceId)).size, 5);
    assert.equal(engine.getStatus().historyStorageStatus.gap.samples, 10);
    free = 700;
    publish(10);
    assert.equal(engine.getStatus().historyStorageStatus.gap.paused, true);
    free = 900;
    publish(11);
    await engine.alarmWritePending;
    await engine._flushPointSamples();
    assert.equal(engine.getStatus().historyStorageStatus.gap.samples, 11);
    assert.equal(engine.getStatus().historyStorageStatus.gap.paused, false);
    assert.equal(journal.pendingSamples('low'), 0);
    assert.equal((await db.get("SELECT COUNT(*) n FROM point_samples WHERE factory_id='low'")).n, 2);
    assert.equal((await db.get("SELECT COUNT(*) n FROM event_logs WHERE factory_id='low'")).n, 12);
});

test('unreadable free space fails closed; emergency alarms preempt all factories', () => {
    const guard = new HistoryCapacity(filename, () => { throw Error('unknown'); });
    assert.throws(() => guard.check(), { code:'HISTORY_DISK_RESERVE' });
    const log = new AlarmOutbox(path.join(root, 'emergency.db'));
    try {
        const commit = log.commitRecords;
        log.commitRecords = () => { throw Object.assign(Error('full'), { code:'SQLITE_FULL' }); };
        assert.throws(() => log.record('a', [{deviceId:'D',alarm:true,occurredAt:Date.now()}]), /full/);
        assert.equal(log.held('a'), 1);
        assert.throws(() => log.recordFrame('b', [tuple(1)]), { code:'HISTORY_ALARM_PRIORITY' });
        log.commitRecords = commit;
        log.replayHeld('a');
        log.replayHeld('a');
        assert.equal(log.pending('a'), 1);
        log.recordFrame('b', [tuple(2)]);
        assert.equal(log.pendingSamples('b'), 1);
    } finally { log.close(); }
});

test('SQLite volume guard blocks history and metrics, not alarm commits', async t => {
    let free = 100;
    const db = await database.getDb();
    const original = fs.statfsSync;
    t.mock.method(fs, 'statfsSync', (dir,...args) => dir === root ? capacity(free) : original(dir,...args));
    for (const op of ['metrics','history']) {
        await assert.rejects(deliverTelemetry(database, op, []), { code:'HISTORY_DISK_RESERVE' });
    }
    await deliverTelemetry(database, 'alarm', { factoryId:'disk', eventKey:'disk-alarm', deviceId:'D',
        deviceName:'D', quality:'good', alarm:true, occurredAt:Date.now() });
    assert.equal((await db.get("SELECT COUNT(*) n FROM event_logs WHERE factory_id='disk'")).n, 1);
    free = 1024;
    await deliverTelemetry(database, 'history', []);
});

test('multi-block replay is bounded, duplicate-safe and acknowledgements roll back together', async () => {
    const journal = new AlarmOutbox(path.join(root, 'batch.db'));
    try {
        journal.recordFrame('batch', Array.from({length:5000}, (_,i) => tuple(i)));
        const blocks = journal.historyBlocks('batch',4096);
        assert.equal(blocks.length,4);
        for (let i=0; i<2; i++) await deliverTelemetry(database, 'block', { factoryId:'batch', blocks });
        const db = await database.getDb();
        assert.equal((await db.get("SELECT COUNT(*) n FROM point_samples WHERE factory_id='batch'")).n,4096);
        assert.throws(() => journal.acknowledgeBlock('batch',[...blocks,blocks[0]]), /mismatch/);
        assert.equal(journal.pendingSamples('batch'),5000);
        assert.equal(journal.historyBlocks('batch',4096)[0].id,blocks[0].id);
        journal.acknowledgeBlock('batch',blocks);
        assert.equal(journal.pendingSamples('batch'),904);
    } finally { journal.close(); }
});

test('independent history WAL migrates legacy single-file blocks and exports portable snapshots', async () => {
    const Database = require('better-sqlite3');
    const legacyFile = path.join(root, 'legacy-migrate.db');
    const seed = new Database(legacyFile);
    try {
        seed.exec(`CREATE TABLE pending_history_block (
            id INTEGER PRIMARY KEY AUTOINCREMENT, factory_id TEXT NOT NULL,
            samples INTEGER NOT NULL, payload TEXT NOT NULL)`);
        seed.prepare('INSERT INTO pending_history_block(factory_id,samples,payload) VALUES (?,?,?)')
            .run('mig', 2, JSON.stringify({ version: 1, rows: [tuple(10), tuple(11)] }));
    } finally { seed.close(); }

    const journal = new AlarmOutbox(legacyFile);
    try {
        assert.equal(journal.pendingSamples('mig'), 2, 'legacy blocks must migrate into separate history WAL');
        assert.equal(journal.database.prepare('SELECT COUNT(*) n FROM pending_history_block').get().n, 0);
        journal.recordFrame('mig', [tuple(12)]);
        assert.equal(journal.pendingSamples('mig'), 3);
        // Live snapshot while history WAL is open must include all 3 samples in portable row format.
        const liveSnap = path.join(root, 'mig-live.snap.db');
        await snapshotAlarmOutbox(legacyFile, liveSnap);
        const restored = new AlarmOutbox(path.join(root, 'mig-restored.db'));
        try {
            restored.beginImportSnapshot(liveSnap).commit();
            assert.equal(restored.pendingSamples('mig'), 3);
            assert.equal(restored.sampleBatch('mig', 10).length, 3);
        } finally { restored.close(); }
    } finally { journal.close(); }

    // collectorHealth surfaces per-factory history backlog, gap, and concrete error reason.
    const health = collectorHealth(
        { process: { status: 'running', lastHeartbeatAt: Date.now() } },
        {
            f1: {
                mode: 'integrated_plc',
                plcStatus: { devices: [{ deviceId: 'D1', status: 'connected', quality: 'good', lastReadAt: Date.now(), intervals: [1000] }] },
                collectorStatus: { status: 'connected', lastFrameAt: Date.now() },
                historyStorageStatus: {
                    status: 'error', pendingSamples: 420, lastError: '磁盘空间不足，暂停历史写入以保护报警记录',
                    gap: { samples: 15, paused: true, reason: '磁盘空间不足，暂停历史写入以保护报警记录' }
                },
                eventStorageStatus: { status: 'healthy', pendingEvents: 2, heldBatches: 0, volatileBatches: 0, unpersistedBatches: 0 }
            }
        }
    );
    assert.equal(health.state, 'degraded');
    assert.equal(health.factories[0].state, 'degraded');
    assert.match(health.reason, /磁盘空间不足/);
    assert.equal(health.factories[0].historyStorage.pendingSamples, 420);
    assert.equal(health.factories[0].historyStorage.gap.samples, 15);
    assert.equal(health.factories[0].eventStorage.pendingEvents, 2);
});
