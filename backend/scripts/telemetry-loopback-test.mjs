// Real loopback sockets and dashboard stores. No collector, persistence or HTTP API.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'
import WebSocket from 'ws'
import { createDashboardDataStore } from '../../frontend/src/runtime/DataStore.js'
import { installBrowser, json } from '../../frontend/tests/helpers.mjs'

const require = createRequire(import.meta.url)
const WsServer = require('../services/wsServer.js')
const DataEngine = require('../services/dataEngine.js')

async function until(check) {
    for (let i = 0; i < 500 && !check(); i++) await wait(10)
    assert.ok(check(), 'Timed out waiting for loopback peers')
}

test('16 dashboard stores retain all alarm edges and independent point expiry', async t => {
    const { replace } = installBrowser(t)
    const server = createServer(), hub = new WsServer()
    const stores = [], received = []
    try {
        hub.attach(server)
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        const url = 'ws://127.0.0.1:' + server.address().port + '/ws'
        replace('WebSocket', class extends WebSocket { constructor() { super(url) } })
        replace('fetch', async () => json([]))
        const engine = new DataEngine(hub, {
            factoryId:'test', alarmOutbox:() => { throw Error('No journal in loopback fixture') }
        })
        engine.historyStopped = engine.alarmStorageStopped = true
        engine.currentMode = 'integrated_plc'
        engine.sessionId = 7
        engine.historyPolicy = { ...engine.historyPolicy, metricMode:'off' }
        for (let i = 0; i < 16; i++) {
            const store = createDashboardDataStore(), seen = []
            stores.push(store)
            received.push(seen)
            store.syncDevices([{ id:'D' }])
            store.setDeviceDataHandler(d => {
                if (d.sessionId === 7) seen.push([d.analog.p999, d.status.alarm, d.quality.analog.p12, d.communicationOnline])
            })
            store.connect()
        }
        await until(() => stores.every(store => store.wsConnected.value) && hub.clients.size === 16)
        const expected = []
        for (let tick = 0; tick < 50; tick++) {
            const analog = {}, quality = {}, pointMeta = {}, timestamp = Date.now()
            for (let i = 0; i < 1000; i++) {
                analog['p' + i] = i + tick
                quality['p' + i] = 'good'
                pointMeta['analog.p' + i] = { id:String(i + 1), sample_interval_ms:100,
                    timestamp:tick === 22 && i === 12 ? timestamp - 30000 : timestamp }
            }
            const alarm = tick % 2 === 0
            expected.push([999 + tick, alarm, tick === 22 ? 'stale' : 'good', true])
            engine._publishRealtimeData([{ furnace_id:'D', timestamp, communicationOnline:true,
                status:{ alarm }, pointMeta, analog, quality:{ analog:quality } }])
            await wait(20)
        }
        await until(() => received.every(rows => rows.length === expected.length))
        for (const rows of received) assert.deepEqual(rows, expected)
        for (const store of stores) {
            assert.equal(store.latestDeviceDataMap.size, 1)
            store.dispose()
        }
        await until(() => hub.clients.size === 0 && hub.outbound.size === 0)
    } finally {
        for (const store of stores) store.dispose()
        hub.close()
        server.close()
    }
})
