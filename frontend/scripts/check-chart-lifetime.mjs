// node scripts/check-chart-lifetime.mjs
// Optional: PLAYWRIGHT_MODULE and BROWSER_EXECUTABLE point to local installations.
// Production Vue and ECharts, no app startup, WebSocket, database or HTTP server.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright')
const root = fileURLToPath(new URL('../', import.meta.url))
const entry = root + 'chart-lifetime-entry.mjs'
const result = await build({
    root, define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    configFile: false, envFile: false, logLevel: 'error',
    plugins: [vue(), {
        name: 'offline-chart-fixture', enforce: 'pre',
        resolveId(id) { if (id === entry) return id },
        load(id) {
            if (id !== entry) return
            return `
                import { createApp, h, nextTick, ref } from 'vue'
                import WidgetRenderer from './src/runtime/WidgetRenderer.vue'
                import { getInstanceByDom } from 'echarts/core'
                import { init } from './src/runtime/dashboardEcharts.js'
                import { extendedChartOption } from './src/runtime/dashboardCharts.js'
                window.fixture = { createApp, h, nextTick, ref, WidgetRenderer, getInstanceByDom, init, extendedChartOption }
            `
        }
    }],
    build: { write: false, lib: { entry, formats: ['es'] }, rolldownOptions: { output: { codeSplitting: false } } }
})

// Exercise the production registration, not the all-in-one ECharts entry.
function checkSeries() {
    const { init, extendedChartOption } = window.fixture
    const rows = [1, 2, 3].map(value => ({ value, x: value, y: value + 1, open: 2, close: 3,
        low: 1, high: 4, min: 1, q1: 2, median: 3, q3: 4, max: 5 }))
    const source = ['value', 'x', 'y'].map(field => ({ field, name: field, rows }))
    const el = document.createElement('div')
    el.style.cssText = 'width:480px;height:320px'
    document.body.append(el)
    const chart = init(el)
    try {
        for (const type of ['line', 'bar', 'pie', 'gauge', 'scatter', 'radar', 'heatmap', 'funnel', 'candlestick', 'boxplot']) {
            const option = type === 'line' || type === 'bar'
                ? { grid: { containLabel: true }, xAxis: { data: ['A', 'B'] }, yAxis: {},
                    series: [{ type, data: [1, 2], markPoint: { data: [{ type: 'max' }] } }] }
                : type === 'gauge' ? { series: [{ type, data: [{ value: 42 }] }] }
                : extendedChartOption(type, { sourceSeries: type === 'radar' ? source : source.slice(0, 1), content: { xField: 'x' } })
            chart.setOption({ animation: false, tooltip: {}, legend: {}, ...option }, true)
            const model = chart.getModel()
            if (model.getSeriesByIndex(0)?.subType !== type || !el.querySelector('canvas')) throw Error('Missing chart: ' + type)
            if (type === 'line' && !model.getComponent('markPoint')) throw Error('Missing trend marker')
            if (type === 'heatmap' && !model.getComponent('visualMap')) throw Error('Missing heatmap scale')
        }
    } finally {
        chart.dispose()
        el.remove()
    }
}

async function measure() {
    const { createApp, h, nextTick, ref, WidgetRenderer, getInstanceByDom } = window.fixture
    const listeners = new Set(), observers = new Set(), samples = []
    let reads = 0, frames = 0
    window.ResizeObserver = class extends window.ResizeObserver {
        observe(el) { observers.add(this); super.observe(el) }
        disconnect() { observers.delete(this); super.disconnect() }
    }
    for (const name of ['addEventListener', 'removeEventListener']) {
        const original = window[name].bind(window)
        window[name] = (event, fn, ...args) => {
            if (event === 'resize') name === 'addEventListener' ? listeners.add(fn) : listeners.delete(fn)
            return original(event, fn, ...args)
        }
    }
    window.fetch = async () => {
        reads++
        return { ok: true, json: async () => ({ factoryId: 'F', deviceId: 'A', pointId: 'P', sourceMode: 'simulation', rows: [] }) }
    }
    const wait = () => new Promise(resolve => requestAnimationFrame(resolve))
    const widget = {
        id: 'offline', type: 'hud_chart_dock', title: 'Trend', content: { chartType: 'line', historyLength: 32 },
        data: { mode: 'plc', deviceScope: 'fixed', deviceId: 'A', pointId: 'P', pointKey: 'analog.temp', requireConfiguredPoint: true }
    }
    for (let cycle = 1; cycle <= 100; cycle++) {
        const sample = ref(0), now = Date.now() - 50000
        const app = createApp({ render: () => h(WidgetRenderer, {
            widget, runtimeContext: { factoryId: 'F' }, deviceCatalog: [{ id: 'A' }], nativeRealtime: true,
            playbackNow: now + sample.value * 1000,
            pointValues: { P: { id: 'P', device_id: 'A', category: 'analog', value_role: 'temp',
                sourceMode: 'simulation', quality: 'good', value: sample.value, lastReadAt: now + sample.value * 1000 } }
        }) })
        app.mount('#root')
        await nextTick()
        for (let n = 1; n <= 50; n++) { sample.value = n; frames++; await nextTick() }
        await wait(); await wait()
        const el = document.querySelector('.widget-chart')
        const chart = getInstanceByDom(el)
        const values = chart?.getOption()?.series?.[0]?.data
        if (!values?.length || values.length > 32 || values.at(-1) !== 50) throw Error('Invalid trend at cycle ' + cycle)
        app.unmount()
        await nextTick(); await wait()
        if (!chart.isDisposed() || getInstanceByDom(el) || document.querySelector('canvas') || listeners.size || observers.size) {
            throw Error('Chart or observer survived unmount at cycle ' + cycle)
        }
        if (cycle % 10 === 0) {
            window.gc()
            samples.push({ cycle, frames, reads, observers: observers.size, listeners: listeners.size,
                heapBytes: performance.memory.usedJSHeapSize })
        }
    }
    return samples
}

const browser = await chromium.launch({
    executablePath: process.env.BROWSER_EXECUTABLE || undefined, headless: true,
    args: ['--enable-precise-memory-info', '--js-flags=--expose-gc']
})
try {
    const page = await browser.newPage(), errors = []
    page.on('pageerror', error => errors.push(error.message))
    const origin = 'http://offline.invalid/'
    await page.route('**/*', route => route.request().url() === origin
        ? route.fulfill({ contentType: 'text/html', body: '<style>.widget-chart{width:480px;height:200px}</style><div id="root"></div>' })
        : route.abort())
    await page.goto(origin)
    await page.addScriptTag({ type: 'module', content: result[0].output.find(o => o.type === 'chunk').code })
    await page.waitForFunction(() => !!window.fixture, null, { timeout: 5000 })
    await page.evaluate(checkSeries)
    const samples = await page.evaluate(measure)
    console.table(samples)
    assert.equal(samples.at(-1).reads, 100)
    assert.deepEqual(errors, [])
} finally {
    await browser.close()
}
