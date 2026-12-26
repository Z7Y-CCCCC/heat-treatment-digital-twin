import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import * as THREE from 'three'
import { disposeSceneObject, retainSceneResources } from '../src/runtime/sceneResources.js'
import { createRenderLoop } from '../src/runtime/renderLoop.js'

const panel = await readFile(new URL('../src/views/AdminPanel.vue', import.meta.url), 'utf8')

test('offline material changes cannot hide a shared texture from final teardown', () => {
    const map = new THREE.Texture(), geometry = new THREE.BoxGeometry()
    const a = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ map }))
    const b = new THREE.Mesh(geometry, a.material.clone())
    const released = []
    for (const resource of [map, geometry, a.material, b.material]) {
        resource.addEventListener('dispose', () => released.push(resource))
    }
    const closeA = retainSceneResources(a), closeB = retainSceneResources(b)
    b.material.map = null
    closeA(); closeA()
    assert.deepEqual(released, [a.material])
    closeB(); closeB()
    assert.equal(released.length, 4)
    assert.equal(new Set(released).size, 4)
})

test('overlapping preview roots dispose each skeleton, instance buffer, texture and shadow once', () => {
    const root = new THREE.Group(), light = new THREE.DirectionalLight()
    const map = new THREE.Texture(), material = new THREE.MeshStandardMaterial({ map, emissiveMap: map })
    const geometry = new THREE.BoxGeometry(), instances = new THREE.InstancedMesh(geometry, material, 2)
    const mesh = new THREE.SkinnedMesh(geometry, [material, material])
    mesh.skeleton = new THREE.Skeleton()
    mesh.skeleton.computeBoneTexture()
    light.shadow.map = new THREE.WebGLRenderTarget(2, 2)
    root.add(instances, mesh, light)
    const counts = [instances, geometry, material, map, mesh.skeleton.boneTexture, light.shadow.map].map(resource => {
        let count = 0
        resource.addEventListener('dispose', () => count++)
        return () => count
    })
    disposeSceneObject([root, mesh, instances])
    assert.deepEqual(counts.map(read => read()), [1, 1, 1, 1, 1, 1])
})

test('model preview stops scheduling frames while covered, and never revives after disposal', () => {
    const frames = new Set()
    const loop = createRenderLoop(() => {}, {
        requestFrame(fn) { frames.add(fn); return fn },
        cancelFrame(fn) { frames.delete(fn) }
    })
    const chromeOnly = { value: false }, inlineProcessPreview = { value: false }
    const body = panel.match(/^function syncModelPreviewLoop\(\) \{[\s\S]*?^\}/m)[0]
    const sync = new Function('modelPreviewRuntime', 'chromeOnly', 'inlineProcessPreview',
        body + '; return syncModelPreviewLoop')({ loop }, chromeOnly, inlineProcessPreview)
    for (let i = 0; i < 1000; i++) {
        sync(); sync()
        assert.equal(frames.size, 1)
        const [late] = frames
        const cover = i % 2 ? chromeOnly : inlineProcessPreview
        cover.value = true
        sync(); late()
        assert.equal(frames.size, 0)
        cover.value = false
    }
    loop.dispose(); sync()
    assert.equal(frames.size, 0)
})

test('superseded preview requests neither start a second context nor download after a late probe', async () => {
    const body = panel.match(/^async function renderModelPreview\(source\) \{[\s\S]*?^\}/m)[0]
    const probes = [], downloads = [], contexts = []
    const inputs = {
        modelPreviewSource: null, modelPreviewRuntime: null, nextTick: async () => {},
        modelPreviewRef: { value: {} }, adminPanelActive: true, adminPanelDisposed: false,
        disposeModelPreview() {}, syncModelPreviewLoop() {}, modelPreviewError: {},
        modelPreviewStatus: {}, isModelPreviewActive: {},
        createModelPreviewRuntime() { const runtime = { probe: new AbortController() }; contexts.push(runtime); return runtime },
        probeModelPreviewResource: () => new Promise(resolve => probes.push(resolve)),
        GLTFLoader: class { async loadAsync(url) { downloads.push(url); throw Error('offline') } },
        buildModelPreviewError: error => ({ reason: error.message })
    }
    const render = new Function(...Object.keys(inputs), body + ';return renderModelPreview')(...Object.values(inputs))
    const a = render({ url: 'A' }), b = render({ url: 'B' })
    await Promise.resolve()
    assert.equal(contexts.length, 1)
    const c = render({ url: 'C' })
    await Promise.resolve()
    probes.forEach(resolve => resolve())
    await Promise.all([a, b, c])
    assert.deepEqual(downloads, ['C'])
})
