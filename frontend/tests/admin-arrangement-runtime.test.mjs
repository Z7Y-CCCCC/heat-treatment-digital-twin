import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { parse } from 'vue/compiler-sfc'
import { parse as parseJS } from '@babel/parser'
import { effectScope, nextTick, ref, watch } from 'vue'

const source = (await readFile(new URL('../src/views/AdminPanel.vue', import.meta.url), 'utf8'))
const script = parse(source).descriptor.scriptSetup.content
const functions = new Map(parseJS(script, { sourceType: 'module' }).program.body
  .filter(node => node.type === 'FunctionDeclaration')
  .map(node => [node.id.name, script.slice(node.start, node.end)]))

function handlers(inputs, ...names) {
  const body = names.map(name => {
    assert.ok(functions.has(name), name)
    return functions.get(name)
  }).join('\n')
  return new Function(...Object.keys(inputs), body + '\nreturn {' + names.join(',') + '}')(...Object.values(inputs))
}

test('device snapping excludes the entire selection, preserves ties and rejects distant matches', () => {
  const { findLineDeviceAlignment, findNearestLineDropTarget } = handlers({
    selectedLineEditorDevices: { value: [{ id: 'drag', pos_x: 5 }, { id: 'a', pos_x: 4.5 }] },
    selectedLineEditorCarts: { value: [{ id: 'b', pos_x: 5.5 }] },
    getLineDropTargets: () => [-2, 2].map(offsetZ => ({ item: { offsetZ } })),
    numberOrDefault: Number, linePreviewPercent: x => x * 10
  }, 'findLineDeviceAlignment', 'findNearestLineDropTarget')
  const bounds = { minX: 0, maxX: 10 }
  assert.deepEqual(findLineDeviceAlignment(new Set(['drag']), 5, bounds), { x: 4.5, left: 45 })
  assert.equal(findLineDeviceAlignment(new Set(['drag', 'a']), 5, bounds).x, 5.5)
  assert.equal(findLineDeviceAlignment(new Set(), 8, bounds), null)
  assert.equal(findNearestLineDropTarget({}, 0).item.offsetZ, -2)
})

test('a drag cannot edit a different line with the same lane ID', () => {
  let finished = 0
  const { handleLinePreviewDrag } = handlers({
    linePreviewDragState: { lineId: 'first', itemId: 'lane' },
    selectedLineEditor: { value: { id: 'second' } },
    finishLinePreviewDrag: () => finished++
  }, 'handleLinePreviewDrag')
  handleLinePreviewDrag({ clientX: 20 })
  assert.equal(finished, 1)
})

test('workshop placement clamps both axes and skips redundant layout updates within one grid cell', () => {
  let updates = 0
  const layout = { transform: { x: 0, z: 0 } }
  const { moveWorkshopMapLine } = handlers({
    workshopMapDragState: { lineId: 'L', clientX: 0, clientY: 0, startX: 0, startZ: 0,
      workshopWidth: 20, workshopDepth: 10, stageWidth: 200, stageHeight: 100 },
    lines: { value: [{ id: 'L' }] }, getLineLayout: () => layout,
    workshopLineRotatedBounds: () => ({ width: 4, depth: 4 }),
    roundLineLayoutValue: (v, step) => Math.round(v / step) * step,
    previewWorkshopMapLine: () => updates++
  }, 'workshopAxisPosition', 'moveWorkshopMapLine')
  for (const clientX of [10, 11, 100, 101]) moveWorkshopMapLine({ clientX, clientY: -100 })
  assert.deepEqual(layout.transform, { x: 8, z: -3 })
  assert.equal(updates, 2)
})

function previewFixture() {
  const timers = new Map(), events = []
  const inputs = {
    activeTab: { value: 'composer' }, arrangementView: { value: 'three' },
    adminPanelActive: true, adminPanelDisposed: false, chromeOnly: { value: false },
    composerPreviewRef: { value: {} }, composerVisible: { value: true },
    composerPreviewTimer: null, composerPreviewBuilding: false, composerPreviewQueued: false,
    composerPreviewSeq: 0, composerPreviewFailureCount: 0, composerRuntime: null,
    composerPreviewStatus: {}, composerPreviewErrors: {}, composerWorkshops: {}, models: {},
    stopComposerPreviewWatchdog() {}, disposeActiveComposerRuntime() {},
    nextTick: async () => {}, selectComposerDeviceFromPreview() {},
    setTimeout(fn, delay) { timers.set(fn, delay); return fn },
    clearTimeout(fn) { timers.delete(fn) },
    SceneRuntime: class {
      async start() { events.push('start'); throw Error('injected startup failure') }
      dispose() { events.push('dispose') }
    }
  }
  return { timers, inputs, events, ...handlers(inputs,
    'scheduleComposerPreview', 'renderComposerPreview', 'disposeComposerPreview') }
}

test('a fresh preview replaces the failure retry; leaving cancels all scheduled work', async () => {
  const f = previewFixture()
  await f.renderComposerPreview()
  assert.deepEqual(f.events, ['start', 'dispose'])
  assert.deepEqual([...f.timers.values()], [500])
  f.scheduleComposerPreview(20)
  assert.deepEqual([...f.timers.values()], [20])
  f.disposeComposerPreview()
  assert.equal(f.timers.size, 0)
})

test('hiding the embedded host before the timer fires prevents a background WebGL startup', async () => {
  const f = previewFixture()
  f.scheduleComposerPreview()
  f.inputs.chromeOnly.value = true
  const [fire] = f.timers.keys()
  fire()
  await Promise.resolve()
  assert.deepEqual(f.events, [])
})

test('a late disassembly selection cannot dispose the newly opened workbench', async () => {
  const scope = effectScope(), events = []
  let resolveSelection
  const pending = new Promise(resolve => { resolveSelection = resolve })
  const activeTab = ref('points')
  const inputs = {
    activeTab, watch, nextTick, modelPlacementMenuRef: ref(null),
    visitedPlatformSubpages: ref(null), platformSubpage: ref(''), cancelLineDeviceDrag() {},
    manualDisassemblyPage: { ensureSelection: () => pending }, ensureComposerSelection() {},
    composerDraft: { id: 1 }, selectedComposerDeviceId: ref(1), startComposerPreviewWatchdog() {},
    scheduleComposerPreview() { events.push('preview') }, disposeModelPreview() {},
    disposeComposerPreview() { events.push('disposed') }
  }
  const watcher = script.slice(script.indexOf('watch(activeTab, async'), script.indexOf('watch(isPointMappingWorkspace'))
  try {
    scope.run(() => new Function(...Object.keys(inputs), watcher)(...Object.values(inputs)))
    activeTab.value = 'disassembly-layout'
    await nextTick()
    activeTab.value = 'composer'
    await nextTick()
    await nextTick()
    assert.deepEqual(events, ['preview'])
    resolveSelection()
    await nextTick()
    assert.deepEqual(events, ['preview'])
  } finally {
    scope.stop()
  }
})
