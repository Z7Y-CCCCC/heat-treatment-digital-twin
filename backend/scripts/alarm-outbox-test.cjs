const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { spawnSync } = require('node:child_process');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { createRunDirectory } = require('./integration-test-utils.cjs');

const directory = createRunDirectory('alarm-outbox');
Object.assign(process.env, {
    NODE_ENV: 'test', APP_DATA_DIR: path.join(directory, 'data'), DB_TYPE: 'sqlite',
    SQLITE_FILE: path.join(directory, 'data', 'business.db'),
    DB_BACKUP_DIR: path.join(directory, 'backups'), DB_RECOVERY_DIR: path.join(directory, 'recovery')
});
delete process.env.SQLITE_RECOVERY_TEMPLATE;
delete process.env.SQLITE_UPGRADE_TEMPLATE;
const database = require('../db/database');
const { AlarmOutbox, getAlarmOutbox, closeAlarmOutbox, snapshotAlarmOutbox } = require('../services/alarmOutbox');
const { evaluateAlarm, pointAlarmReadings, alarmEventDetails } = require('../services/pointAlarm');
const results = [];
const engines = [];
const journals = [];
let db;

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

function engineWithDatabase(handle, outbox, factoryId = 'factory_default') {
    const target = require.resolve('../services/dataEngine');
    const isolated = new Module(target, module);
    isolated.filename = target;
    isolated.paths = Module._nodeModulePaths(path.dirname(target));
    const originalRequire = isolated.require.bind(isolated);
    isolated.require = request => request === '../db/database' ? { getDb: async () => handle } : originalRequire(request);
    isolated._compile(fs.readFileSync(target, 'utf8'), target);
    const engine = new isolated.exports({}, { alarmOutbox: () => outbox, factoryId });
    engine.activeFactoryId = factoryId;
    engines.push(engine);
    return engine;
}

function journal(name) {
    const outbox = new AlarmOutbox(path.join(directory, `${name}.db`));
    journals.push(outbox);
    return outbox;
}
function alarm(deviceId, value, quality = 'good') {
    return [{ furnace_id: deviceId, status: { alarm: value }, quality: { status: { alarm: quality } } }];
}
async function retryNow(engine) {
    clearTimeout(engine.alarmRetryTimer);
    engine.alarmRetryTimer = null;
    return engine._drainAlarmEvents();
}
async function check(name, callback) {
    try { await callback(); results.push({ name, passed: true }); console.log(`PASS ${name}`); }
    catch (error) { results.push({ name, passed: false, error: error.stack }); console.error(`FAIL ${name}: ${error.stack}`); }
}

async function main() {
    db = await database.getDb();
    const factory = 'factory_default';
    const pointFrame = (id,active,timestamp,text='fault') => [{
        furnace_id:id,communicationOnline:true,status:{bj1:active},quality:{status:{bj1:'good'}},
        pointMeta:{'status.bj1':{id:'99',name:'bj1',point_kind:'alarm',sample_interval_ms:1000,timestamp,alarm_text:text}}
    }];
    const readEdges = id => db.all('SELECT value,collector_event_id FROM event_logs WHERE source_id=? ORDER BY id',[id]);
    async function verifyPair(id,start,end) {
        const rows=await readEdges(id);
        assert.equal(rows.length,2);
        assert.equal(new Set(rows.map(r=>r.collector_event_id)).size,2);
        const [trigger,recovery]=rows.map(alarmEventDetails);
        assert.deepEqual(trigger,recovery);
        assert.equal(trigger.alarm_started_at,new Date(start).toISOString());
        assert.equal(trigger.alarm_ended_at,new Date(end).toISOString());
    }
    for (const fault of ['readonly','full']) await check('real SQLite business '+fault+' retains both transitions until delivery',async()=>{
        const id='business-'+fault, outbox=journal(id), time=Date.now()-500;
        const Database=require('better-sqlite3');
        const blocked=new Database(process.env.SQLITE_FILE,{fileMustExist:true,readonly:fault==='readonly'});
        if (fault==='full') blocked.pragma('max_page_count='+blocked.pragma('page_count',{simple:true}));
        const engine=engineWithDatabase({
            get:(sql,params)=>blocked.prepare(sql).get(params),
            run:(sql,params)=>blocked.prepare(sql).run(params)
        },outbox);
        engine.currentMode='integrated_plc';
        try {
            await assert.rejects(engine._recordAlarmEvents(pointFrame(id,true,time,'满'.repeat(3999))),
                {code:fault==='full'?'SQLITE_FULL':'SQLITE_READONLY'});
            await engine._recordAlarmEvents(pointFrame(id,false,time+100));
            assert.equal(outbox.pending(factory),2);
            assert.equal(engine.getStatus().eventStorageStatus.status,'error');
            assert.equal((await readEdges(id)).length,0);
        } finally {await engine.stop(); blocked.close();}
        const recovered=engineWithDatabase(db,outbox);
        recovered.currentMode='simulation';
        await recovered._drainAlarmEvents();
        await recovered._drainAlarmEvents();
        await verifyPair(id,time,time+100);
        assert.ok((await readEdges(id)).every(row=>!row.collector_event_id.startsWith('sim:')));
        assert.equal(outbox.pending(factory),0);
        await recovered.stop();
    });
    await check('hard exits after reserve commit, replay commit and business commit do not lose or duplicate a pulse',async()=>{
        const id='fault-power',filename=path.join(directory,id+'.db'),time=Date.now()-500;
        const childCode=`
            const fs=require('node:fs');
            const [stage,filename,marker,start]=process.argv.slice(1);
            const outbox=new (require('../services/alarmOutbox').AlarmOutbox)(filename);
            function crash(){
                fs.writeFileSync(marker,stage);
                process.kill(process.pid,'SIGKILL');
            }
            if(stage==='reserve'){
                outbox.database.pragma('query_only=ON');
                for (const alarm of [true,false]) {
                    try {
                        outbox.record('factory_default',[{deviceId:'fault-power',deviceName:'A',pointId:'99',pointName:'bj1',
                            alarmText:'power',alarm,quality:'good',condition:'!=0',sourceMode:'integrated_plc',
                            occurredAt:Number(start)+(alarm?0:100)}]);
                    } catch(error) { if (!error.heldBatches) throw error; }
                }
                if(outbox.held('factory_default')===2) crash();
            } else if(stage==='replay'){
                outbox.releaseHeld={run:crash};
                outbox.replayHeld('factory_default');
            } else {
                const database=require('../db/database');
                const client=new (require('better-sqlite3'))(process.env.SQLITE_FILE,{fileMustExist:true});
                client.pragma('synchronous=FULL');
                database.getDb=async()=>({
                    get:(sql,params)=>client.prepare(sql).get(params),
                    run:(sql,params)=>client.prepare(sql).run(params)
                });
                const Engine=require('../services/dataEngine');
                const engine=new Engine({},{alarmOutbox:()=>outbox});
                outbox.acknowledge=crash;
                engine._drainAlarmEvents().catch(error=>{console.error(error);process.exitCode=1;});
            }`;
        for (const stage of ['reserve','replay','business']) {
            const marker=path.join(directory,stage+'.marker');
            const child=spawnSync(process.execPath,['-e',childCode,stage,filename,marker,String(time)],
                {cwd:__dirname,windowsHide:true,timeout:15000,encoding:'utf8'});
            assert.ifError(child.error);
            assert.ok(fs.existsSync(marker),child.stderr);
            assert.equal(fs.readFileSync(marker,'utf8'),stage);
            assert.notEqual(child.status,0);
            if (stage==='reserve') await assert.rejects(snapshotAlarmOutbox(filename,path.join(directory,'incomplete.db')),/应急报警/);
        }
        assert.equal((await readEdges(id)).length,1);
        const recovered=journal(id),engine=engineWithDatabase(db,recovered);
        assert.equal(recovered.pending(factory),2);
        await engine._drainAlarmEvents();
        await engine._drainAlarmEvents();
        await verifyPair(id,time,time+100);
        assert.equal(recovered.pending(factory),0);
        assert.equal(recovered.held(factory),0);
        assert.equal(recovered.database.pragma('quick_check',{simple:true}),'ok');
        await engine.stop();
    });
    for(const fault of ['readonly','full']) await check('short point alarm survives journal '+fault+' without a repeat PLC sample', async()=>{
        const id='fault-journal-'+fault, outbox=journal(id), engine=engineWithDatabase(db,outbox);
        const time=Date.now()-500;
        engine.currentMode='integrated_plc';
        const limit=outbox.database.pragma('page_count',{simple:true});
        outbox.database.pragma(fault==='full'?'max_page_count='+limit:'query_only=ON');
        const trigger=pointFrame(id,true,time,'警'.repeat(3900));
        await assert.rejects(engine._recordAlarmEvents(trigger),{code:fault==='full'?'SQLITE_FULL':'SQLITE_READONLY'});
        assert.equal(engine.getStatus().eventStorageStatus.status,'error');
        assert.ok(engine.alarmRetryTimer,'local write failure must schedule its own retry');
        assert.equal(engine.getStatus().eventStorageStatus.heldBatches,1);
        for(let index=1;index<=20;index++) {
            await assert.rejects(engine._recordAlarmEvents(pointFrame(id,true,time+index)));
        }
        assert.equal(outbox.held(factory),1,'unchanged samples must not fill the reserve');
        await assert.rejects(engine._recordAlarmEvents(pointFrame(id,false,time+100)));
        assert.equal(outbox.held(factory),2);
        assert.equal((await readEdges(id)).length,0);
        outbox.database.pragma(fault==='full'?'max_page_count=100000':'query_only=OFF');
        if(fault==='readonly') {
            const until=Date.now()+6000;
            while (engine.eventStorageStatus.status!=='healthy' && Date.now()<until)
                await new Promise(resolve=>setTimeout(resolve,50));
        } else await retryNow(engine);
        await verifyPair(id,time,time+100);
        assert.equal(outbox.pending(factory),0);
        assert.equal(engine.getStatus().eventStorageStatus.status,'healthy');
        await engine.stop();
    });
    await check('reserve replay yields between batches and preserves every alternating edge',async()=>{
        const id='fault-burst',outbox=journal(id),engine=engineWithDatabase(db,outbox),time=Date.now()-500;
        engine.currentMode='integrated_plc';
        outbox.database.pragma('query_only=ON');
        for(let i=0;i<40;i++) await assert.rejects(engine._recordAlarmEvents(pointFrame(id,i%2===0,time+i)));
        assert.equal(outbox.held(factory),40);
        outbox.database.pragma('query_only=OFF');
        const draining=retryNow(engine);
        assert.equal(outbox.held(factory),24);
        await draining;
        const rows=await readEdges(id);
        assert.equal(rows.length,40);
        assert.equal(new Set(rows.map(r=>r.collector_event_id)).size,40);
        assert.equal(new Set(rows.map(r=>alarmEventDetails(r).alarm_occurrence_id)).size,20);
        assert.equal(outbox.held(factory),0);
        assert.equal(outbox.pending(factory),0);
        await engine.stop();
    });
    await check('both journals unavailable: a failed write cannot be silently relabelled healthy',async()=>{
        const id='both-blocked',outbox=journal(id),engine=engineWithDatabase(db,outbox);
        outbox.database.pragma('query_only=ON');
        outbox.reserve.pragma('query_only=ON');
        const time=Date.now()-500;
        await assert.rejects(engine._recordAlarmEvents(pointFrame(id,true,time)),/未持久化/);
        await assert.rejects(engine._recordAlarmEvents(pointFrame(id,false,time+100)),/未持久化/);
        assert.equal(engine.eventStorageStatus.status,'error');
        assert.equal(engine.eventStorageStatus.volatileBatches,2);
        assert.equal((await readEdges(id)).length,0);
        outbox.database.pragma('query_only=OFF');
        outbox.reserve.pragma('query_only=OFF');
        await retryNow(engine);
        await verifyPair(id,time,time+100);
        assert.equal(engine.eventStorageStatus.volatileBatches,0);
        assert.equal(engine.eventStorageStatus.status,'healthy');
        await engine.stop();
    });
    await check('recovery update and recovery insert roll back together on a failed second write',async()=>{
        const id='fault-partial', outbox=journal(id), engine=engineWithDatabase(db,outbox),time=Date.now()-500;
        await engine._recordAlarmEvents(pointFrame(id,true,time));
        await db.run("CREATE TRIGGER block_recovery BEFORE INSERT ON event_logs WHEN NEW.source_id='fault-partial' BEGIN SELECT RAISE(ABORT,'injected insert failure'); END");
        try {
            await assert.rejects(engine._recordAlarmEvents(pointFrame(id,false,time+100)),/injected insert failure/);
            assert.equal(outbox.pending(factory),1);
            assert.equal(alarmEventDetails((await readEdges(id))[0]).alarm_ended_at,null,'no half-committed recovery');
        } finally { await db.run('DROP TRIGGER block_recovery'); }
        await retryNow(engine);
        await verifyPair(id,time,time+100);
        await engine.stop();
    });
    await check('fault injection: PLC outage, mode round trip, journal reopen and delayed false preserve one real occurrence', async () => {
        const id='fault-roundtrip', factory='factory_default', start=Date.now()-3000;
        const {disconnectedFrame, observedFields}=require('../services/pointReadQuality');
        const plc='integrated_plc', sim='simulation';
        let outbox=journal(id), engine=engineWithDatabase(db,outbox);
        function frame(value,offset,quality='good') {
            const timestamp=start+offset;
            return {furnace_id:id,communicationOnline:true,timestamp,status:{bj1:value},
                quality:{status:{bj1:quality}},pointMeta:{'status.bj1':{
                    id:'123',name:'bj1',point_kind:'alarm',sample_interval_ms:100,timestamp
                }}};
        }
        const send=async (mode,sample)=>{
            engine.currentMode=mode;
            await engine._recordAlarmEvents([sample]);
            assert.equal(outbox.pending(factory),0);
        };
        const rows=()=>db.all('SELECT collector_event_id,value FROM event_logs WHERE source_id=? ORDER BY id',[id]);
        await send(plc,frame(true,0));
        await send(plc,disconnectedFrame(frame(false,100)));
        await send(plc,frame(false,200,'bad'));
        await send(plc,{...frame(false,300),[observedFields]:{}});
        await send(sim,frame(false,400));
        await send(sim,frame(true,500));
        await send(sim,frame(false,600));
        const first=await rows();
        assert.equal(first.length,3);
        assert.equal(alarmEventDetails(first[0]).alarm_active,true);
        assert.equal(alarmEventDetails(first[0]).alarm_ended_at,null);
        assert.ok(first.slice(1).every(r=>r.collector_event_id.startsWith('sim:')));
        await engine.stop();
        outbox.close();journals.splice(journals.indexOf(outbox),1);
        outbox=journal(id);engine=engineWithDatabase(db,outbox);
        await send(plc,frame(true,1000));
        await send(plc,frame(false,800));
        assert.equal((await rows()).length,3,'late false is not a recovery');
        await send(plc,frame(false,1500));
        await send(plc,frame(false,1600));
        const final=await rows();
        assert.equal(final.length,4);
        const events=final.map(alarmEventDetails);
        assert.equal(events[0].alarm_occurrence_id,events[3].alarm_occurrence_id);
        assert.notEqual(events[0].alarm_occurrence_id,events[1].alarm_occurrence_id);
        assert.equal(events[0].alarm_started_at,new Date(start).toISOString());
        assert.equal(events[0].alarm_ended_at,new Date(start+1500).toISOString());
        assert.equal(events[1].alarm_ended_at,new Date(start+600).toISOString());
    });
    await check('point trigger conditions distinguish zero, nonzero, booleans, legacy thresholds and invalid readings', async () => {
        for (const [value, expected] of [[0,false],[false,false],[1,true],[true,true],[2,true],[-3,true],['0',false],['2',true]]) {
            assert.equal(evaluateAlarm(value), expected);
        }
        for (const value of [null,undefined,'',' ',NaN,Infinity,'fault',{},[]]) assert.equal(evaluateAlarm(value), null);
        assert.equal(evaluateAlarm(2,'=1'),false); assert.equal(evaluateAlarm(0,'=0'),true);
        assert.equal(evaluateAlarm(41,'>40'),true); assert.equal(evaluateAlarm(40,'>=40'),true);
        assert.equal(evaluateAlarm(0,'not a condition'),null);
    });
    await check('simultaneous point alarms record independent text/start/end, ignore bad/stale values and retain history through rename/restart', async () => {
        const outbox = journal('point-lifecycle'), engine = engineWithDatabase(db, outbox);
        const start = Date.now() - 2000;
        function frame(values, timestamp, qualities = {}) {
            return [{ furnace_id:'point-device', furnace_name:'炉A', timestamp, status:{...values},
                quality:{status:Object.fromEntries(Object.keys(values).map(key=>[key,qualities[key] || 'good']))},
                pointMeta:Object.fromEntries(Object.keys(values).map(key=>[`status.${key}`, {
                    id:key === 'bj1' ? '101' : '102', name:key, label:key === 'bj1' ? '风机过热' : '水压过低',
                    point_kind:'alarm', alarm_condition:'!=0', timestamp, sample_interval_ms:500
                }])) }];
        }
        await engine._recordAlarmEvents(frame({bj1:0,bj2:0},start));
        assert.equal(outbox.pending('factory_default'),0);
        await engine._recordAlarmEvents(frame({bj1:2,bj2:-1},start+100));
        for(let index=0;index<100;index++) await engine._recordAlarmEvents(frame({bj1:2,bj2:-1},start+200));
        assert.equal((await db.get("SELECT COUNT(*) AS count FROM event_logs WHERE source_id='point-device'")).count,2);
        await engine._recordAlarmEvents(frame({bj1:0,bj2:null},start+300,{bj1:'bad'}));
        await engine._recordAlarmEvents(frame({bj1:0,bj2:0},start-60000));
        assert.equal((await db.get("SELECT COUNT(*) AS count FROM event_logs WHERE source_id='point-device'")).count,2);
        await engine.stop();
        const recovered = engineWithDatabase(db,outbox);
        const renamed = frame({bj1:0,bj2:2},start+500); renamed[0].pointMeta['status.bj1'].label='已改名称';
        await recovered._recordAlarmEvents(renamed);
        const events = await db.all("SELECT * FROM event_logs WHERE source_id='point-device' ORDER BY id");
        assert.equal(events.length,3);
        const trigger=alarmEventDetails(events[0]), recovery=alarmEventDetails(events[2]);
        assert.equal(recovery.alarm_text,'风机过热'); assert.equal(recovery.point_id,'101');
        assert.equal(recovery.alarm_started_at,new Date(start+100).toISOString());
        assert.equal(recovery.alarm_ended_at,new Date(start+500).toISOString());
        assert.equal(recovery.alarm_active,false); assert.deepEqual(trigger,recovery);
        assert.equal(alarmEventDetails(events[1]).alarm_ended_at,null);
        const browse = require('../services/dataCenterBrowse');
        const browsed = await browse.browseTable('factory_default','internal_events',{q:'风机过热'});
        assert.equal(browsed.records.find(row=>row.id===`event_${events[0].id}`).alarm_ended_at,recovery.alarm_ended_at);
        const app = require('express')();
        app.use((req,res,next)=>{req.factoryId='factory_default';next()});
        app.use('/api/platform',require('../routes/platform'));
        const server = await new Promise(resolve=>{const listener=app.listen(0,'127.0.0.1',()=>resolve(listener))});
        try {
            const publicRows=await (await fetch(`http://127.0.0.1:${server.address().port}/api/platform/events`)).json();
            assert.equal(publicRows.find(row=>row.id===events[0].id).alarm_ended_at,recovery.alarm_ended_at);
            assert.equal(publicRows.find(row=>row.id===events[0].id).alarm_text,'风机过热');
        } finally { await new Promise(resolve=>server.close(resolve)); }
        assert.equal(new Date(events[0].occurred_at.replace(' ','T')+'Z').getTime(),Math.floor((start+100)/1000)*1000,'SQLite event time is UTC, not shifted eight hours');
        await recovered._recordAlarmEvents(frame({bj1:2,bj2:2},start+400));
        assert.equal((await db.get("SELECT COUNT(*) AS count FROM event_logs WHERE source_id='point-device'")).count,3,'older samples cannot reopen a recovered occurrence');
        await recovered._recordAlarmEvents(frame({bj1:2,bj2:0},start+600));
        const next=await db.all("SELECT * FROM event_logs WHERE source_id='point-device' ORDER BY id");
        assert.equal(next.length,5); assert.notEqual(alarmEventDetails(next[3]).alarm_occurrence_id,trigger.alarm_occurrence_id);
        const foreign=engineWithDatabase(db,outbox,'other_factory');
        await foreign._recordAlarmEvents(frame({bj1:2},start+700));
        assert.equal((await db.get("SELECT COUNT(*) AS count FROM event_logs WHERE source_id='point-device' AND factory_id='other_factory'")).count,1);
        const recordFields=frame({bj1:1},start+800); recordFields[0].pointMeta['status.bj1'].alarm_record_role='txt_record';
        assert.equal(pointAlarmReadings(recordFields[0]).length,0,'PLC record fields are not triggers');
        await foreign.stop(); await recovered.stop();
    });
    await check('point recovery delivery remains complete and idempotent across an acknowledgement failure', async () => {
        const outbox=journal('point-recovery-ack'), engine=engineWithDatabase(db,outbox), timestamp=Date.now()-500;
        const record={deviceId:'point-ack',deviceName:'炉C',pointId:'7',pointName:'bj7',alarmText:'传动故障',condition:'!=0',alarm:true,quality:'good',occurredAt:timestamp};
        outbox.record('factory_default',[record]); await engine._drainAlarmEvents();
        outbox.record('factory_default',[{...record,alarm:false,occurredAt:timestamp+100}]);
        const acknowledge=outbox.acknowledge.bind(outbox);
        outbox.acknowledge=()=>{throw new Error('point ack lost')};
        await assert.rejects(engine._drainAlarmEvents(),/point ack lost/); await engine.stop();
        outbox.acknowledge=acknowledge;
        const restarted=engineWithDatabase(db,outbox); await restarted._drainAlarmEvents();
        const rows=await db.all("SELECT * FROM event_logs WHERE source_id='point-ack' ORDER BY id");
        assert.equal(rows.length,2); assert.equal(outbox.pending('factory_default'),0);
        assert.equal(alarmEventDetails(rows[0]).alarm_ended_at,new Date(timestamp+100).toISOString());
        assert.deepEqual(alarmEventDetails(rows[0]),alarmEventDetails(rows[1])); await restarted.stop();
    });
    await check('point alarm snapshots preserve active occurrence and pending delivery without overwriting newer live state', async () => {
        const source=journal('point-portable-source'), filename=path.join(directory,'point-portable.db');
        const start=Date.now()-1000;
        const record={deviceId:'portable-point-device',deviceName:'炉B',pointId:'9',pointName:'alarm9',alarmText:'电机故障',condition:'!=0',alarm:true,quality:'good',occurredAt:start};
        source.record('factory_default',[record]);
        await snapshotAlarmOutbox(path.join(directory,'point-portable-source.db'),filename);
        const target=journal('point-portable-target'), restoring=target.beginImportSnapshot(filename); restoring.commit();
        target.record('factory_default',[{...record,alarm:false,occurredAt:start+100}]);
        assert.equal(target.batch('factory_default')[1].startedAt,start);
        assert.equal(target.batch('factory_default')[1].endedAt,start+100);
        const repeated=target.beginImportSnapshot(filename); repeated.commit();
        assert.equal(target.observedPoint.get('factory_default',record.deviceId,record.pointId).alarm,0);
        const rollbackTarget=journal('point-portable-rollback'), rolling=rollbackTarget.beginImportSnapshot(filename); rolling.rollback();
        assert.equal(rollbackTarget.observedPoint.get('factory_default',record.deviceId,record.pointId),undefined);
    });
    await check('10,000 unchanged PLC frames retain one durable transition and one delivery worker', async () => {
        const outbox = journal('unchanged');
        const entered = deferred(), release = deferred();
        let writes = 0;
        const engine = engineWithDatabase({ ...db, async get(sql, values) {
            entered.resolve(); await release.promise; return db.get(sql, values);
        }, async run(sql, values) { writes += 1; return db.run(sql, values); } }, outbox);
        const first = engine._recordAlarmEvents(alarm('unchanged-device', true));
        await entered.promise;
        const worker = engine.alarmWritePending;
        try {
            for (let count = 0; count < 10000; count++) await engine._recordAlarmEvents(alarm('unchanged-device', true));
            assert.equal(outbox.pending('factory_default'), 1);
            assert.equal(engine.alarmWritePending, worker);
        } finally { release.resolve(); }
        await first;
        assert.equal(writes, 1);
        assert.equal(outbox.pending('factory_default'), 0);
        await engine.stop();
    });
    await check('database outage preserves ordered trigger/recovery transitions and exposes failed storage', async () => {
        const outbox = journal('outage');
        let failing = true;
        const engine = engineWithDatabase({ ...db, get: async (sql, values) => {
            if (failing) throw new Error('injected database outage');
            return db.get(sql, values);
        } }, outbox);
        const first = engine._recordAlarmEvents(alarm('outage-device', true)).catch(error => error);
        await engine._recordAlarmEvents(alarm('outage-device', false));
        await engine._recordAlarmEvents(alarm('outage-device', true));
        await first;
        assert.equal(outbox.pending('factory_default'), 3);
        assert.equal(engine.getStatus().eventStorageStatus.status, 'error');
        await engine._recordAlarmEvents(alarm('outage-device', false, 'bad'));
        assert.equal(outbox.pending('factory_default'), 3);
        failing = false;
        await retryNow(engine);
        assert.deepEqual((await db.all('SELECT value FROM event_logs WHERE source_id = ? ORDER BY id', ['outage-device'])).map(row => row.value), ['true', 'false', 'true']);
        assert.equal(engine.getStatus().eventStorageStatus.status, 'healthy');
        assert.equal(outbox.pending('factory_default'), 0);
        await engine.stop();
    });
    await check('a business commit followed by lost acknowledgement is replayed without duplicate events', async () => {
        const outbox = journal('ack-failure');
        const acknowledge = outbox.acknowledge.bind(outbox);
        outbox.acknowledge = () => { throw new Error('injected failure after business commit'); };
        const engine = engineWithDatabase(db, outbox);
        await assert.rejects(engine._recordAlarmEvents(alarm('ack-device', true)), /business commit/);
        await engine.stop();
        assert.equal(outbox.pending('factory_default'), 1);
        assert.equal((await db.get('SELECT COUNT(*) AS count FROM event_logs WHERE source_id = ?', ['ack-device'])).count, 1);
        outbox.acknowledge = acknowledge;
        const recovered = engineWithDatabase(db, outbox);
        await recovered._drainAlarmEvents();
        assert.equal((await db.get('SELECT COUNT(*) AS count FROM event_logs WHERE source_id = ?', ['ack-device'])).count, 1);
        assert.equal(outbox.pending('factory_default'), 0);
        await recovered._recordAlarmEvents(alarm('ack-device', true));
        assert.equal(outbox.pending('factory_default'), 0, 'persisted observed state survives a collector restart');
        await recovered.stop();
    });
    await check('abrupt process exit preserves unacknowledged events and observed alarm state', async () => {
        const filename = path.join(directory, 'crash.db');
        const child = spawnSync(process.execPath, ['-e', `
            const { AlarmOutbox } = require(process.argv[1]);
            const outbox = new AlarmOutbox(process.argv[2]);
            outbox.record('factory_default', [
                { deviceId: 'crash-device', deviceName: 'Crash', alarm: true, quality: 'good', occurredAt: Date.now() },
                { deviceId: 'crash-device', deviceName: 'Crash', alarm: false, quality: 'good', occurredAt: Date.now() }
            ]);
            process.exit(91);
        `, require.resolve('../services/alarmOutbox'), filename], { windowsHide: true, encoding: 'utf8', timeout: 10000 });
        assert.equal(child.status, 91, child.stderr);
        const outbox = new AlarmOutbox(filename);
        journals.push(outbox);
        assert.equal(outbox.pending('factory_default'), 2);
        const engine = engineWithDatabase(db, outbox);
        await engine._drainAlarmEvents();
        assert.deepEqual((await db.all('SELECT value FROM event_logs WHERE source_id = ? ORDER BY id', ['crash-device'])).map(row => row.value), ['true', 'false']);
        await engine.stop();
    });
    await check('local journal write failure is explicit and cannot acknowledge an unpersisted transition', async () => {
        const outbox = journal('disk-failure');
        const engine = engineWithDatabase(db, outbox);
        outbox.database.pragma('query_only = ON');
        await assert.rejects(engine._recordAlarmEvents(alarm('disk-device', true)), /readonly/);
        assert.equal(outbox.pending('factory_default'), 0);
        assert.match(engine.getStatus().eventStorageStatus.lastError, /^journal:/);
        assert.equal(engine.alarmState.has('disk-device'), false);
        outbox.database.pragma('query_only = OFF');
        await engine._recordAlarmEvents(alarm('disk-device', true));
        assert.equal((await db.get('SELECT COUNT(*) AS count FROM event_logs WHERE source_id = ?', ['disk-device'])).count, 1);
        await engine.stop();
    });
    await check('stop rejects stale delivery after a pending database read and restart drains the retained event', async () => {
        const outbox = journal('stop');
        const entered = deferred(), release = deferred();
        let writes = 0;
        const engine = engineWithDatabase({ ...db, get: async () => { entered.resolve(); await release.promise; return null; },
            run: async () => { writes += 1; } }, outbox);
        const first = engine._recordAlarmEvents(alarm('stop-device', true));
        await entered.promise;
        const stopping = engine.stop();
        release.resolve();
        await first;
        await stopping;
        assert.equal(writes, 0);
        assert.equal(outbox.pending('factory_default'), 1);
        const recovered = engineWithDatabase(db, outbox);
        await recovered._drainAlarmEvents();
        assert.equal((await db.get('SELECT COUNT(*) AS count FROM event_logs WHERE source_id = ?', ['stop-device'])).count, 1);
        await recovered.stop();
    });
    await check('large durable backlogs load at most 32 records per delivery batch and keep event loop active', async () => {
        const outbox = journal('batch');
        outbox.record('factory_default', Array.from({ length: 2000 }, (_, index) => ({ deviceId: 'batch-device', deviceName: 'Batch',
            alarm: index % 2 === 0, quality: 'good', occurredAt: Date.now() })));
        assert.equal(outbox.pending('factory_default'), 2000);
        let largestBatch = 0, ticks = 0;
        const batch = outbox.batch.bind(outbox);
        outbox.batch = (...args) => { const rows = batch(...args); largestBatch = Math.max(largestBatch, rows.length); return rows; };
        const timer = setInterval(() => { ticks += 1; }, 1);
        const engine = engineWithDatabase(db, outbox);
        try { await engine._drainAlarmEvents(); } finally { clearInterval(timer); }
        assert.equal(largestBatch, 32);
        assert.ok(ticks > 0);
        assert.equal((await db.get('SELECT COUNT(*) AS count FROM event_logs WHERE source_id = ?', ['batch-device'])).count, 2000);
        await engine.stop();
    });
    await check('ordinary existing events remain valid with nullable collector identifiers', async () => {
        await db.run('INSERT INTO event_logs (title) VALUES (?)', ['ordinary event 1']);
        await db.run('INSERT INTO event_logs (title) VALUES (?)', ['ordinary event 2']);
        assert.equal((await db.get('SELECT COUNT(*) AS count FROM event_logs WHERE collector_event_id IS NULL')).count, 2);
    });
    await check('backlog status uses a cached counter rather than rescanning the durable queue for each frame', async () => {
        const outbox = journal('counter');
        let scans = 0;
        const countPending = outbox.countPending;
        outbox.countPending = { get(...args) { scans += 1; return countPending.get(...args); } };
        outbox.record('factory_default', [{ deviceId: 'counter-device', deviceName: 'Counter', alarm: true, quality: 'good', occurredAt: Date.now() }]);
        for (let count = 0; count < 10000; count++) assert.equal(outbox.pending('factory_default'), 1);
        assert.equal(scans, 1);
        const event = outbox.batch('factory_default')[0];
        outbox.acknowledge(event);
        outbox.acknowledge(event);
        assert.equal(outbox.pending('factory_default'), 0);
        assert.equal(scans, 1);
    });
    await check('portable outbox snapshot merges pending events without reverting live observed state', async () => {
        const source = journal('portable-source');
        source.record('factory_default', [{ deviceId: 'portable-device', deviceName: 'Portable', alarm: true, quality: 'good', occurredAt: Date.now() }]);
        const snapshot = path.join(directory, 'portable-snapshot.db');
        await snapshotAlarmOutbox(path.join(directory, 'portable-source.db'), snapshot);
        const target = journal('portable-target');
        target.record('factory_default', [
            { deviceId: 'portable-device', deviceName: 'Portable', alarm: true, quality: 'good', occurredAt: Date.now() },
            { deviceId: 'portable-device', deviceName: 'Portable', alarm: false, quality: 'good', occurredAt: Date.now() }
        ]);
        const restore = target.beginImportSnapshot(snapshot);
        restore.commit();
        assert.equal(target.observed.get('factory_default', 'portable-device').alarm, 0);
        assert.equal(target.pending('factory_default'), 3);
        const engine = engineWithDatabase(db, target);
        await engine._drainAlarmEvents();
        assert.equal(target.pending('factory_default'), 0);
        const repeat = target.beginImportSnapshot(snapshot);
        repeat.commit();
        await engine._drainAlarmEvents();
        assert.equal((await db.get('SELECT COUNT(*) AS count FROM event_logs WHERE source_id = ?', ['portable-device'])).count, 3);
        await engine.stop();
    });
    await check('failed business restore rolls back imported pending events and observed state together', async () => {
        const source = journal('rollback-source');
        source.record('factory_default', [{ deviceId: 'rollback-device', deviceName: 'Rollback', alarm: true, quality: 'good', occurredAt: Date.now() }]);
        const snapshot = path.join(directory, 'rollback-snapshot.db');
        await snapshotAlarmOutbox(path.join(directory, 'rollback-source.db'), snapshot);
        const target = journal('rollback-target');
        const importing = target.beginImportSnapshot(snapshot);
        importing.rollback();
        assert.equal(target.pending('factory_default'), 0);
        assert.equal(target.observed.get('factory_default', 'rollback-device'), undefined);
    });
    await check('actual site ZIP includes a valid outbox snapshot and restore retains current pending transitions', async () => {
        const outbox = getAlarmOutbox();
        outbox.record('factory_default', [{ deviceId: 'site-device', deviceName: 'Site', alarm: true, quality: 'good', occurredAt: Date.now() }]);
        const siteBackup = require('../services/siteBackup');
        const uploads = path.join(directory, 'uploads');
        fs.mkdirSync(uploads, { recursive: true });
        const backup = await siteBackup.createSiteBackup(uploads);
        const archiveFilename = siteBackup.resolveSiteBackupPath(backup.filename);
        const archive = await require('unzipper').Open.file(archiveFilename);
        assert.ok(archive.files.some(file => file.path === 'runtime/alarm-outbox.db'));
        outbox.record('factory_default', [{ deviceId: 'site-device', deviceName: 'Site', alarm: false, quality: 'good', occurredAt: Date.now() }]);
        const restored = await siteBackup.restoreSiteBackup(archiveFilename, uploads);
        assert.equal(restored.success, true);
        assert.equal(outbox.pending('factory_default'), 2);
        assert.equal(outbox.observed.get('factory_default', 'site-device').alarm, 0);
        const engine = engineWithDatabase(db, outbox);
        await engine._drainAlarmEvents();
        assert.deepEqual((await db.all('SELECT value FROM event_logs WHERE source_id = ? ORDER BY id', ['site-device'])).map(row => row.value), ['true', 'false']);
        await engine.stop();

        const target = require.resolve('../services/siteBackup');
        const isolated = new Module(target, module);
        isolated.filename = target;
        isolated.paths = Module._nodeModulePaths(path.dirname(target));
        const originalRequire = isolated.require.bind(isolated);
        isolated.require = request => request === '../db/database'
            ? { ...database, restoreDatabaseBackup: async () => { const error = new Error('injected business restore failure'); error.databaseRollbackCompleted = true; throw error; } }
            : originalRequire(request);
        isolated._compile(fs.readFileSync(target, 'utf8'), target);
        await assert.rejects(isolated.exports.restoreSiteBackup(archiveFilename, uploads), /injected business restore failure/);
        assert.equal(outbox.pending('factory_default'), 0);
        assert.equal(outbox.observed.get('factory_default', 'site-device').alarm, 0);
    });
}

(async () => {
    try { await main(); }
    finally {
        await Promise.allSettled(engines.map(engine => engine.stop()));
        for (const outbox of journals) outbox.close();
        closeAlarmOutbox();
        await database.closeDb();
    }
    const result = { success: results.every(result => result.passed), passed: results.filter(result => result.passed).length, total: results.length, directory, results };
    fs.writeFileSync(path.join(directory, 'result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ ...result, results: undefined }));
    if (!result.success) process.exitCode = 1;
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
