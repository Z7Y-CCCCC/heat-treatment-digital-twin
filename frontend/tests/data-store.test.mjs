import test from 'node:test'
import assert from 'node:assert/strict'
import { computed } from 'vue'
import { createDashboardDataStore, getActiveDashboardChannelCount, reconnectActiveDashboardChannels } from '../src/runtime/DataStore.js'
import { deferred, installBrowser, installSockets, json, settle } from './helpers.mjs'

function fixture(t, options) {
    const { replace } = installBrowser(t)
    const sockets = installSockets(replace)
    t.mock.method(globalThis, 'fetch', async url => json(String(url).includes('/events') ? [] : {}))
    const store = createDashboardDataStore(options)
    t.after(() => store.dispose())
    return { store, sockets }
}

test('an error without close retires the channel and schedules exactly one replacement', t => {
    t.mock.timers.enable({apis:['Date','setInterval','setTimeout'],now:1700000000000})
    const { store, sockets } = fixture(t)
    store.connect()
    const old = sockets[0]
    old.open()
    const lateClose = old.onclose
    old.onerror()
    t.mock.timers.tick(5000)
    assert.equal(sockets.length, 2)
    sockets[1].open()
    lateClose()
    t.mock.timers.tick(15000)
    assert.equal(sockets.length, 2)
    assert.equal(store.wsConnected.value, true)
    assert.equal(old.onmessage, null)
})

test('replacing a closing socket releases callbacks, disposal clears retained device frames', t => {
    const { store, sockets } = fixture(t)
    store.syncDevices([{id:'A'}])
    store.connect(); sockets[0].open()
    sockets[0].emit('device_data', { furnace_id:'A', analog:{actual_temp:777} })
    assert.equal(store.latestDeviceDataMap.size, 1)
    sockets[0].readyState = 2
    store.connect()
    for (const event of ['onopen','onclose','onmessage','onerror']) assert.equal(sockets[0][event], null)
    store.dispose(); store.dispose()
    assert.equal(store.latestDeviceDataMap.size, 0)
    assert.deepEqual(Object.keys(store.deviceDataMap), [])
})

test('field to simulator to field retires old sessions even before the first returning scan', async t => {
    const {store,sockets}=fixture(t)
    store.syncDevices([{id:'A'},{id:'B'}]);store.connect();sockets[0].open()
    const mode=sourceMode=>store.changeSource(sourceMode,'F')
    const scan=(sourceMode,sessionId,sequence,furnace_id='A')=>sockets[0].emit('device_data',{
        factoryId:'F',sourceMode,sessionId,sequence,furnace_id,communicationOnline:true,analog:{actual_temp:sessionId}
    })
    const plc='integrated_plc', sim='simulation'
    mode(plc);scan(plc,100,1)
    sockets[0].emit('plc_status',{sourceMode:plc,sessionId:100,message:'现场在线',timestamp:1000,devices:[]})
    mode(sim);scan(sim,101,1);scan(plc,100,2)
    assert.equal(store.deviceStatusMap.A.temp,101)
    mode(plc);scan(plc,100,3);scan(sim,101,2)
    assert.equal(store.deviceDataMap.A,undefined)
    sockets[0].emit('plc_status',{sourceMode:plc,sessionId:100,message:'旧心跳',timestamp:2000,devices:[]})
    assert.equal(store.plcStatusText.value,'等待采集状态...')
    t.mock.method(globalThis,'fetch',async()=>json({engine:{mode:sim},readiness:{displayReady:true}}))
    await store.refreshHealth(true)
    assert.equal(store.plcStatusText.value,'等待采集状态...')
    scan(plc,102,1);scan(plc,103,1,'B');scan(plc,102,2)
    assert.equal(store.deviceDataMap.A.sequence,1)
    scan(plc,103,2)
    assert.equal(store.deviceStatusMap.A.temp,103)
})

test('one silent device expires during continuous sibling traffic and only a new scan restores it',t=>{
    t.mock.timers.enable({apis:['Date','setInterval','setTimeout'],now:1700000000000})
    const {store,sockets}=fixture(t,{staleMs:6000})
    store.syncDevices([{id:'A'},{id:'B'}]);store.connect();sockets[0].open()
    const scan=(id,sequence,patch={})=>sockets[0].emit('device_data',{furnace_id:id,sessionId:1,sequence,
        sourceMode:'integrated_plc',communicationOnline:true,analog:{actual_temp:25},...patch})
    scan('A',1)
    for(let i=1;i<=16;i++){t.mock.timers.tick(1000);scan('B',i)}
    assert.equal(store.deviceStatusMap.A.online,false)
    assert.equal(store.deviceStatusMap.A.temp,'--')
    assert.equal(store.deviceStatusMap.B.online,true)
    scan('A',1)
    assert.equal(store.deviceStatusMap.A.online,false)
    scan('A',2)
    scan('A',2,{communicationOnline:false,connectionStatusTimestamp:Date.now()})
    scan('A',2)
    assert.equal(store.deviceStatusMap.A.online,false)
    scan('A',3)
    assert.equal(store.deviceStatusMap.A.temp,25)
})

test('silence never promotes explicit offline; a new scan is required for recovery', t => {
    t.mock.timers.enable({ apis:['Date','setInterval','setTimeout'], now:1700000000000 })
    const {store,sockets}=fixture(t)
    store.syncDevices([{id:'A'}]);store.connect();sockets[0].open()
    const frame={furnace_id:'A',sourceMode:'integrated_plc',communicationOnline:true,timestamp:Date.now(),analog:{actual_temp:22}}
    sockets[0].emit('device_data',frame)
    sockets[0].emit('plc_status',{devices:[{deviceId:'A',online:false,status:'offline',quality:'bad'}]})
    t.mock.timers.tick(8000)
    assert.equal(store.deviceStatusMap.A.online,false)
    assert.equal(store.deviceStatusMap.A.quality,'bad')
    sockets[0].emit('plc_status',{devices:[{deviceId:'A',online:true,status:'connected',quality:'good'}]})
    assert.equal(store.deviceStatusMap.A.online,false)
    sockets[0].emit('device_data',frame)
    assert.equal(store.deviceStatusMap.A.online,false)
    sockets[0].emit('device_data',{...frame,timestamp:Date.now()})
    assert.equal(store.deviceStatusMap.A.online,true)
    t.mock.timers.tick(8000)
    assert.equal(store.deviceStatusMap.A.quality,'stale')
    sockets[0].emit('plc_status',{devices:[{deviceId:'A',online:true,status:'connected',quality:'good'}]})
    assert.equal(store.deviceStatusMap.A.quality,'stale')
    assert.equal(store.deviceStatusMap.A.temp,'--')
})

test('late scans, retired sessions and foreign motion or status cannot replace current observations', t => {
    const {store,sockets}=fixture(t)
    store.syncDevices([{id:'A'}]);store.connect();store.changeSource('integrated_plc','F')
    const emit=(patch)=>sockets[0].emit('realtime_frame',{devices:[{
        furnace_id:'A',factoryId:'F',sourceMode:'integrated_plc',timestamp:40000,analog:{actual_temp:999},...patch
    }]})
    emit({analog:{actual_temp:222}})
    emit({timestamp:10000})
    assert.equal(store.deviceStatusMap.A.temp,222)
    emit({sessionId:100,sequence:2,analog:{actual_temp:333}})
    emit({sessionId:100,sequence:1})
    emit({sessionId:100,sequence:2})
    assert.equal(store.deviceStatusMap.A.temp,333)
    emit({sessionId:101,sequence:1,analog:{actual_temp:444}})
    emit({sessionId:100,sequence:99})
    assert.equal(store.deviceStatusMap.A.temp,444)
    for(const patch of [{factoryId:'other'},{sourceMode:'simulation'}]){
        emit({...patch,motionInputOnly:true,motionInputs:{lift:{value:123}}})
        sockets[0].emit('plc_status',{...patch,devices:[{deviceId:'A',online:false,quality:'bad'}]})
        assert.equal(store.deviceDataMap.A.motionInputs,undefined)
        assert.equal(store.deviceStatusMap.A.online,true)
    }
    emit({motionInputOnly:true,motionInputs:{lift:{value:0}}})
    assert.equal(store.deviceDataMap.A.motionInputs.lift.value,0)
})

test('PLC communication is independent of an invalid temperature and the healthy running point survives', t => {
    const { store, sockets } = fixture(t)
    store.syncDevices([{id:'A'}])
    store.connect()
    sockets[0].emit('realtime_frame', {devices:[{furnace_id:'A',communicationOnline:true,analog:{actual_temp:820},
        status:{running:true},quality:{analog:{actual_temp:'bad'},status:{running:'good'}}}]})
    assert.equal(store.deviceStatusMap.A.online,true)
    assert.equal(store.deviceStatusMap.A.temp,'--')
    assert.equal(store.metrics.online_devices,1)
    sockets[0].emit('plc_status',{devices:[{deviceId:'A',status:'degraded',online:true,quality:'bad'}]})
    assert.equal(store.deviceStatusMap.A.online,true)
    assert.equal(store.deviceDataMap.A.quality.status.running,'good')
    sockets[0].emit('plc_status',{devices:[{deviceId:'A',status:'offline',online:false,quality:'bad'}]})
    assert.equal(store.deviceStatusMap.A.online,false)
})

test('realtime batches aggregate once while retaining every same-device transition in source order', t => {
    const { store, sockets } = fixture(t)
    let scans = 0
    const values = Object.values
    t.mock.method(Object, 'values', object => {
        if (object === store.deviceStatusMap) scans++
        return values(object)
    })
    const devices = Array.from({ length: 100 }, (_, index) => ({ id: `D${index}`, name: `设备 ${index}` }))
    store.syncDevices(devices)
    assert.equal(scans, 1, 'configuration bootstrap must not scan the entire station per registered device')
    const received = []
    store.setDeviceDataHandler(data => received.push([data.furnace_id, data.analog?.actual_temp]))
    store.connect(); received.length = 0; scans = 0
    const telemetry = devices.map((device, index) => ({ furnace_id: device.id, timestamp: 100000,
        analog: { actual_temp: index }, status: { running: index % 2 === 0, alarm: index % 10 === 0 },
        quality: { analog: { actual_temp: 'good' } } }))
    const batch = [telemetry[0], { ...telemetry[0], analog: { actual_temp: 1 } }, ...telemetry.slice(1)]
    sockets[0].emit('realtime_frame', { devices: batch })
    assert.equal(scans, 1, '101 telemetry records still require one aggregate, not 102 full-station scans')
    assert.deepEqual(received, batch.map(data => [data.furnace_id, data.analog.actual_temp]))
    assert.equal(store.deviceDataMap.D0.analog.actual_temp, 1)
    assert.equal(store.metrics.total_devices, 100)
    assert.equal(store.metrics.online_devices, 100)
    assert.equal(store.metrics.running_devices, 50)
    assert.equal(store.metrics.alarm_devices, 10)
    scans = 0
    sockets[0].emit('device_data', { ...telemetry[0], status: { running: false, alarm: false } })
    assert.equal(scans, 1, 'standalone telemetry must still update metrics immediately')
    assert.equal(store.metrics.running_devices, 49); assert.equal(store.metrics.alarm_devices, 9)
})

test('motion-only updates notify every transition without replacing or rescanning unrelated telemetry', t => {
    t.mock.timers.enable({ apis: ['Date'], now: 100000 })
    const { store, sockets } = fixture(t)
    store.syncDevices([{ id: 'A', name: '设备 A' }]); store.selectDevice('A')
    const received = [], motions = []
    store.setDeviceDataHandler(data => { received.push(data); Object.freeze(data) })
    store.setMotionInputHandler(data => motions.push(data)); store.connect()
    sockets[0].emit('realtime_frame', { devices: [{ furnace_id: 'A', timestamp: 99000,
        analog: { actual_temp: 700 }, status: { running: true }, quality: { analog: { actual_temp: 'good' } } }] })
    const snapshot = store.deviceDataMap.A, status = store.deviceStatusMap.A, original = received.at(-1)
    let reads = 0, scans = 0
    const point = computed(() => { reads++; return `${store.deviceDataMap.A.analog.actual_temp}:${store.deviceDataMap.A.timestamp}` })
    assert.equal(point.value, '700:99000')
    const values = Object.values
    t.mock.method(Object, 'values', object => { if (object === store.deviceStatusMap) scans++; return values(object) })
    const updates = [0, 1, 0].map(value => ({ furnace_id: 'A', timestamp: 100000, motionInputOnly: true,
        motionInputs: { lift: { value, quality: 'good', timestamp: 98500 } } }))
    sockets[0].emit('realtime_frame', { devices: updates.slice(0, 2) })
    sockets[0].emit('device_data', updates[2])
    assert.equal(store.deviceDataMap.A, snapshot)
    assert.equal(store.deviceStatusMap.A, status)
    assert.equal(point.value, '700:99000'); assert.equal(reads, 1)
    assert.equal(scans, 0, 'a motion-only publication is not new telemetry or a metrics refresh trigger')
    assert.deepEqual(motions.map(data => data.motionInputs.lift.value), [0, 1, 0])
    assert.equal(motions.at(-1).motionInputs.lift.timestamp, 98500)
    assert.equal(store.latestDeviceDataMap.get('A').timestamp, 99000)
    assert.equal(store.selectedDeviceData.motionInputs.lift.value, 0)
    assert.equal(store.selectedDeviceData.timestamp, 99000)
    assert.equal(status.lastSeen, 100000)
    assert.equal(original.motionInputs, undefined, 'received telemetry may be frozen; motion must not mutate it')
})

test('motion-only data table frames neither invent PLC health nor erase live telemetry', t => {
    const { store, sockets } = fixture(t)
    store.syncDevices([{ id: 'A', name: '设备A' }]); store.selectDevice('A')
    const regular = [], inputs = []
    store.setDeviceDataHandler(data => regular.push(data)); store.setMotionInputHandler(data => inputs.push(data)); store.connect()
    regular.length = 0
    const motion = { furnace_id: 'A', timestamp: 2000, motionInputOnly: true, motionInputs: { lift: { value: 8, quality: 'good', timestamp: 2000 } } }
    sockets[0].emit('realtime_frame', { devices: [motion] })
    assert.equal(store.deviceStatusMap.A.online, false); assert.equal(store.deviceDataMap.A, undefined)
    assert.equal(regular.length, 0); assert.equal(inputs.length, 1)
    const telemetry = { furnace_id: 'A', timestamp: 1000, analog: { actual_temp: 700 }, quality: { analog: { actual_temp: 'good' } }, status: { running: true } }
    sockets[0].emit('realtime_frame', { devices: [telemetry] })
    const lastSeen = store.deviceStatusMap.A.lastSeen
    sockets[0].emit('realtime_frame', { devices: [motion] })
    assert.equal(store.selectedDeviceData.analog.actual_temp, 700)
    assert.equal(store.selectedDeviceData.timestamp, 1000)
    assert.equal(store.deviceStatusMap.A.lastSeen, lastSeen)
    assert.equal(regular.length, 1); assert.equal(inputs.length, 2)
    const replay = []; store.setMotionInputHandler(data => replay.push(data))
    assert.equal(replay[0].motionInputOnly, true); assert.ok(replay[0].timestamp >= 2000)
    store.syncDevices([]); store.setMotionInputHandler(data => replay.push(data)); assert.equal(replay.length, 1)
})

test('independent motion publications cannot prevent a stopped PLC from becoming stale', t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 })
    const { store, sockets } = fixture(t, { staleMs: 2000 })
    store.connect(); sockets[0].open()
    sockets[0].emit('realtime_frame', { devices: [{ furnace_id: 'A', timestamp: Date.now(), analog: { actual_temp: 700 }, quality: { analog: { actual_temp: 'good' } } }] })
    for (let i = 0; i < 6; i++) {
        t.mock.timers.tick(1000)
        sockets[0].emit('realtime_frame', { devices: [{ furnace_id: 'A', timestamp: Date.now(), motionInputOnly: true, motionInputs: {} }] })
    }
    assert.equal(store.deviceStatusMap.A.quality, 'bad')
    assert.equal(store.deviceStatusMap.A.online, false)
    assert.equal(store.selectedDeviceData.timestamp, undefined)
    assert.equal(store.deviceDataMap.A.analog.actual_temp, 700)
})

test('replaying a cached motion source keeps its read stamp and includes elapsed cache age', t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 })
    const { store, sockets } = fixture(t)
    store.connect(); sockets[0].open()
    sockets[0].emit('realtime_frame', { devices: [{ furnace_id: 'A', timestamp: 100000, motionInputOnly: true,
        motionInputs: { lift: { dataItemId: 'source', value: 1, quality: 'good', timestamp: 99000, staleMs: 5000 } } }] })
    t.mock.timers.tick(6000)
    const replay = []; store.setMotionInputHandler(data => replay.push(data))
    assert.equal(replay[0].timestamp, 106000)
    assert.equal(replay[0].motionInputs.lift.timestamp, 99000)
    assert.equal(replay[0].motionInputOnly, true)
})

test('connect is idempotent and dispose detaches every socket callback', t => {
    const { store, sockets } = fixture(t)
    store.connect()
    store.connect()
    assert.equal(sockets.length, 1)
    sockets[0].open()
    assert.equal(store.wsConnected.value, true)
    store.dispose()
    assert.equal(store.wsConnected.value, false)
    for (const event of ['onopen', 'onmessage', 'onclose', 'onerror']) assert.equal(sockets[0][event], null)
    store.connect()
    assert.equal(sockets.length, 1)
})

test('explicit reconnect replaces the live socket and waits for its new server handshake', async t => {
    const { store, sockets } = fixture(t)
    store.connect(); sockets[0].open()
    sockets[0].emit('device_data', { furnace_id: 'A', analog: { actual_temp: 712 } })
    const snapshot = store.deviceDataMap.A
    const staleOpen = sockets[0].onopen, staleMessage = sockets[0].onmessage
    let completed = false
    const operation = store.reconnect().then(result => { completed = true; return result })
    assert.equal(sockets.length, 2); assert.equal(sockets[0].readyState, 3)
    for (const event of ['onopen', 'onmessage', 'onclose', 'onerror']) assert.equal(sockets[0][event], null)
    staleOpen(); staleMessage({ data: JSON.stringify({ type: 'welcome', payload: { timestamp: Date.now() } }) })
    sockets[1].open(); await settle(); assert.equal(completed, false, 'TCP/upgrade success alone is not a new handshake')
    sockets[1].emit('welcome', {}); await settle(); assert.equal(completed, false)
    sockets[1].emit('welcome', { timestamp: Date.now() })
    assert.equal((await operation).success, true)
    assert.equal(store.deviceDataMap.A, snapshot, 'reconnect must not clear telemetry or configuration')
    assert.equal(store.deviceDataMap.A.analog.actual_temp, 712)
})

test('explicit reconnect coalesces repeated clicks and rejects an open channel without a handshake', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    const { store, sockets } = fixture(t)
    store.connect(); sockets[0].open()
    const operation = store.reconnect({ timeoutMs: 2000 })
    const rejected = assert.rejects(operation, error => error.code === 'CHANNEL_HANDSHAKE_TIMEOUT')
    assert.equal(store.reconnect(), operation)
    sockets[1].open(); t.mock.timers.tick(2000); await rejected
    assert.equal(store.wsConnected.value, false); assert.equal(sockets[1].readyState, 3)
    assert.equal(sockets[1].onmessage, null)
    t.mock.timers.tick(5000); assert.equal(sockets.length, 3, 'normal recovery continues after failed manual attempt')
})

test('explicit reconnect rejects socket errors, close, constructor failure and dispose without stale success', async t => {
    const { store, sockets } = fixture(t)
    const first = store.reconnect(), failed = assert.rejects(first, error => error.code === 'CHANNEL_RECONNECT_FAILED')
    sockets[0].onerror(); await failed
    const second = store.reconnect(), closed = assert.rejects(second, error => error.code === 'CHANNEL_RECONNECT_FAILED')
    sockets[1].close(); await closed
    const third = store.reconnect(), disposed = assert.rejects(third, error => error.code === 'CHANNEL_DISPOSED')
    store.dispose(); await disposed
    await assert.rejects(store.reconnect(), error => error.code === 'CHANNEL_DISPOSED')
    const browser = installBrowser(t)
    browser.replace('WebSocket', class { constructor() { throw Error('fixture constructor') } })
    const broken = createDashboardDataStore(); t.after(() => broken.dispose())
    await assert.rejects(broken.reconnect(), error => error.code === 'CHANNEL_RECONNECT_FAILED')
})

test('header reconnect touches only previously connected stores and reports no active channel honestly', async t => {
    const { store, sockets } = fixture(t)
    assert.equal(getActiveDashboardChannelCount(), 0)
    await assert.rejects(reconnectActiveDashboardChannels(), error => error.code === 'NO_ACTIVE_CHANNEL')
    assert.equal(sockets.length, 0, 'status header must not create a data subscription')
    store.connect(); sockets[0].open()
    const operation = reconnectActiveDashboardChannels()
    assert.equal(reconnectActiveDashboardChannels(), operation)
    assert.equal(getActiveDashboardChannelCount(), 1)
    sockets[1].open(); sockets[1].emit('welcome', { timestamp: Date.now() })
    assert.equal((await operation).channels, 1)
    store.dispose(); assert.equal(getActiveDashboardChannelCount(), 0)
})

test('multi-channel reconnect remains mutually exclusive until every owned attempt has settled', async t => {
    const { store, sockets } = fixture(t)
    const second = createDashboardDataStore(); t.after(() => second.dispose())
    store.connect(); sockets[0].open(); second.connect(); sockets[1].open()
    const operation = reconnectActiveDashboardChannels()
    const rejected = assert.rejects(operation, error => error.code === 'CHANNEL_RECONNECT_FAILED')
    sockets[2].onerror(); await settle()
    assert.equal(reconnectActiveDashboardChannels(), operation, 'a failed first channel must not reopen while the second is still running')
    assert.equal(sockets.length, 4)
    sockets[3].open(); sockets[3].emit('welcome', { timestamp: Date.now() })
    await rejected
})

test('scene projection is opt-in and does not add traffic for normal dashboards',t=>{
    const {store,sockets}=fixture(t,{sceneProjection:true})
    store.connect();sockets[0].open()
    assert.deepEqual(JSON.parse(sockets[0].sent[1]),{type:'scene_projection_subscribe',enabled:true})
    const ordinary=createDashboardDataStore()
    ordinary.connect();sockets[1].open()
    assert.equal(sockets[1].sent.length,1)
    ordinary.dispose()
})

test('network loss, reconnect and worker restart require new readings, not cached websocket replays',t=>{
    t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:1700000000000})
    const {store,sockets}=fixture(t,{staleMs:6000})
    store.syncDevices([{id:'A'}]);store.connect();sockets[0].open()
    const send=(socket,sessionId,sequence,temp)=>socket.emit('device_data',{
        furnace_id:'A',sourceMode:'integrated_plc',sessionId,sequence,communicationOnline:true,
        analog:{actual_temp:temp},alarmSummary:{active:true,quality:'good'}
    })
    send(sockets[0],100,7,22)
    sockets[0].close()
    t.mock.timers.tick(16000)
    assert.equal(store.deviceStatusMap.A.online,false)
    assert.equal(store.deviceDataMap.A.alarmSummary.active,null)
    sockets[1].open()
    send(sockets[1],100,7,22)
    assert.equal(store.deviceStatusMap.A.temp,'--')
    send(sockets[1],101,1,23)
    send(sockets[1],100,8,999)
    assert.equal(store.deviceStatusMap.A.temp,23)
    assert.equal(store.deviceStatusMap.A.alarm,true)
})

test('reconnect requests authoritative resync once and stale sockets cannot trigger it', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    const { store, sockets } = fixture(t, { sceneProjection: true })
    const messages = []
    store.setMessageHandler(message => messages.push(message))
    store.connect(); sockets[0].open()
    assert.equal(messages.length, 0)
    sockets[0].close()
    t.mock.timers.tick(5000)
    sockets[1].open()
    assert.deepEqual(messages, [{ type: 'realtime_resync_required', payload: { reason: 'websocket_reconnect' } }])
    assert.deepEqual(sockets[1].sent.map(value => JSON.parse(value).type), ['client_hello', 'scene_projection_subscribe'])
    sockets[0].open()
    assert.equal(messages.length, 1)
})

test('an unfinished websocket upgrade times out and reconnects without keeping stale callbacks', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    const { store, sockets } = fixture(t)
    store.connect()
    t.mock.timers.tick(15000)
    assert.equal(sockets[0].readyState, 3)
    assert.equal(sockets[0].onclose, null)
    t.mock.timers.tick(5000)
    assert.equal(sockets.length, 2)
    sockets[1].open()
    t.mock.timers.tick(15000)
    assert.equal(sockets.length, 2)
    assert.equal(store.wsConnected.value, true)
})

test('new device frames replace selected data and offline devices leave live counts', async t => {
    const { store, sockets } = fixture(t)
    store.registerDevice({ id: 'A', name: 'A' })
    store.selectDevice('A')
    store.connect()
    sockets[0].emit('device_data', { furnace_id: 'A', status: { running: true, alarm: true }, oldField: 7 })
    sockets[0].emit('device_data', { furnace_id: 'A', status: { running: true, alarm: true } })
    assert.equal('oldField' in store.selectedDeviceData, false)
    assert.equal(store.metrics.running_devices, 1)
    sockets[0].emit('plc_status', { devices: [{ deviceId: 'A', status: 'offline' }] })
    assert.equal(store.metrics.online_devices, 0)
    assert.equal(store.metrics.running_devices, 0)
    assert.equal(store.metrics.alarm_devices, 0)
    await settle()
})

test('authoritative device reload removes retired devices and rejects their late frames', async t => {
    const { store, sockets } = fixture(t)
    store.connect()
    sockets[0].emit('device_data', { furnace_id: 'old', status: { running: true } })
    store.selectDevice('old')
    store.syncDevices([{ id: 'current', name: 'Current device' }])
    sockets[0].emit('device_data', { furnace_id: 'old', status: { running: true } })
    sockets[0].emit('plc_status', { devices: [{ deviceId: 'old', status: 'connected' }] })
    assert.deepEqual(Object.keys(store.deviceStatusMap), ['current'])
    assert.equal(store.latestDeviceDataMap.has('old'), false)
    assert.equal('old' in store.deviceDataMap, false)
    assert.equal(store.selectedDeviceId.value, null)
    assert.deepEqual(Object.keys(store.selectedDeviceData), [])
    assert.equal(store.metrics.total_devices, 1)
    await settle()
})

test('repeated configuration synchronization preserves current data and bounds device state', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1700000000000 })
    const { store, sockets } = fixture(t)
    store.connect()
    const updates = []
    store.setDeviceDataHandler(data => updates.push(data))
    for (let index = 0; index < 200; index++) {
        const id = `device-${index}`
        store.syncDevices([{ id, name: id }])
        sockets[0].emit('device_data', { furnace_id: id, furnace_name: id, analog: { actual_temp: 612 }, status: { running: true } })
    }
    store.syncDevices([{ id: 'device-199', name: 'Renamed' }])
    assert.equal(store.deviceStatusMap['device-199'].running, true)
    assert.equal(store.deviceStatusMap['device-199'].name, 'Renamed')
    assert.equal(store.latestDeviceDataMap.size, 1)
    assert.equal(Object.keys(store.deviceDataMap).length, 1)
    store.syncDevices([])
    const lastUpdateCount = updates.length
    t.mock.timers.tick(20000)
    assert.equal(updates.length, lastUpdateCount)
    assert.equal(store.metrics.total_devices, 0)
    await settle()
})

test('a superseded events response cannot overwrite the current filter', async t => {
    const { store } = fixture(t)
    const first = deferred(), second = deferred()
    let calls = 0
    t.mock.method(globalThis, 'fetch', () => (++calls === 1 ? first.promise : second.promise))
    const oldRequest = store.refreshEvents(true)
    store.setEventQueryOptions({ eventType: 'alarm' })
    const currentRequest = store.refreshEvents(true)
    second.resolve(json([{ id: 'new', title: 'current filter' }]))
    await currentRequest
    first.resolve(json([{ id: 'old', title: 'old filter' }]))
    await oldRequest
    assert.equal(store.events.value[0].id, 'new')
})

test('event formatting preserves actual record ownership for current-device alarm filtering', async t => {
    const { store } = fixture(t)
    const rows = [
        { id: 'a', title: 'A炉警告', level: 'warning', source_id: 'A', factory_id: 'factory-a', event_type: 'alarm', quality: 'good', occurred_at: '2026-11-09T05:00:00.000Z' },
        { id: 'b', title: 'B炉报警', level: 'critical', device_id: 'B', factory_id: 'factory-a', occurred_at: '2026-11-09T05:01:00.000Z' },
        { id: 'camel', title: 'A炉事件', sourceId: 'A', factoryId: 'factory-a' }
    ]
    t.mock.method(globalThis, 'fetch', async () => json(rows))
    await store.refreshEvents(true)
    assert.equal(store.events.value[0].source_id, 'A')
    assert.equal(store.events.value[0].factory_id, 'factory-a')
    assert.equal(store.events.value[0].event_type, 'alarm')
    assert.equal(store.events.value[0].quality, 'good')
    assert.equal(store.events.value[1].device_id, 'B')
    assert.equal(store.events.value[2].sourceId, 'A')
    assert.equal(store.events.value[2].factoryId, 'factory-a')
    const active = store.events.value.filter(row => String(row.source_id || row.sourceId || row.device_id || row.deviceId) === 'A')
    assert.deepEqual(active.map(row => row.id), ['a', 'camel'])
    assert.equal(active[0].msg, 'A炉警告')
    assert.equal(active[0].occurred_at, rows[0].occurred_at)
})

test('empty event notices remain marked as presentation placeholders, not actual event records', async t => {
    const { store } = fixture(t)
    assert.equal(store.events.value[0].placeholder, true)
    await store.refreshEvents(true)
    assert.equal(store.events.value[0].id, 'empty')
    assert.equal(store.events.value[0].placeholder, true)
})

test('dispose aborts pending reads and suppresses late response mutation', async t => {
    const { store } = fixture(t)
    const response = deferred()
    let signal
    t.mock.method(globalThis, 'fetch', (_url, options) => { signal = options.signal; return response.promise })
    const request = store.refreshEvents(true)
    store.dispose()
    assert.equal(signal.aborted, true)
    response.resolve(json([{ id: 'late', title: 'should not display' }]))
    await request
    assert.equal(store.events.value[0].id, 'boot')
})

test('trend averages exclude missing values and bad-quality samples', async t => {
    const { store, sockets } = fixture(t)
    store.connect()
    sockets[0].emit('realtime_frame', { devices: [
        { furnace_id: 'A', analog: { actual_temp: 600 } },
        { furnace_id: 'B', analog: { actual_temp: null } },
        { furnace_id: 'C', analog: { actual_temp: ' ' } },
        { furnace_id: 'D', analog: { actual_temp: 100 }, quality: { analog: { actual_temp: 'bad' } } }
    ] })
    assert.equal(store.trendPoints.value[0].value, 600)
    await settle()
})

test('mode changes drop simulation cache, delayed scans and alarms without rejecting measured zero', async t => {
    const {store,sockets}=fixture(t,{factoryScope:()=> 'plant'})
    store.syncDevices([{id:'A'}])
    store.connect()
    const frame=(sourceMode,temp)=>sockets[0].emit('realtime_frame',{devices:[{furnace_id:'A',sourceMode,analog:{actual_temp:temp}}]})
    const mode=factoryId=>sockets[0].emit('configuration_changed',{factoryId,settings:{data_mode:'integrated_plc'}})
    frame('simulation',777)
    store.events.value=[{id:'simulated'}]
    mode('other')
    assert.equal(store.deviceStatusMap.A.temp,777)
    mode('plant')
    assert.equal(store.deviceDataMap.A,undefined)
    assert.deepEqual(store.events.value,[])
    assert.deepEqual(store.trendPoints.value,[])
    frame('simulation',999)
    assert.equal(store.deviceDataMap.A,undefined)
    frame('integrated_plc',0)
    assert.equal(store.deviceStatusMap.A.temp,0)
})

test('factory switch clears cache even when data_mode is unset, rejects foreign factory frames and honors long sampling intervals without letting slow points mask fast silence', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1700000000000 })
    const { store, sockets } = fixture(t, { staleMs: 6000 })
    t.mock.method(globalThis, 'fetch', async url => {
        if (String(url).includes('/metrics')) return json({ current_output: 88, overall_oee: 91 })
        if (String(url).includes('/events')) return json([])
        return json({ readiness: { displayReady: true }, engine: { mode: 'integrated_plc' } })
    })
    store.syncDevices([{ id: 'A' }, { id: 'M' }])
    store.connect(); sockets[0].open()
    store.changeSource('integrated_plc', 'factory_A')
    sockets[0].emit('realtime_frame', { devices: [
        {
            factoryId: 'factory_A', furnace_id: 'A', sourceMode: 'integrated_plc', communicationOnline: true,
            analog: { actual_temp: 815 }, status: { running: true },
            quality: { analog: { actual_temp: 'good' }, status: { running: 'good' } },
            pointMeta: { 'analog.actual_temp': { id: 1, sample_interval_ms: 30000, ttlMs: 90000 } }
        },
        {
            factoryId: 'factory_A', furnace_id: 'M', sourceMode: 'integrated_plc', communicationOnline: true,
            analog: { actual_temp: 720, slow_flow: 12 }, status: { running: true },
            quality: { analog: { actual_temp: 'good', slow_flow: 'good' }, status: { running: 'good' } },
            pointMeta: {
                'analog.actual_temp': { id: 2, sample_interval_ms: 1000, ttlMs: 6000 },
                'analog.slow_flow': { id: 3, sample_interval_ms: 60000, ttlMs: 180000 }
            }
        }
    ] })
    assert.equal(store.deviceStatusMap.A.temp, 815)
    assert.equal(store.deviceStatusMap.M.temp, 720)
    // Mixed-rate device {1s, 60s} must detect full stream silence at the fast 6s window, never stretched to 180s!
    t.mock.timers.tick(7000)
    await settle()
    assert.equal(store.deviceStatusMap.M.quality, 'stale')
    assert.equal(store.deviceStatusMap.M.temp, '--')
    assert.equal(store.deviceStatusMap.M.running, false)
    // Pure slow device (30s / 90s TTL) must stay online AND keep metrics alive past 12s (at 20s).
    t.mock.timers.tick(7000)
    await settle()
    t.mock.timers.tick(6000)
    await settle()
    await store.refreshMetrics(true)
    assert.equal(store.deviceStatusMap.M.quality, 'bad')
    assert.equal(store.deviceStatusMap.M.online, false)
    assert.equal(store.deviceStatusMap.A.online, true)
    assert.equal(store.deviceStatusMap.A.temp, 815)
    assert.equal(store.metrics.current_output, 88, 'pure 30s slow device must not clear metrics after 12s')
    // After exceeding 90s TTL without a new frame, slow device also degrades and clears live readings.
    t.mock.timers.tick(75000)
    assert.equal(store.deviceStatusMap.A.quality, 'stale')
    assert.equal(store.deviceStatusMap.A.temp, '--')
    assert.equal(store.deviceStatusMap.A.running, false)
    // Switching factory with unset data_mode must still wipe previous factory state and reject late frames from factory_A.
    store.changeSource(undefined, 'factory_B')
    assert.equal(store.deviceDataMap.A, undefined)
    sockets[0].emit('realtime_frame', { devices: [{ factoryId: 'factory_A', furnace_id: 'A', sourceMode: 'external', analog: { actual_temp: 999 } }] })
    assert.equal(store.deviceDataMap.A, undefined)
})

test('degraded device (single bad point, communicationOnline=true) still clears online/temp/running/alarm after throttled silence jump', t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1700000000000 })
    const { store, sockets } = fixture(t, { staleMs: 6000 })
    store.syncDevices([{ id: 'DEG' }])
    store.connect(); sockets[0].open()
    sockets[0].emit('realtime_frame', { devices: [{
        furnace_id: 'DEG', sourceMode: 'integrated_plc', communicationOnline: true,
        analog: { actual_temp: 815, broken_sensor: null },
        status: { running: true },
        alarmSummary: { active: true, quality: 'good' },
        quality: { analog: { actual_temp: 'good', broken_sensor: 'bad' }, status: { running: 'good' } },
        pointMeta: { 'analog.actual_temp': { id: 1, sample_interval_ms: 1000, ttlMs: 6000 } }
    }] })
    assert.equal(store.deviceStatusMap.DEG.quality, 'bad')
    assert.equal(store.deviceStatusMap.DEG.online, true)
    assert.equal(store.deviceStatusMap.DEG.temp, 815)
    assert.equal(store.deviceStatusMap.DEG.running, true)
    assert.equal(store.deviceStatusMap.DEG.alarm, true)
    // Simulate a background-throttled jump directly past 2 * staleMs (15s > 12s).
    t.mock.timers.setTime(1700000015000)
    t.mock.timers.tick(1000)
    assert.equal(store.deviceStatusMap.DEG.online, false)
    assert.equal(store.deviceStatusMap.DEG.temp, '--')
    assert.equal(store.deviceStatusMap.DEG.running, false)
    assert.equal(store.deviceStatusMap.DEG.alarm, false)
    assert.equal(store.deviceDataMap.DEG.communicationOnline, false)
    assert.equal(store.deviceDataMap.DEG.alarmSummary.active, null)
})

test('live metrics resume after startup has no realtime data', async t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1700000000000 })
    const { store, sockets } = fixture(t)
    t.mock.method(globalThis, 'fetch', async url => {
        if (String(url).includes('/metrics')) return json({ current_output: 42, overall_oee: 83 })
        if (String(url).includes('/events')) return json([])
        return json({ readiness: { displayReady: true }, engine: { mode: 'simulation' } })
    })
    store.registerDevice({ id: 'A', name: 'A' })
    await store.refreshMetrics(true)
    assert.equal(store.metrics.current_output, null, 'no data is not measured zero')
    assert.equal(store.metrics.daily_target, null)
    assert.equal(store.metrics.overall_oee, null)
    assert.equal(store.metrics.energy_consumption, null)
    store.connect()
    sockets[0].emit('device_data', { furnace_id: 'A', status: { running: true } })
    t.mock.timers.tick(5000)
    await settle()
    assert.equal(store.metrics.current_output, 42)
    assert.equal(store.plcStatusText.value, '模拟数据正常')
})

test('forced health refreshes coalesce while one request is outstanding', async t => {
    const { store } = fixture(t)
    const pending = deferred()
    const fetch = t.mock.method(globalThis, 'fetch', () => pending.promise)
    const first = store.refreshHealth(true)
    await store.refreshHealth(true)
    assert.equal(fetch.mock.callCount(), 1)
    pending.resolve(json({ status: 'ok' }))
    await first
})

test('collection header keeps the exact PLC summary instead of replacing it with generic display readiness', async t => {
    const { store, sockets } = fixture(t)
    const message='设备离线：0/9 台设备在线，9 台已超过离线阈值'
    const status={status:'offline',message,timestamp:1000,devices:[]}
    store.connect();sockets[0].open();sockets[0].emit('plc_status',status)
    assert.equal(store.plcStatusText.value,message)
    t.mock.method(globalThis,'fetch',async()=>json({readiness:{displayReady:false,failures:['data_engine','data_freshness']},engine:{mode:'integrated_plc',plcStatus:status}}))
    await store.refreshHealth(true)
    assert.equal(store.plcStatusText.value,message)
})

test('an older HTTP PLC summary cannot replace a newer websocket collection observation', async t => {
    const { store, sockets } = fixture(t),pending=deferred()
    store.connect();sockets[0].open()
    t.mock.method(globalThis,'fetch',()=>pending.promise)
    const request=store.refreshHealth(true)
    const message='PLC 数据正常：9/9 台设备在线'
    sockets[0].emit('plc_status',{status:'connected',message,timestamp:2000,devices:[]})
    pending.resolve(json({readiness:{displayReady:false,failures:['data_engine']},engine:{mode:'integrated_plc',plcStatus:{status:'offline',message:'设备离线：0/9 台设备在线',timestamp:1000}}}))
    await request
    assert.equal(store.plcStatusText.value,message)
})

test('a factory device-scope change clears collector ordering and discards an old in-flight health summary', async t => {
    const { store,sockets }=fixture(t),pending=deferred()
    store.syncDevices([{id:'A'}]);store.connect();sockets[0].open()
    sockets[0].emit('plc_status',{status:'connected',message:'PLC 数据正常：9/9 台设备在线',timestamp:2000,devices:[]})
    t.mock.method(globalThis,'fetch',()=>pending.promise)
    const request=store.refreshHealth(true)
    store.syncDevices([{id:'B'}]);assert.equal(store.plcStatusText.value,'等待采集状态...')
    const message='设备离线：0/2 台设备在线，2 台已超过离线阈值'
    sockets[0].emit('plc_status',{status:'offline',message,timestamp:1000,devices:[]})
    pending.resolve(json({readiness:{displayReady:true},engine:{mode:'integrated_plc',plcStatus:{status:'connected',message:'PLC 数据正常：9/9 台设备在线',timestamp:2000}}}))
    await request;assert.equal(store.plcStatusText.value,message)
})

test('explicit UTC event times render in the user time zone without reinterpreting local SQL text', async t => {
    const previousTimeZone = process.env.TZ
    process.env.TZ = 'Asia/Hong_Kong'
    t.after(() => {
        if (previousTimeZone === undefined) delete process.env.TZ
        else process.env.TZ = previousTimeZone
    })
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-10T23:03:42.000Z') })
    const { store } = fixture(t)
    t.mock.method(globalThis, 'fetch', async () => json([
        { id: 'utc', title: 'UTC event', occurred_at: '2026-09-10T23:03:41.000Z' },
        { id: 'offset', title: 'Offset event', occurred_at: '2026-09-11T07:03:41+08:00' },
        { id: 'local', title: 'Local SQL event', occurred_at: '2026-09-11 07:03:41' },
        { id: 'prior-day', title: 'Prior day UTC event', occurred_at: '2026-09-09T23:03:41.000Z' }
    ]))
    await store.refreshEvents(true)
    assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, 'Asia/Hong_Kong')
    assert.equal(new Date().getHours(), 7)
    const expectedTime = new Date(2026, 8, 11, 7, 3, 41).toLocaleTimeString()
    for (const id of ['utc', 'offset', 'local']) {
        assert.equal(store.events.value.find(event => event.id === id).time, expectedTime)
    }
    assert.equal(store.events.value.find(event => event.id === 'prior-day').time, `09-10 ${expectedTime}`)
})
