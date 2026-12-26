// node --expose-gc scripts/check-realtime-lifetime.mjs
// Virtual time only. Replace both transports before creating a store.
import test from 'node:test'
import assert from 'node:assert/strict'
import { installBrowser, installSockets, settle } from '../tests/helpers.mjs'
import { createDashboardDataStore, getActiveDashboardChannelCount } from '../src/runtime/DataStore.js'
import { createPointValueIndex } from '../src/runtime/pointValueIndex.js'

test('24 virtual hours: telemetry, expiry, device turnover and failed connections', async t => {
    const start = 1700000000000
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: start })
    const { replace } = installBrowser(t)
    const sockets = installSockets(replace)
    let reads = 0, frames = 0, retries = 0, delivered = 0
    replace('fetch', async url => {
        reads++
        return { ok: true, status: 200, json: async () => String(url).includes('/events') ? [] : {} }
    })
    const store = createDashboardDataStore()
    t.after(() => store.dispose())
    const index = createPointValueIndex()
    const points = [{ id: 'temp', name: 'actual_temp' }]
    store.setDeviceDataHandler(row => { if (row.sequence) delivered++ })
    store.connect()
    let socket = sockets[0]
    socket.open()
    const heap = []
    for (let hour = 0; hour < 24; hour++) {
        const id = 'device-' + hour
        store.syncDevices([{ id }])
        for (let second = 0; second < 3600; second++) {
            if (second % 600 === 300) {
                const old = socket
                const lateClose = old.onclose
                if (retries % 2) old.close()
                else old.onerror()
                t.mock.timers.tick(5000)
                assert.equal(sockets.length, 2)
                sockets.shift()
                socket = sockets[0]
                socket.open()
                lateClose()
                assert.equal(old.onmessage, null)
                assert.equal(store.wsConnected.value, true)
                retries++
                second += 4
                await settle()
                continue
            }
            const rate = second < 60 ? 10 : 1
            for (let i = 0; i < rate; i++) {
                t.mock.timers.tick(1000 / rate)
                const timestamp = Date.now()
                const data = { furnace_id: id, sequence: ++frames, timestamp, sessionId: 1,
                    sourceMode: 'simulation', communicationOnline: true, analog: { actual_temp: frames % 500 } }
                socket.emit('realtime_frame', { devices: [data] })
                const records = index.update([{ id, points, frame: store.latestDeviceDataMap.get(id), quality: 'good' }])
                assert.equal(records.temp.value, data.analog.actual_temp)
                assert.equal(Object.keys(records).length, 2)
            }
            await settle()
        }
        assert.equal(getActiveDashboardChannelCount(), 1)
        assert.equal(sockets.length, 1)
        assert.equal(store.latestDeviceDataMap.size, 1)
        assert.deepEqual(Object.keys(store.deviceDataMap), [id])
        assert.deepEqual(Object.keys(store.deviceStatusMap), [id])
        assert.equal(store.trendPoints.value.length, 8)
        if (global.gc) { global.gc(); heap.push(process.memoryUsage().heapUsed) }
    }
    assert.equal(Date.now() - start, 86400000)
    assert.equal(retries, 144)
    assert.equal(delivered, frames)
    store.dispose()
    const endReads = reads
    t.mock.timers.tick(60000)
    await settle()
    assert.equal(reads, endReads)
    assert.equal(sockets.length, 1)
    assert.equal(socket.onmessage, null)
    assert.equal(getActiveDashboardChannelCount(), 0)
    console.log(JSON.stringify({ frames, delivered, retries, reads, hourlyHeapBytes: heap }))
})
