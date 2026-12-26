'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { createRunDirectory, createTestDatabase } = require('./integration-test-utils.cjs');
const { createSuiteTestEnvironment } = require('./test-suite-environment.cjs');
// Set the persistence boundary BEFORE the first service import. Even a missed
// test double must never open the developer's normal outbox or business DB.
const sandbox = createRunDirectory('production-read-sandbox');
Object.assign(process.env, {
    NODE_ENV:'test', APP_DATA_DIR:sandbox, DB_TYPE:'sqlite', SQLITE_FILE:path.join(sandbox,'test.db'),
    DB_BACKUP_DIR:path.join(sandbox,'backup'), DB_RECOVERY_DIR:path.join(sandbox,'recovery')
});
delete process.env.SQLITE_RECOVERY_TEMPLATE;
delete process.env.SQLITE_UPGRADE_TEMPLATE;
delete process.env.PLC_TEST_SOURCE_DB;
test('the read-path suite fails closed before using production persistence',()=>{
    const config=require('../db/database').loadDatabaseConfig();
    assert.equal(config.type,'sqlite');
    assert.equal(path.resolve(config.filename),path.join(sandbox,'test.db'));
    assert.equal(process.env.APP_DATA_DIR,sandbox);
});
const Database = require('better-sqlite3');
const { factoryDevices, factoryPoints, publicDevice } = require('../services/factoryRead');
const { sampleQuality, liveQuality } = require('../services/pointReadQuality');
const PlcReader = require('../services/plcReader');
const { observedSamples } = require('../services/pointHistory');
const { pointAlarmReadings } = require('../services/pointAlarm');
const CollectorProcess = require('../services/collectorProcess');

test('only an explicit simulator can generate demo data and old estimates never become live metrics', t => {
    const { resolveDataMode, liveMetrics } = require('../services/dataMode');
    for (const input of [undefined, null, '', 'unknown', ' simulation ']) assert.equal(resolveDataMode(input, true),'external');
    assert.equal(resolveDataMode('integrated_plc',false),'external');
    assert.equal(resolveDataMode('integrated_plc',true),'integrated_plc');
    assert.equal(resolveDataMode('simulation',false),'simulation');
    const previous=global.dataEngine;
    t.after(()=>{global.dataEngine=previous;});
    const state = {mode:'integrated_plc',collectorStatus:{status:'connected',lastFrameAt:1000},
        metricSummary:{onlineDevices:0,totalDevices:2,runningDevices:0,alarmDevices:0,currentOutput:180,overallOee:92}};
    global.dataEngine={getFactoryStatuses:()=>({A:state})};
    assert.deepEqual(liveMetrics('A',2000),{factory_id:'A',source_mode:'integrated_plc',online_devices:0,total_devices:2,running_devices:0,alarm_devices:0});
    assert.equal(liveMetrics('B',2000),null);
    assert.equal(liveMetrics('A',20000),null);
    state.mode='external';
    assert.equal(liveMetrics('A',2000),null);
});

test('late simulator frames cannot populate PLC or external monitoring, history or alarm state', () => {
    const DataEngine = require('../services/dataEngine');
    const engine = new DataEngine({broadcastDeviceData(){assert.fail('wrong source published');}},
        {alarmOutbox(){assert.fail('wrong source reached persistence');}});
    const frame={sourceMode:'simulation',furnace_id:'A',timestamp:Date.now(),analog:{temp:777},
        simulationPoints:{1:{value:777,quality:'good',timestamp:Date.now()}}};
    for(const mode of ['external','integrated_plc']) {
        engine.currentMode=mode;
        engine._publishRealtimeData([frame]);
        assert.equal(engine.deviceSnapshots.size,0);
        engine.deviceSnapshots.set('A',frame);
        const response=engine.getPointRuntimeValues('A',[{id:1,name:'temp'}]);
        assert.equal(response.points[0].value,null);
        assert.equal(response.points[0].quality,'bad');
        assert.equal(response.snapshotTimestamp,null);
        engine.deviceSnapshots.clear();
    }
});

test('only accepted snapshots feed the monitor, alarm evaluator, history and broadcast',()=>{
    const Engine=require('../services/dataEngine');
    const sent=[],history=[],alerts=[];
    const engine=new Engine({broadcastDeviceData:frames=>sent.push(...frames)},{
        factoryId:'F',alarmOutbox:()=>({recordSamples:(_,records)=>history.push(...records)})
    });
    engine._flushPointSamples=async()=>{};
    engine.currentMode='integrated_plc';
    const reader=engine.plcReader=new PlcReader({},engine.deviceSnapshots);
    reader.stopped=false;
    reader.deviceStatus.set('A',{online:true,quality:'good'});
    engine._recordMetrics=async()=>{};
    engine._recordAlarmEvents=async(frames,alarms)=>{
        for(const frame of frames) {
            alerts.push([engine.deviceSnapshots.get('A')===frame,alarms.get(frame)[0].alarm]);
        }
    };
    const point={id:1,name:'bj1',device_id:'A',category:'status',point_kind:'alarm',sample_interval_ms:1000};
    const scan=(time,value)=>{
        const patch=reader._createEmptyDeviceData('A','One');
        patch.timestamp=time;
        patch.status.bj1=value;
        patch.quality.status.bj1='good';
        patch.pointMeta['status.bj1']={...point,field_name:'bj1',timestamp:time};
        return reader._mergeDevicePatch('A',patch);
    };
    const live=()=>engine.getPointRuntimeValues('A',[point]).points[0];
    const now=Date.now(),expired=scan(now-9000,true);
    assert.equal(live().value,null);
    engine._publishRealtimeData([expired]);
    assert.equal(sent[0].quality.status.bj1,'stale');
    assert.equal(live().quality,'stale');
    assert.equal(history[0].valueJson,'null');
    const valid=scan(now,true);
    assert.equal(live().value,null,'unpublished patches are not current');
    engine._publishRealtimeData([valid]);
    assert.equal(live().value,true);
    assert.equal(history[1].valueJson,'true');
    assert.equal(sent[1],engine.deviceSnapshots.get('A'));
    engine._publishRealtimeData([{...scan(now+1,false),sessionId:engine.sessionId-1}]);
    assert.equal(live().value,true);
    assert.deepEqual(alerts,[[true,null],[true,true]]);
    assert.equal(sent.length,2);
    assert.equal(reader.latestSnapshots,engine.deviceSnapshots);
});

test('worker stamps scans once, preserves slow sample identity and drops foreign frames', () => {
    const Engine = require('../services/dataEngine');
    const published = [];
    const engine = new Engine({ broadcastDeviceData(rows) { published.push(...rows); } }, {factoryId:'F'});
    engine.currentMode = 'integrated_plc';
    engine.historyStopped = engine.alarmStorageStopped = true;
    engine.historyPolicy = { metricMode:'off' };
    const reader = new PlcReader();
    function scan(field, id) {
        const patch = reader._createEmptyDeviceData('A','device');
        patch.analog[field] = 0;
        patch.quality.analog[field] = 'good';
        patch.pointMeta['analog.'+field] = {id,timestamp:patch.timestamp,category:'analog',field_name:field};
        engine._publishRealtimeData([reader._mergeDevicePatch('A',patch)]);
    }
    scan('slow',1); scan('fast',2);
    engine._publishRealtimeData([{furnace_id:'A',factoryId:'other'}]);
    assert.equal(published.length,2);
    const [a,b]=published;
    assert.ok(a.sessionId > 0 && a.sessionId === b.sessionId);
    assert.ok(b.sequence > a.sequence);
    assert.equal(b.pointMeta['analog.slow'].sampleSequence,a.sequence);
    assert.equal(b.pointMeta['analog.fast'].sampleSequence,b.sequence);
    assert.equal(new Engine({}).sessionId > b.sessionId,true);
    const {MotionInputResolver}=require('../services/motionInputs');
    const resolver=new MotionInputResolver();
    const motion=resolver.motionFrame({id:'A',loaded:{factoryId:'F',config:{}},lastFrame:b},Date.now());
    assert.equal(motion.factoryId,'F');
    assert.equal(motion.sourceMode,'integrated_plc');
    assert.equal(motion.sessionId,b.sessionId);
    assert.equal(motion.sequence,undefined);
});

test('simulation recovery cannot end the same factory/device/point PLC occurrence', t => {
    const { AlarmOutbox } = require('../services/alarmOutbox');
    const outbox = new AlarmOutbox(path.join(createRunDirectory('separate-alarm-modes'),'journal.db'));
    t.after(()=>outbox.close());
    const edge=(sourceMode,alarm,occurredAt)=>outbox.record('factory',[{
        deviceId:'A',deviceName:'A',pointId:'1',pointName:'hot',alarmText:'hot',condition:'!=0',
        quality:'good',sourceMode,alarm,occurredAt
    }]);
    assert.equal(edge('integrated_plc',true,1000),1);
    assert.equal(edge('simulation',false,2000),0);
    assert.equal(edge('simulation',true,3000),1);
    assert.equal(edge('simulation',false,4000),1);
    assert.equal(edge('integrated_plc',true,5000),0);
    assert.equal(edge('integrated_plc',false,4500),0,'late false after newer unchanged true');
    assert.equal(edge('integrated_plc',false,5000),0,'conflicting duplicate');
    assert.equal(edge('integrated_plc',false,6000),1);
    assert.equal(edge('simulation',false,7000),0);
    assert.equal(edge('simulation',true,6500),0,'late trigger after confirmed clear');
    const events=outbox.batch('factory');
    assert.deepEqual(events.map(e=>[e.sourceMode,e.startedAt,e.endedAt]),[
        ['integrated_plc',1000,null],['simulation',3000,null],['simulation',3000,4000],['integrated_plc',1000,6000]
    ]);
    assert.equal(events[0].occurrenceId,events[3].occurrenceId);
    assert.notEqual(events[0].occurrenceId,events[1].occurrenceId);
});

test('factory reads stay scoped and bounded for line devices and legacy workshop devices', async t => {
    const sqlite = new Database(':memory:');
    t.after(() => sqlite.close());
    sqlite.exec(`
        CREATE TABLE workshops(id TEXT PRIMARY KEY, factory_id TEXT);
        CREATE TABLE lines(id TEXT PRIMARY KEY, workshop_id TEXT);
        CREATE TABLE devices(id TEXT PRIMARY KEY, line_id TEXT, sort_order INTEGER, instance_config TEXT);
        CREATE TABLE data_points(id INTEGER PRIMARY KEY, device_id TEXT);
        INSERT INTO workshops VALUES ('wa','A'), ('wb','B');
        INSERT INTO lines VALUES ('la','wa'), ('lb','wb');
        INSERT INTO devices VALUES ('foreign','lb',0,'{"workshop_id":"wa"}'),
            ('broken','missing',0,'{"workshop_id":"wa"}'),('bad',NULL,0,'{'),('empty',NULL,0,'null'),
            ('local',NULL,0,'{"workshopId":"wa"}'),('other',NULL,0,'{"workshop_id":"wb"}');
    `);
    const insert = sqlite.prepare("INSERT INTO devices VALUES (?, 'la', ?, '{}')");
    for (let i = 0; i < 1000; i++) insert.run('d' + i, i);
    sqlite.exec('INSERT INTO data_points(device_id) SELECT id FROM devices');
    let calls = 0;
    const db = { all(sql, args) { calls++; assert.ok(args.length <= 500); return sqlite.prepare(sql).all(...args); } };
    const devices = await factoryDevices(db, 'A');
    const points = await factoryPoints(db, devices);
    assert.equal(calls, 5); // device query + workshop set + three point batches
    assert.equal(devices.length, 1001);
    assert.equal(points.length, 1001);
    assert.ok(points.every(p => p.device_id === 'local' || /^d\d+$/.test(p.device_id)));
    assert.ok(devices.every(d => !Object.hasOwn(d, 'owner_factory')));
    assert.deepEqual(await factoryDevices(db, 'A', { lineId: 'lb' }), []);
    assert.deepEqual(await factoryDevices(db, 'A', { deviceId: 'foreign' }), []);
    assert.equal((await factoryDevices(db, 'B', { deviceId: 'foreign' })).length, 1);
    assert.deepEqual(await factoryDevices(db, ''), []);
    assert.deepEqual(await factoryPoints(db, []), []);
    const raw = { plc_protocol: 'OPC_UA', plc_options: JSON.stringify({ password: 'fixture-only' }) };
    assert.ok(!JSON.stringify(publicDevice(raw)).includes('fixture-only'));
    assert.ok(raw.plc_options.includes('fixture-only'));
});

test('PLC snapshot reads cannot borrow identity or freshness from a sibling, heartbeat or write-only alias', () => {
    const reader = new PlcReader();
    reader.stopped = false;
    const point = { id: 5, device_id: 'A', category: 'analog', name: 'temp', sample_interval_ms: 1000 };
    const status = { deviceId: 'A', quality: 'good' };
    reader.deviceStatus.set('A', status);
    const now = Date.now();
    const meta = { id: '5', timestamp: now - 60000 };
    const frame = { furnace_id: 'A', timestamp: now, analog: { temp: 820 }, quality: { analog: { temp: 'good' } },
        pointMeta: { 'analog.temp': meta } };
    reader.latestSnapshots.set('A', frame);
    const read = patch => reader.getPointRuntimeValues('A', [{ ...point, ...patch }]).points[0];
    assert.equal(read().quality, 'stale');
    assert.equal(read().value, null);
    assert.equal(read().lastReadAt, now - 60000);
    assert.equal(liveQuality(read(), point, { deviceStatus: status }).quality, 'stale');
    assert.equal(sampleQuality('good', now - 6000, 1000, status, now), 'good');
    assert.equal(sampleQuality('good', now - 6001, 1000, status, now), 'stale');
    assert.equal(sampleQuality('good', now - 60000, 60000, status, now), 'good');
    for (const timestamp of [0, null, now + 60000]) {
        meta.timestamp = timestamp;
        assert.notEqual(read().quality, 'good');
    }
    meta.timestamp = now;
    for (const patch of [{ id: 6 }, { device_id: 'B' }, { access_type: 'WRITE' }]) {
        assert.equal(read(patch).value, null);
        assert.equal(read(patch).lastReadAt, null);
        assert.equal(read(patch).quality, 'bad');
    }
    for (const value of [0, false]) {
        frame.analog.temp = value;
        assert.equal(read().quality, 'good');
        assert.equal(read().value, value);
    }
    status.quality = 'bad';
    assert.equal(read().quality, 'bad');
    assert.equal(read().value, null);
    assert.equal(frame.quality.analog.temp, 'good');
    reader.stopped = true;
    assert.equal(read().value, null);
});

test('a motor scan does not refresh temperature, create history or close a BOOL alarm', () => {
    const reader = new PlcReader();
    reader.stopped = false;
    const now = Date.now();
    const temp = { id: 1, name: 'temp', device_id: 'A', category: 'analog', plc_tag: 'old', sample_interval_ms: 1000 };
    const motor = { id: 2, name: 'motor', device_id: 'A', category: 'motors', sample_interval_ms: 100 };
    const alarm = { id: 3, name: 'hot', device_id: 'A', category: 'status', sample_interval_ms: 1000, point_kind: 'alarm' };
    function patch(at, pairs) {
        const frame = reader._createEmptyDeviceData('A', 'fixture');
        frame.timestamp = at;
        for (const [p, value] of pairs) {
            frame[p.category][p.name] = value;
            frame.quality[p.category][p.name] = value === null ? 'bad' : 'good';
            frame.pointMeta[p.category + '.' + p.name] = { ...p, configuredTag: p.plc_tag, field_name: p.name, timestamp: at };
        }
        return reader._mergeDevicePatch('A', frame);
    }
    const first = patch(now - 8000, [[temp, 820], [alarm, true]]);
    const trigger = pointAlarmReadings(first, now - 8000)[0];
    assert.equal(trigger.alarm, true);
    assert.equal(trigger.occurredAt, now - 8000);
    const second = patch(now - 7900, [[motor, false]]);
    assert.equal(pointAlarmReadings(second, now - 7900)[0].observed, false);
    for (let i=2;i<80;i++) {
        const tick = patch(now-8000+i*100, [[motor, i%2===0]]);
        assert.equal(tick.quality.analog.temp, i<=60?'good':'stale');
        assert.equal(tick.quality.motors.motor,'good');
        assert.equal(pointAlarmReadings(tick,tick.timestamp)[0].observed,false);
    }
    const later = patch(now, [[motor, true]]);
    assert.equal(first.quality.analog.temp, 'good');
    assert.equal(later.quality.analog.temp, 'stale');
    assert.equal(later.quality.motors.motor, 'good');
    assert.equal(pointAlarmReadings(later, now)[0].alarm, null);
    assert.deepEqual(observedSamples('factory', [later], 'integrated_plc').map(row => row.pointId), ['2']);
    reader.deviceStatus.set('A', { deviceId: 'A', online: true, quality: 'good' });
    const points = reader.getPointRuntimeValues('A', [temp, motor, { ...temp, plc_tag: 'new' }]).points;
    assert.match(points[0].qualityReason, /未更新.*6 秒/);
    assert.equal(points[1].value, true);
    assert.match(points[2].qualityReason, /不匹配/);
    assert.equal(pointAlarmReadings(patch(now + 1, [[alarm, null]]), now + 1)[0].alarm, null);
    const recovered = pointAlarmReadings(patch(now + 2, [[alarm, false]]), now + 2)[0];
    assert.equal(recovered.alarm, false);
    assert.equal(recovered.occurredAt, now + 2);
    patch(now+100,[[alarm,true]]);
    const late=patch(now+50,[[alarm,false]]);
    assert.equal(pointAlarmReadings(late,now+100)[0].alarm,true,'late false must not clear the live snapshot');
    assert.equal(pointAlarmReadings(late,now+100)[0].observed,false);
    assert.equal(observedSamples('factory',[late],'integrated_plc').length,0);
    assert.equal(pointAlarmReadings(patch(now+200,[[alarm,false]]),now+200)[0].alarm,false);
});

test('a successful PLC read with no usable values is still a live connection', () => {
    const reader = new PlcReader();
    reader.stopped = false;
    reader.deviceStatus.set('A', { deviceId: 'A' });
    reader.deviceTaskIds.set('A', new Set(['task']));
    const point = { id: 1, name: 'temp', category: 'analog', tagName: 'temp', sample_interval_ms: 1000 };
    const task = { id: 'task', status: 'connected', devices: { A: { points: [point] } }, interval: 1000 };
    reader.tasks.set('task', task);
    let frame;
    reader.onData = rows => { frame = rows[0]; };
    reader._handleTaskReadSuccess(task, {});
    assert.equal(frame.communicationOnline, true);
    assert.equal(frame.quality.analog.temp, 'bad');
    assert.equal(frame.pointMeta['analog.temp'].expiresAt, frame.timestamp + 6000);
    assert.equal(reader.deviceStatus.get('A').online, true);
    assert.equal(reader.deviceStatus.get('A').abnormalPoints, 1);
    assert.equal(reader.currentStatus.status, 'connected');
    const { disconnectedFrame } = require('../services/pointReadQuality');
    const stopped = disconnectedFrame({ ...frame, motors: { run: true }, quality: { motors: { run: 'good' } },
        alarmSummary: { active: true, quality: 'good' } });
    assert.equal(stopped.communicationOnline, false);
    assert.equal(stopped.quality.motors.run, 'bad');
    assert.equal(stopped.alarmSummary.active, null);
    assert.equal(frame.communicationOnline, true);
});

test('oversized point replies reject only the read and leave the isolated collector running', async t => {
    const dir = createRunDirectory('point-reply-limit');
    const filename = await createTestDatabase(path.join(dir, 'factory.db'));
    const env = { ...createSuiteTestEnvironment(dir, 'read-test.cjs'), APP_DATA_DIR: dir, DB_TYPE: 'sqlite',
        SQLITE_FILE: filename, LICENSE_ENFORCE: 'false', UPLOADS_DIR: path.join(dir, 'uploads') };
    const collector = new CollectorProcess({ broadcastDeviceData() {}, broadcastStatus() {} }, { env });
    t.after(() => collector.dispose());
    await collector.start();
    const pid = collector.child.pid;
    const points = Array.from({ length: 1000 }, (_, id) => ({ id, name: 'test', label: 'x'.repeat(4100) }));
    const request = { deviceId: 'not-connected', points };
    assert.ok(Buffer.byteLength(JSON.stringify(request)) < 4 * 1024 * 1024 - 256);
    await assert.rejects(collector._rpc('points', request, 10000), /point response too large/);
    const unavailable = await collector.getPointRuntimeValues(request.deviceId, points);
    assert.equal(unavailable.deviceStatus.status, 'error');
    assert.ok(unavailable.points.every(p => p.value === null && p.quality === 'bad'));
    const result = await collector._rpc('points', { ...request, points: [] });
    assert.deepEqual(result.points, []);
    // Compact multi-device monitoring strips unused DB fields so the same 1000
    // verbose points succeed over IPC without hitting the 4 MiB reply limit.
    const compact = await collector.getDevicesPointRuntimeValues([{ deviceId: request.deviceId, points }], '', { totalTimeoutMs: 5000 });
    assert.equal(compact.length, 1);
    assert.equal(compact[0].points.length, 1000);
    assert.equal(compact[0].points[0].label, 'x'.repeat(4100));
    assert.equal(compact[0].deviceStatus?.monitorUnavailable, undefined);
    assert.equal(collector.child.pid, pid);
    assert.equal(collector.restartCount, 0);
    assert.equal(collector.pendingBytes, 0);
});

test('rail/lane line ownership beats conflicting workshop hints across factoryRead and historyPolicy', async t => {
    const { deviceInFactory, deviceBelongsToFactory } = require('../services/factoryRead');
    const { readHistoryPoints } = require('../services/historyPolicy');
    const sqlite = new Database(':memory:');
    t.after(() => sqlite.close());
    sqlite.exec(`
        CREATE TABLE workshops(id TEXT PRIMARY KEY, factory_id TEXT);
        CREATE TABLE lines(id TEXT PRIMARY KEY, workshop_id TEXT);
        CREATE TABLE devices(id TEXT PRIMARY KEY, name TEXT, line_id TEXT, sort_order INTEGER, instance_config TEXT);
        CREATE TABLE data_points(id INTEGER PRIMARY KEY, device_id TEXT, name TEXT, label TEXT, history_mode TEXT, history_days INTEGER);
        INSERT INTO workshops VALUES ('wa','A'), ('wb','B');
        INSERT INTO lines VALUES ('la','wa'), ('lb','wb');
        INSERT INTO devices VALUES
            ('rail_local_no_hint','Local Rail',NULL,0,'{"railLineId":"la"}'),
            ('lane_foreign_with_local_hint','Foreign Lane',NULL,1,'{"laneLineId":"lb","workshop_id":"wa"}'),
            ('rail_broken_with_local_hint','Broken Rail',NULL,2,'{"railLineId":"missing","workshop_id":"wa"}'),
            ('legacy_ws_only','Legacy WS',NULL,3,'{"workshop_id":"wa"}');
        INSERT INTO data_points(device_id, name, label, history_mode, history_days)
            SELECT id, 'temp', 'Temp', 'recent', 30 FROM devices;
    `);
    const db = {
        all(sql, args = []) { return sqlite.prepare(sql).all(...args); },
        get(sql, args = []) { return sqlite.prepare(sql).get(...args); }
    };
    const devicesA = await factoryDevices(db, 'A');
    const devicesB = await factoryDevices(db, 'B');
    assert.deepEqual(devicesA.map(d => d.id).sort(), ['legacy_ws_only', 'rail_local_no_hint']);
    assert.deepEqual(devicesB.map(d => d.id).sort(), ['lane_foreign_with_local_hint']);
    assert.ok(await deviceInFactory(db, 'rail_local_no_hint', 'A'));
    assert.equal(await deviceInFactory(db, 'lane_foreign_with_local_hint', 'A'), null);
    assert.equal(await deviceInFactory(db, 'rail_broken_with_local_hint', 'A'), null);
    assert.ok(await deviceInFactory(db, 'lane_foreign_with_local_hint', 'B'));
    assert.equal(await deviceBelongsToFactory(db, { id: 'x', line_id: null, instance_config: '{"laneLineId":"lb","workshop_id":"wa"}' }, 'A'), false);
    assert.equal(await deviceBelongsToFactory(db, { id: 'x', line_id: null, instance_config: '{"laneLineId":"lb","workshop_id":"wa"}' }, 'B'), true);
    const historyA = await readHistoryPoints(db, 'A');
    const historyB = await readHistoryPoints(db, 'B');
    assert.deepEqual(historyA.map(p => p.device_id).sort(), ['legacy_ws_only', 'rail_local_no_hint']);
    assert.deepEqual(historyB.map(p => p.device_id).sort(), ['lane_foreign_with_local_hint']);
});

test('same-ID config edits (scale, offset, expression, type, alarm condition) invalidate cached values and formula faults become bad', () => {
    const reader = new PlcReader({ factoryId: 'factory_A' });
    reader.stopped = false;
    const basePoint = {
        id: 42, device_id: 'D1', name: 'temp', tagName: 'D1.temp.42', category: 'analog',
        plc_tag: 'DB1,INT0', data_type: 'INT', access_type: 'READ',
        scale: 0.1, offset: 0, expression: 'x + 2', sample_interval_ms: 1000,
        point_kind: 'normal', alarm_condition: '!=0'
    };
    const patch = reader._assembleDeviceData('D1', { deviceName: 'Furnace 1', points: [basePoint] }, { 'D1.temp.42': 8000 });
    const merged = reader._mergeDevicePatch('D1', patch);
    assert.equal(merged.factoryId, 'factory_A');
    assert.equal(merged.analog.temp, 802);
    reader.deviceStatus.set('D1', { deviceId: 'D1', online: true, quality: 'good' });
    const good = reader.getPointRuntimeValues('D1', [basePoint]).points[0];
    assert.equal(good.quality, 'good');
    assert.equal(good.value, 802);
    for (const mutation of [
        { scale: 1 },
        { offset: 10 },
        { expression: 'x * 2' },
        { data_type: 'WORD' },
        { alarm_condition: '=0' }
    ]) {
        const read = reader.getPointRuntimeValues('D1', [{ ...basePoint, ...mutation }]).points[0];
        assert.equal(read.quality, 'bad', `mutation ${JSON.stringify(mutation)} must reject pre-edit value`);
        assert.equal(read.value, null);
        assert.match(read.qualityReason, /不匹配/);
    }
    // Formula errors (e.g. divide-by-zero or syntax error) must produce bad/null,
    // never silently fall back to the raw untransformed PLC register value.
    const badExprPoint = { ...basePoint, id: 43, tagName: 'D1.bad.43', name: 'bad_calc', expression: 'x / 0' };
    const badPatch = reader._assembleDeviceData('D1', { deviceName: 'Furnace 1', points: [badExprPoint] }, { 'D1.bad.43': 500 });
    assert.equal(badPatch.analog.bad_calc, null);
    assert.equal(badPatch.quality.analog.bad_calc, 'bad');
});

test('long-interval connected PLC tasks stay online between polls while genuine failures still go offline', () => {
    const reader = new PlcReader({ offlineAfterMs: 15000 });
    reader.stopped = false;
    const now = Date.now();
    const longTask = {
        id: 'plc1|30000', status: 'connected', hasFreshRead: true, interval: 30000,
        endpoint: { timeout: 5000 }, lastReadAt: now - 20000, lastConnectedAt: now - 50000,
        devices: { D1: { points: [{ id: 1 }] } }, qualityByDevice: new Map([['D1', { normal: 1, abnormal: 0 }]])
    };
    assert.equal(reader._isTaskOffline(longTask, now), false, 'healthy 30s task must not be offline at 20s');
    assert.equal(reader._isTaskOffline({ ...longTask, lastReadAt: now - 38000 }, now), true, 'stuck 30s task beyond interval+timeout+grace goes offline');
    const failingTask = { ...longTask, status: 'retrying', hasFreshRead: false, outageStartedAt: now - 16000 };
    assert.equal(reader._isTaskOffline(failingTask, now), true, 'retrying task still respects offlineAfterMs=15s');
    const { liveMetrics, factoryFreshnessMs } = require('../services/dataMode');
    // Mixed {1s, 60s} factory must not stretch factory-level silence detection to 180s;
    // disabled 1s devices must not shrink a pure 30s slow factory's freshness window.
    assert.equal(factoryFreshnessMs({
        plcStatus: { devices: [{ deviceId: 'D1', status: 'connected', intervals: [1000] }, { deviceId: 'D2', status: 'connected', intervals: [60000] }] }
    }), 15000);
    assert.equal(factoryFreshnessMs({
        plcStatus: { devices: [{ deviceId: 'D0', status: 'disabled', intervals: [1000] }, { deviceId: 'D1', status: 'connected', intervals: [30000] }] }
    }), 90000);
    const previous = global.dataEngine;
    try {
        global.dataEngine = {
            getFactoryStatuses: () => ({
                F1: {
                    mode: 'integrated_plc',
                    collectorStatus: { status: 'connected', lastFrameAt: now - 25000 },
                    plcStatus: { devices: [{ deviceId: 'D1', intervals: [30000] }] },
                    metricSummary: { runningDevices: 1, onlineDevices: 1, alarmDevices: 0, totalDevices: 1 }
                }
            })
        };
        assert.equal(liveMetrics('F1', now)?.online_devices, 1);
        assert.equal(liveMetrics('F1', now + 70000), null);
    } finally {
        global.dataEngine = previous;
    }
});

test('all-bad disconnect frames do not fake healthy collectorStatus and metric summaries ignore stale/bad statuses', async () => {
    const DataEngine = require('../services/dataEngine');
    const engine = new DataEngine({ broadcastDeviceData() {}, broadcastStatus() {} }, { factoryId: 'factory_X' });
    engine.activeFactoryId = 'factory_X';
    engine.currentMode = 'integrated_plc';
    engine.historyStopped = true;
    engine.alarmStorageStopped = true;
    engine.historyPolicy = { metricMode: 'off' };
    engine.collectorStatus = { status: 'retrying', message: '重连中', lastFrameAt: 1000, frames: 0, devices: 0 };
    const failedFrame = {
        furnace_id: 'D1', sourceMode: 'integrated_plc', communicationOnline: false, timestamp: Date.now(),
        status: { running: true, alarm: true },
        quality: { status: { running: 'bad', alarm: 'bad' } }
    };
    engine._publishRealtimeData([failedFrame]);
    assert.equal(failedFrame.factoryId, 'factory_X');
    assert.equal(engine.collectorStatus.status, 'retrying');
    assert.equal(engine.collectorStatus.lastFrameAt, 1000);

    // Metric counts must reject offline/stale/bad running & alarm values and honor alarmSummary;
    // metricMode='off' still updates lastMetricSnapshotAt for live-summaries.
    engine.historyPolicy = { metricMode: 'off' };
    engine.lastMetricSnapshotAt = 0;
    const metricNow = Date.now();
    await engine._writeMetrics([
        {
            furnace_id: 'D1', communicationOnline: true,
            status: { running: true, alarm: true },
            quality: { status: { running: 'stale', alarm: 'bad' } }
        },
        {
            furnace_id: 'D2', communicationOnline: true,
            status: { running: true, alarm: false },
            quality: { status: { running: 'good', alarm: 'good' } },
            alarmSummary: { active: true, quality: 'good' }
        },
        {
            furnace_id: 'D3_OFFLINE', communicationOnline: false,
            status: { running: true, alarm: true },
            quality: { status: { running: 'good', alarm: 'good' } },
            alarmSummary: { active: true, quality: 'good' }
        },
        {
            furnace_id: 'D4_EXPIRED_RUN', communicationOnline: true,
            status: { running: true, alarm: false },
            quality: { status: { running: 'good', alarm: 'good' } },
            pointMeta: { 'status.running': { id: '401', timestamp: metricNow - 20000, sample_interval_ms: 1000 } }
        }
    ]);
    assert.deepEqual(engine.metricSummary, { runningDevices: 1, alarmDevices: 1, onlineDevices: 3, totalDevices: 4 });
    assert.ok(engine.getFactoryStatuses().factory_X.lastMetricSnapshotAt > 0, 'metricMode=off must expose lastMetricSnapshotAt for live-summaries');
});

test('rawHistory enforces sourceMode isolation when specified and multi-device monitoring bounds total wait time', async t => {
    const { rawHistory } = require('../services/pointHistory');
    const sqlite = new Database(':memory:');
    t.after(() => sqlite.close());
    sqlite.exec(`CREATE TABLE point_samples (
        sample_key TEXT PRIMARY KEY, factory_id TEXT, device_id TEXT, point_id TEXT,
        point_key TEXT, point_name TEXT, unit TEXT, source_mode TEXT,
        sampled_at INTEGER, value_json TEXT, value_number REAL, quality TEXT, retention_until INTEGER
    )`);
    const now = Date.now();
    const ins = sqlite.prepare(`INSERT INTO point_samples VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL)`);
    ins.run('a'.repeat(64), 'F1', 'D1', '1', 'analog.temp', 'Temp', '°C', 'integrated_plc', now - 2000, '820', 820, 'good');
    ins.run('b'.repeat(64), 'F1', 'D1', '1', 'analog.temp', 'Temp', '°C', 'simulation', now - 1000, '999', 999, 'good');
    const db = { all(sql, args) { return sqlite.prepare(sql).all(...args); } };
    const plcOnly = await rawHistory(db, { factoryId: 'F1', deviceId: 'D1', pointId: '1', sourceMode: 'integrated_plc' }, { from: now - 5000, to: now });
    const simOnly = await rawHistory(db, { factoryId: 'F1', deviceId: 'D1', pointId: '1', sourceMode: 'simulation' }, { from: now - 5000, to: now });
    assert.deepEqual(plcOnly.rows.map(r => r.value), [820]);
    assert.deepEqual(simOnly.rows.map(r => r.value), [999]);

    // Bounded total deadline & distinct busy/timeout codes on CollectorProcess.
    const collector = new CollectorProcess({ broadcastDeviceData() {}, broadcastStatus() {} });
    collector.processStatus.status = 'running';
    collector._rpc = () => new Promise(resolve => setTimeout(() => resolve({ deviceStatus: null, snapshotTimestamp: null, points: [] }), 1500));
    const entries = Array.from({ length: 20 }, (_, i) => ({ deviceId: 'D' + i, points: [{ id: i, name: 'temp' }] }));
    const started = Date.now();
    const results = await collector.getDevicesPointRuntimeValues(entries, 'F1', { maxConcurrency: 4, totalTimeoutMs: 350, perDeviceTimeoutMs: 300 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `bounded multi-device monitor should not hang serially (took ${elapsed}ms)`);
    assert.equal(results.length, 20);
    assert.ok(results.some(r => r.deviceStatus?.monitorReasonCode === 'COLLECTOR_TIMEOUT'));

    // Busy queue produces COLLECTOR_BUSY instead of PLC offline.
    const busyCollector = new CollectorProcess({ broadcastDeviceData() {}, broadcastStatus() {} });
    busyCollector.processStatus.status = 'running';
    busyCollector.child = { connected: true };
    for (let i = 0; i < 64; i++) busyCollector.pending.set(i, { bytes: 0, timer: null, finish() {} });
    const busy = await busyCollector.getPointRuntimeValues('D1', [{ id: 1, name: 'temp' }]);
    assert.equal(busy.deviceStatus.monitorUnavailable, true);
    assert.equal(busy.deviceStatus.monitorReasonCode, 'COLLECTOR_BUSY');
    assert.match(busy.deviceStatus.message, /繁忙/);

    // Verify single-source configVersion (including scientific-scale floats) and O(1) simulation status lookup.
    const { pointConfigVersion } = require('../services/pointReadQuality');
    assert.equal(pointConfigVersion({
        plc_tag: 'DB1,INT0', data_type: 'INT', access_type: 'READ', category: 'analog',
        name: 'temp', scale: 0.00001, offset: 0, expression: 'x + 2', sample_interval_ms: 1000,
        point_kind: 'normal', alarm_condition: '!=0'
    }), '["DB1,INT0","","","","INT","READ","analog","","temp","0.00001","0","x + 2","1000","normal","!=0"]');

    // Verify compact IPC merge never leaks static DB quality='good' when a runtime slot is missing or mismatched.
    const compactCollector = new CollectorProcess({ broadcastDeviceData() {}, broadcastStatus() {} });
    compactCollector.processStatus.status = 'running';
    compactCollector._rpc = async () => ({
        deviceStatus: { deviceId: 'D1', status: 'connected', quality: 'good' },
        snapshotTimestamp: Date.now(),
        points: [{ id: 2, value: 99, quality: 'good', qualityReason: '', lastReadAt: 1700000000000 }]
    });
    const mergedCompact = await compactCollector.getPointRuntimeValues('D1', [
        { id: 1, name: 'missing_pt', quality: 'good' },
        { id: 2, name: 'reordered_pt', quality: 'good' }
    ], 'F1', { compact: true });
    assert.equal(mergedCompact.points[0].quality, 'bad', 'missing compact slot must not leak DB default quality=good');
    assert.equal(mergedCompact.points[0].value, null);
    assert.equal(mergedCompact.points[1].quality, 'good', 'matched compact point by ID must still merge');
    assert.equal(mergedCompact.points[1].value, 99);

    // Verify TCP-connected task with zero successful reads (hasFreshRead=false) is never reported online=true.
    const silentReader = new PlcReader({ offlineAfterMs: 15000 });
    const silentTask = {
        id: 'task-silent', status: 'connected', hasFreshRead: false, interval: 1000,
        lastConnectedAt: Date.now(), lastReadAt: null, outageStartedAt: null, nextRetryAt: null,
        lastError: '', retryCount: 0, qualityByDevice: new Map(), devices: { D_SILENT: { points: [{ id: 1 }] } }
    };
    silentReader.tasks.set(silentTask.id, silentTask);
    silentReader.deviceTaskIds.set('D_SILENT', new Set([silentTask.id]));
    silentReader.deviceStatus.set('D_SILENT', { deviceId: 'D_SILENT', deviceName: 'Silent PLC', noReadablePoints: false });
    silentReader._refreshDeviceStatuses();
    assert.equal(silentReader.deviceStatus.get('D_SILENT').status, 'connecting');
    assert.equal(silentReader.deviceStatus.get('D_SILENT').online, false, 'TCP handshake without any read must not report online=true');

    const DataEngine = require('../services/dataEngine');
    const simEngine = new DataEngine({ broadcastDeviceData() {}, broadcastStatus() {} });
    simEngine.currentMode = 'simulation';
    simEngine.plcStatus = { status: 'simulating' };
    simEngine.collectorStatus = { status: 'connected' };
    simEngine.simulator = {
        stopped: false,
        pollIntervalMs: 1000,
        devices: Array.from({ length: 50 }, (_, i) => ({ id: 'S' + i, name: 'Sim ' + i })),
        devicesById: new Map(Array.from({ length: 50 }, (_, i) => ['S' + i, { id: 'S' + i, name: 'Sim ' + i }]))
    };
    let fullScans = 0;
    simEngine._simulationDeviceStatuses = () => { fullScans++; return []; };
    const simRes = simEngine.getPointRuntimeValues('S25', [{ id: 1, device_id: 'S25', name: 'temp' }, { id: 2, device_id: 'OTHER_DEVICE', name: 'temp' }]);
    assert.equal(fullScans, 0, 'single-device monitor read must not scan all N simulation devices');
    assert.equal(simRes.deviceStatus.deviceId, 'S25');
    assert.equal(simRes.points[1].quality, 'bad');
    assert.match(simRes.points[1].qualityReason, /不匹配/);
});
