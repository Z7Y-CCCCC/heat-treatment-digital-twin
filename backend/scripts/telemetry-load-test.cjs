'use strict';
// Synthetic frames only. Never start the collector or use an existing database.
// --sustained: also measure scheduling lag at 2000 points / 100 ms, DB online.
// --burst: same pressure for 12 s. --soak: 200 points / 100 ms for 3 min,
// including 30 s of blocked writes followed by recovery under continuing load.
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRunDirectory } = require('./integration-test-utils.cjs');
const dir = createRunDirectory('telemetry-load');
const filename = path.join(dir, 'business.db');
for (const key of Object.keys(process.env)) {
    if (/^(MYSQL_|DB_|SQLITE_|DATABASE_|PLC_)/.test(key)) delete process.env[key];
}
Object.assign(process.env, { DB_TYPE:'sqlite', SQLITE_FILE:filename, APP_DATA_DIR:dir,
    DB_BACKUP_DIR:path.join(dir,'backup'), DB_RECOVERY_DIR:path.join(dir,'recovery'),
    UPLOADS_DIR:path.join(dir,'uploads'), LICENSE_ENFORCE:'false', APP_EMPTY_INSTALL:'1' });
const database = require('../db/database');
const config = database.loadDatabaseConfig();
assert.equal(config.type, 'sqlite');
assert.equal(path.resolve(config.filename), filename);
const WsServer = require('../services/wsServer');
const { AlarmOutbox } = require('../services/alarmOutbox');
const { DEFAULT_POLICY } = require('../services/historyPolicy');

function frame(count, timestamp, tick) {
    const analog = {}, quality = {}, pointMeta = {};
    for (let i = 1; i <= count; i++) {
        const key = 'p' + i;
        analog[key] = i === 1 ? tick % 2 === 0 : i + tick;
        quality[key] = 'good';
        pointMeta['analog.' + key] = { id:String(i), timestamp, sample_interval_ms:100, is_alarm:i === 1 };
    }
    return { furnace_id:'test', communicationOnline:true, timestamp, analog, quality:{ analog:quality }, pointMeta };
}
function hubWithPeers(count, blocked = false) {
    const hub = new WsServer();
    for (let i = 0; i < count; i++) {
        hub.clients.add({ readyState:1, bufferedAmount:0, sent:0,
            send(text, done) { this.sent++; this.last = text; if (!blocked) done(); } });
    }
    return hub;
}

function fanout() {
    for (const [count, blocked] of [[1,false],[32,false],[8,true]]) {
        const hub = hubWithPeers(count, blocked);
        const times = [];
        for (let i = 0; i < 25; i++) {
            const device = frame(2000, Date.now(), i);
            device.analog.p1 = false;
            const start = performance.now();
            hub.broadcastDeviceData([device]);
            if (i >= 4) times.push(performance.now() - start);
        }
        for (const peer of hub.clients) {
            const queue = hub.outbound.get(peer);
            assert.equal(queue.queue.length, blocked ? 1 : 0);
            const text = blocked ? queue.queue[0].text : peer.last;
            assert.equal(JSON.parse(text).payload.devices[0].analog.p2000, 2024);
        }
        console.log('2000 points, peers', count, 'blocked', blocked, 'median ms', times.sort((a,b)=>a-b)[10].toFixed(2));
        hub.close();
    }
}

async function main() {
    const soak = process.argv.includes('--soak'), burst = process.argv.includes('--burst');
    const sustained = soak || burst || process.argv.includes('--sustained');
    const ticks = soak ? 1800 : burst ? 120 : sustained ? 40 : 20;
    const count = soak ? 200 : sustained ? 2000 : 500;
    const expected = ticks * count;
    fanout();
    const db = await database.getDb();
    const journal = new AlarmOutbox(path.join(dir, 'outbox.db'));
    const { TelemetryWriter } = require('../services/telemetryWriter');
    const writer = new TelemetryWriter();
    // Stall the business DB only. Real synchronous outbox commits still run.
    let resume;
    const gate = new Promise(resolve => { resume = resolve; });
    const DataEngine = require('../services/dataEngine');
    const hub = hubWithPeers(16);
    const engine = new DataEngine(hub, { alarmOutbox:() => journal, writer:sustained && !soak ? writer : {
        async send(type, payload) { await gate; return writer.send(type, payload); }
    } });
    const factory = 'load';
    engine.activeFactoryId = factory;
    engine.currentMode = 'integrated_plc';
    engine.historyPolicy = { ...DEFAULT_POLICY, metricMode:'off' };
    try {
        engine.historyPolicy.recentEnabled = false;
        const off = [];
        for (let i = 0; i < 25; i++) {
            const device = frame(2000, Date.now(), i);
            device.pointMeta['analog.p1'].is_alarm = false;
            const start = performance.now();
            engine._publishRealtimeData([device]);
            if (i >= 4) off.push(performance.now() - start);
        }
        assert.equal(journal.pendingSamples(factory), 0);
        console.log('history off 2000 points, 16 peers median ms', off.sort((a,b)=>a-b)[10].toFixed(2));
        engine.historyPolicy.recentEnabled = true;
        const now = Date.now(), times = [];
        let maxLag = 0, peakPending = 0, releasedAt, historyCaughtUpMs, alarmCaughtUpMs;
        for (let tick = 0; tick < ticks; tick++) {
            const target = now + tick * 100;
            if (sustained) {
                while (Date.now() < target) await new Promise(done => setTimeout(done, target - Date.now()));
                maxLag = Math.max(maxLag, Date.now() - target);
            }
            if (soak && tick === 300) {
                assert.equal(journal.pendingSamples(factory), 300 * count);
                assert.equal(journal.pending(factory), 300);
                releasedAt = Date.now();
                resume();
            }
            if (releasedAt) {
                if (!journal.pendingSamples(factory)) historyCaughtUpMs ??= Date.now() - releasedAt;
                if (!journal.pending(factory)) alarmCaughtUpMs ??= Date.now() - releasedAt;
            }
            if (soak && tick % 300 === 0)
                console.log('checkpoint', tick, journal.pendingSamples(factory), journal.pending(factory), historyCaughtUpMs, alarmCaughtUpMs);
            const device = frame(count, sustained ? target : target - ticks * 100, tick);
            const start = performance.now();
            engine._publishRealtimeData([device]);
            times.push(performance.now() - start);
            peakPending = Math.max(peakPending, journal.pendingSamples(factory));
            await new Promise(resolve => setImmediate(resolve));
        }
        for (const peer of hub.clients) {
            assert.equal(peer.sent, 25 + ticks);
            assert.equal(JSON.parse(peer.last).payload.devices[0].analog['p' + count], count + ticks - 1);
        }
        if (!sustained) {
            assert.equal(journal.pendingSamples(factory), expected);
            assert.equal(journal.pending(factory), ticks);
        }
        const afterInput = journal.pendingSamples(factory), drainingAt = Date.now();
        resume();
        await Promise.all([engine.historyWritePending, engine.alarmWritePending]);
        for (let i = 0; i <= Math.ceil(expected / 2048) && journal.pendingSamples(factory); i++) {
            await engine._flushPointSamples();
            assert.notEqual(engine.historyStorageStatus.status, 'error');
        }
        assert.equal(journal.pendingSamples(factory), 0);
        assert.equal(journal.pending(factory), 0);
        const drainMs = Date.now() - drainingAt;
        const samples = await db.get('SELECT COUNT(*) n, COUNT(DISTINCT sample_key) unique_n FROM point_samples WHERE factory_id=?',[factory]);
        assert.deepEqual([samples.n, samples.unique_n], [expected,expected]);
        const events = await db.all('SELECT level, value FROM event_logs WHERE factory_id=?',[factory]);
        assert.equal(events.length, ticks);
        const pairs = new Map();
        for (const row of events) {
            const event = JSON.parse(row.value);
            assert.equal(event.endedAt - event.startedAt, 100);
            const pair = pairs.get(event.occurrenceId) || [];
            assert.equal(event.active, false); // closed occurrence on both rows
            pair.push(row.level);
            pairs.set(event.occurrenceId, pair);
        }
        assert.equal(pairs.size, ticks / 2);
        for (const pair of pairs.values()) assert.deepEqual(pair.sort(), ['critical','info']);
        console.log('PASS integrity', { samples:expected, alarmPairs:pairs.size, peers:16, peakPending,
            afterInput, drainMs, historyCaughtUpMs, alarmCaughtUpMs,
            elapsedMs:Date.now()-now, publishMedianMs:times.sort((a,b)=>a-b)[ticks/2].toFixed(2),
            publishMaxMs:times.at(-1).toFixed(2), maxLagMs:sustained ? maxLag : null });
        if (soak) {
            assert.ok(historyCaughtUpMs && alarmCaughtUpMs, 'did not catch up during continued acquisition');
            assert.ok(afterInput <= 10 * count, 'over one second of backlog at end of soak');
        }
        if (sustained && maxLag >= 100) throw Error('Missed at least one 100ms sampling deadline');
    } finally {
        resume();
        hub.close();
        engine.historyStopped = engine.alarmStorageStopped = true;
        clearTimeout(engine.historyRetryTimer);
        clearTimeout(engine.alarmRetryTimer);
        await Promise.allSettled([engine.historyWritePending, engine.alarmWritePending]);
        await writer.close();
        journal.close();
        await database.closeDb();
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
