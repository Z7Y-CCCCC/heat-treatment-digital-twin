// Offline WebGL regression. No dev server, site configuration, assets or database.
// node scripts/check-render-lifetime.mjs [cycles]
// Optional: PLAYWRIGHT_MODULE and BROWSER_EXECUTABLE point to local installations.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const cycles = Number(process.argv[2] ?? 300)
assert.ok(Number.isSafeInteger(cycles) && cycles > 0, 'Expected a positive cycle count')
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright')
const root = fileURLToPath(new URL('../', import.meta.url))
const entry = root + 'render-lifetime-entry.mjs'

// Use the actual production batch renderer. Keep one WebGL context alive so that
// context destruction cannot mask missing per-device dispose calls.
const bundle = await build({
    root, configFile: false, envFile: false, logLevel: 'error',
    plugins: [{
        name: 'offline-render-lifetime',
        enforce: 'pre',
        resolveId(id) { if (id === entry) return id },
        load(id) {
            if (id !== entry) return
            return `
                import * as THREE from 'three'
                import { createBatchedDeviceRenderer } from './src/runtime/BatchDeviceRenderer.js'
                window.fixture = { THREE, createBatchedDeviceRenderer }
            `
        }
    }],
    build: { write: false, lib: { entry, formats: ['es'] }, rolldownOptions: { output: { codeSplitting: false } } }
})

async function measure(count) {
    const { THREE, createBatchedDeviceRenderer } = window.fixture
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2')
    if (!gl) throw Error('WebGL2 is unavailable')
    const renderer = new THREE.WebGLRenderer({ canvas, context: gl })
    renderer.setSize(48, 48)
    const camera = new THREE.PerspectiveCamera(45, 1, .1, 100)
    camera.position.set(6, 5, 10)
    camera.lookAt(0, 0, 0)
    const scene = new THREE.Scene()
    const defs = ['a', 'b', 'c'].map((id, devIdx) => ({
        deviceCfg: { id, name: id, model_type: 'transfer_cart', pos_x: devIdx, pos_y: 0, pos_z: 0, instance_config: {} },
        devIdx, wsIdx: 0, gLineIdx: 0
    }))
    const info = { id: 'transfer_cart', default_scale: 1, metadata: { optimization: { contactShadow: true } } }
    const liveBuffers = new Set()
    const create = gl.createBuffer.bind(gl), remove = gl.deleteBuffer.bind(gl)
    gl.createBuffer = () => {
        const buffer = create()
        if (buffer) liveBuffers.add(buffer)
        return buffer
    }
    gl.deleteBuffer = buffer => { liveBuffers.delete(buffer); remove(buffer) }
    const samples = []
    try {
        for (let i = 0; i <= count; i++) {
            const { batchRenderer, deviceModels } = await createBatchedDeviceRenderer(info, defs, { labelConfig: { enabled: false } })
            scene.add(batchRenderer, ...deviceModels)
            batchRenderer.flushMatrixUpdates()
            renderer.render(scene, camera)
            for (const model of deviceModels) model.setConnectionBadge('stale')
            renderer.render(scene, camera)
            if (!liveBuffers.size || !renderer.info.render.calls || gl.isContextLost()) throw Error('No active WebGL draw')
            scene.remove(batchRenderer, ...deviceModels)
            for (const model of deviceModels) model.dispose()
            batchRenderer.dispose()
            renderer.render(scene, camera)
            if (i % 25 === 0 || i === count) {
                gl.finish()
                window.gc?.()
                samples.push({ cycle: i, buffers: liveBuffers.size, ...renderer.info.memory,
                    heapBytes: performance.memory?.usedJSHeapSize })
            }
        }
        return samples
    } finally {
        renderer.dispose()
        renderer.forceContextLoss()
    }
}

const browser = await chromium.launch({
    headless: true, executablePath: process.env.BROWSER_EXECUTABLE || undefined,
    args: ['--enable-unsafe-swiftshader', '--js-flags=--expose-gc', '--enable-precise-memory-info']
})
try {
    const page = await browser.newPage()
    await page.route('**/*', route => route.abort())
    await page.addScriptTag({ type: 'module', content: bundle[0].output[0].code })
    await page.waitForFunction(() => !!window.fixture, null, { timeout: 5000 })
    const samples = await page.evaluate(measure, cycles)
    console.table(samples)
    // Heap readings include JIT and browser caches; do not assert on a fixed byte threshold.
    for (const sample of samples) {
        for (const key of ['buffers', 'geometries', 'textures']) {
            assert.equal(sample[key], 0, 'Unreleased ' + key + ' at cycle ' + sample.cycle)
        }
    }
} finally {
    await browser.close()
}
