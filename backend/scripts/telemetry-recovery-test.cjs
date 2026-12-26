'use strict';
// No PLC connections or inherited business databases. A child intentionally
// exits after a real SQLite commit but before either local acknowledgement.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createRunDirectory, requireTestPath } = require('./integration-test-utils.cjs');
const crashing = process.argv[2] === '--after-commit';
const dir = crashing ? requireTestPath(process.argv[3]) : createRunDirectory('telemetry-recovery');
const filename = path.join(dir, 'business.db');
for (const key of Object.keys(process.env)) {
    if (/^(MYSQL_|DB_|SQLITE_|DATABASE_|PLC_)/.test(key)) delete process.env[key];
}
Object.assign(process.env, { APP_DATA_DIR:dir, DB_TYPE:'sqlite', SQLITE_FILE:filename,
    DB_BACKUP_DIR:path.join(dir,'backup'), DB_RECOVERY_DIR:path.join(dir,'recovery'),
    APP_EMPTY_INSTALL:'1', LICENSE_ENFORCE:'false' });
const database = require('../db/database');
const config = database.loadDatabaseConfig();
assert.equal(config.type, 'sqlite');
assert.equal(path.resolve(config.filename), filename);
const DataEngine = require('../services/dataEngine');
const { TelemetryWriter } = require('../services/telemetryWriter');
const { AlarmOutbox, snapshotAlarmOutbox } = require('../services/alarmOutbox');
const { observedSamples, decodeHistoryBlock } = require('../services/pointHistory');
const { DEFAULT_POLICY } = require('../services/historyPolicy');
const factory = 'test';
const journalPath = path.join(dir, 'outbox.db');

function fixture() {
    const journal = new AlarmOutbox(journalPath);
    const writer = new TelemetryWriter();
    const frames = [];
    const engine = new DataEngine({ broadcastDeviceData: rows => frames.push(rows[0].status.alarm) },
        { factoryId:factory, writer, alarmOutbox:() => journal });
    engine.activeFactoryId = factory;
    engine.currentMode = 'integrated_plc';
    engine.historyPolicy = { ...engine.historyPolicy, metricMode:'off' };
    const publish = (alarm, timestamp) => engine._publishRealtimeData([{
        furnace_id:'device', timestamp, communicationOnline:true, status:{alarm}, quality:{status:{alarm:'good'}},
        pointMeta:{'status.alarm':{id:'1',is_alarm:true,timestamp,sample_interval_ms:100}}
    }]);
    return { journal, writer, frames, engine, publish };
}

async function main() {
    if (crashing) {
        const { journal, publish } = fixture();
        let confirmations = 0;
        const loseAck = () => {
            if (++confirmations === 2) process.exit(73);
            throw Error('injected lost acknowledgement');
        };
        journal.acknowledge = journal.acknowledgeBlock = loseAck;
        publish(true, Date.now() - 500);
        publish(false, Date.now() - 100);
        return;
    }
    assert.equal(fs.existsSync(filename), false);
    const probe = new TelemetryWriter();
    try {
        await assert.rejects(probe.send('history', []), /open database|cannot open|unable to open/i);
        assert.equal(fs.existsSync(filename), false, 'workers cannot create business databases');
    } finally { await probe.close(); }
    const db = await database.getDb();
    const child = spawnSync(process.execPath, [__filename, '--after-commit', dir],
        { timeout:15000, windowsHide:true, encoding:'utf8' });
    assert.equal(child.status, 73, child.stderr);
    const count = async table => (await db.get('SELECT COUNT(*) n FROM ' + table + ' WHERE factory_id=?', [factory])).n;
    assert.equal(await count('event_logs'), 1);
    assert.equal(await count('point_samples'), 1);
    const { journal, engine, writer, frames, publish } = fixture();
    try {
        assert.equal(journal.pending(factory), 2);
        assert.equal(journal.pendingSamples(factory), 2);
        const snapshot = path.join(dir, 'snapshot.db');
        await snapshotAlarmOutbox(journalPath, snapshot);
        const restored = new AlarmOutbox(path.join(dir, 'restored.db'));
        try {
            restored.beginImportSnapshot(snapshot).commit();
            assert.equal(restored.pending(factory), 2);
            assert.equal(restored.sampleBatch(factory).length, 2);
        } finally { restored.close(); }
        await Promise.all([engine._drainAlarmEvents(), engine._flushPointSamples()]);
        assert.equal(journal.pending(factory), 0);
        assert.equal(journal.pendingSamples(factory), 0);
        assert.equal(await count('event_logs'), 2);
        assert.equal(await count('point_samples'), 2);
        const rows = await db.all('SELECT value FROM event_logs WHERE factory_id=?', [factory]);
        assert.deepEqual(JSON.parse(rows[0].value), JSON.parse(rows[1].value));
        assert.equal(JSON.parse(rows[0].value).active, false);

        const lock = new (require('better-sqlite3'))(filename, { fileMustExist:true });
        try {
            lock.exec('BEGIN IMMEDIATE');
            const now = Date.now();
            for (let i = 0; i < 10; i++) {
                publish(i % 2 === 0, now + i);
                await new Promise(done => setTimeout(done, 20));
            }
            assert.ok(Date.now() - now < 2000, 'business lock blocked acquisition');
            assert.deepEqual(frames, Array.from({length:10}, (_, i) => i % 2 === 0));
            assert.equal(journal.pending(factory), 10);
            assert.equal(journal.pendingSamples(factory), 10);
        } finally { lock.close(); }
        await Promise.all([engine.alarmWritePending, engine.historyWritePending]);
        assert.equal(await count('event_logs'), 12);
        assert.equal(await count('point_samples'), 12);
        assert.equal(journal.pending(factory) + journal.pendingSamples(factory), 0);

        // Kill just the alarm writer while the collector keeps sampling.
        // Never manually drain it: the supervisor must recreate the lane.
        const old = writer.alarms.worker;
        const exiting = old.terminate();
        publish(true, Date.now());
        await exiting;
        await new Promise(done => setTimeout(done, 20));
        publish(false, Date.now());
        for (let i = 0; i < 100 && (journal.pending(factory) || journal.pendingSamples(factory)); i++)
            await new Promise(done => setTimeout(done, 50));
        assert.notEqual(writer.alarms.worker, old);
        assert.equal(journal.pending(factory) + journal.pendingSamples(factory), 0);
        assert.equal(await count('event_logs'), 14);
        assert.equal(await count('point_samples'), 14);

        // The compact format must replay to the same keys and types even
        // after changing modes. A legacy row may overlap an entire block.
        const timestamp = Date.now();
        const device = { furnace_id:'device', timestamp, analog:{x:0,y:'001',z:17,b:false},
            quality:{analog:{x:'good',y:'good',z:'stale',b:'good'}}, pointMeta:{} };
        for (const key of Object.keys(device.analog))
            device.pointMeta['analog.'+key] = { id:key, timestamp, label:'点位'+key, unit:'℃' };
        const policies = new Map([['b',{ deviceId:'device', mode:'permanent' }]]);
        const args = [factory, [device], 'simulation', DEFAULT_POLICY, policies];
        const rowsBefore = observedSamples(...args);
        const tuples = observedSamples(...args, true);
        journal.recordSamples(factory, rowsBefore.slice(0, 1));
        journal.recordFrame(factory, tuples);
        assert.deepEqual(decodeHistoryBlock(factory, journal.nextBlock.get(factory)), rowsBefore);
        await engine._flushPointSamples();
        assert.equal(journal.pendingSamples(factory), 0);
        const persisted = await db.all('SELECT * FROM point_samples WHERE factory_id=? AND source_mode=?', [factory,'simulation']);
        assert.equal(persisted.length, 4);
        for (const row of rowsBefore) {
            const stored = persisted.find(item => item.sample_key === row.sampleKey);
            assert.equal(stored.value_json, row.valueJson);
            assert.equal(stored.retention_until, row.retentionUntil);
            assert.equal(stored.quality, row.quality);
        }
        console.log('PASS crash after both commits, dual replay, snapshot restore, locked business DB and worker restart');
    } finally {
        await engine.stop();
        await writer.close();
        journal.close();
        await database.closeDb();
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
