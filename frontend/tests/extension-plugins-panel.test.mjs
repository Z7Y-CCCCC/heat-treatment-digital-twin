import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRenderer, h, nextTick } from 'vue'
import { parse, compileScript } from 'vue/compiler-sfc'
import { adminSubpages } from '../../shared/adminPages.mjs'
import { normalizePagePermissions } from '../../shared/pagePermissions.mjs'
import { adminSession } from '../src/runtime/adminSession.js'
import { createExtensionPluginBridge, resolveExtensionPluginErrorMessage } from '../src/runtime/extensionPluginBridge.js'
import { installBrowser, settle } from './helpers.mjs'

test('settings.plugins is registered under settings and inherits legacy settings.runtime grants', () => {
  const settingsPages = adminSubpages('settings')
  const plugins = settingsPages.find(page => page.key === 'plugins')
  assert.ok(plugins)
  assert.equal(plugins.label, '扩展插件')
  assert.equal(plugins.permissionKey, 'settings.plugins')
  const migrated = normalizePagePermissions({ 'settings.runtime': { view: true, edit: true } })
  assert.deepEqual(migrated['settings.plugins'], { view: true, edit: true })
  const denied = normalizePagePermissions({ 'settings.runtime': { view: true, edit: true }, 'settings.plugins': { view: false, edit: false } })
  assert.deepEqual(denied['settings.plugins'], { view: false, edit: false })
})

test('extensionPluginBridge handles catalog, install, status, pause/resume/cancel, and safe failure codes', async () => {
  const posted = []
  let listener = null
  const bridge = createExtensionPluginBridge({
    post: msg => {
      posted.push(msg)
      queueMicrotask(() => {
        if (msg.mode === 'catalog') {
          listener?.({ data: { type: 'extension_plugin_result', requestId: msg.requestId, success: true, plugins: [{ id: 'collector', installed: true }, { id: 'screen-cast', installed: false }] } })
        } else if (msg.mode === 'install') {
          listener?.({ data: { type: 'extension_plugin_result', requestId: msg.requestId, success: true, accepted: true, pluginId: msg.pluginId, operationId: 'a'.repeat(32) } })
        } else if (msg.mode === 'pause') {
          listener?.({ data: { type: 'extension_plugin_result', requestId: msg.requestId, success: true, pluginId: msg.pluginId, action: 'install', state: 'paused', progress: 45, stage: '已暂停', canPause: false, canCancel: true } })
        } else {
          listener?.({ data: { type: 'extension_plugin_result', requestId: msg.requestId, success: false, code: 'SCREEN_CAST_PACKAGE_NOT_FOUND' } })
        }
      })
    },
    listen: fn => { listener = fn },
    unlisten: () => { listener = null }
  })

  const catalog = await bridge.listCatalog()
  assert.equal(catalog.plugins.length, 2)
  assert.equal(catalog.plugins[1].id, 'screen-cast')

  const started = await bridge.installPlugin('screen-cast')
  assert.equal(started.accepted, true)
  assert.equal(started.operationId, 'a'.repeat(32))

  const paused = await bridge.pauseOperation('screen-cast', 'a'.repeat(32))
  assert.equal(paused.state, 'paused')
  assert.equal(paused.progress, 45)

  await assert.rejects(() => bridge.uninstallPlugin('screen-cast'), err => err.code === 'SCREEN_CAST_PACKAGE_NOT_FOUND')
  assert.match(resolveExtensionPluginErrorMessage('SCREEN_CAST_PACKAGE_NOT_FOUND'), /电视投屏插件包/)
  bridge.dispose()
})

test('ExtensionPluginsPanel renders both plugins, installs screen-cast with live progress, and notifies cast refresh', async t => {
  const env = installBrowser(t)
  const previous = { ...adminSession }
  Object.assign(adminSession, {
    authenticated: true,
    displayAuthenticated: true,
    user: { id: 'owner', role: 'owner' },
    pagePermissions: normalizePagePermissions(undefined, { owner: true })
  })
  t.after(() => Object.assign(adminSession, previous))

  const sourceUrl = new URL('../src/views/admin/components/ExtensionPluginsPanel.vue', import.meta.url)
  const { descriptor } = parse(await readFile(sourceUrl, 'utf8'))
  let compiled = compileScript(descriptor, {
    id: 'extension-plugins-panel-test',
    inlineTemplate: true,
    templateOptions: { compilerOptions: { hoistStatic: false } }
  }).content
  for (const match of [...compiled.matchAll(/from\s+(['"])([^'"]+)\1/g)]) {
    const spec = match[2]
    const resolved = spec.endsWith('.vue')
      ? 'data:text/javascript,export default { name: "StubDialog", render: () => null }'
      : spec.startsWith('.') ? new URL(spec, sourceUrl).href : import.meta.resolve(spec)
    compiled = compiled.replace(match[0], `from ${JSON.stringify(resolved)}`)
  }
  const { default: Panel } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`)

  let castInstalled = false
  let pollStep = 0
  const castChanged = []
  const fakeBridge = {
    native: true,
    async listCatalog() {
      return {
        success: true,
        plugins: [
          { id: 'collector', installed: true, running: true, version: '2.3.6', sizeBytes: 350 * 1024 * 1024, sourceAvailable: true, packageState: 'verified', packageKind: 'zip', packageFileName: 'collector-plugin.zip', packageFileCount: 438, requiresAdmin: true },
          { id: 'screen-cast', installed: castInstalled, running: castInstalled, version: '8.1.3', sizeBytes: 158 * 1024 * 1024, sourceAvailable: true, packageState: 'verified', packageKind: 'zip', packageFileName: 'screen-cast-plugin.zip', packageFileCount: 12, requiresAdmin: false }
        ]
      }
    },
    async installPlugin(pluginId) {
      assert.equal(pluginId, 'screen-cast')
      pollStep = 0
      return { success: true, accepted: true, pluginId, operationId: 'b'.repeat(32) }
    },
    async getOperationStatus() {
      pollStep++
      if (pollStep === 1) return { success: true, action: 'install', state: 'running', progress: 55, stage: '正在安装投屏组件…', canPause: true, canCancel: true }
      castInstalled = true
      return { success: true, action: 'install', state: 'completed', progress: 100, stage: '局域网电视投屏插件安装完成，可立即使用', canPause: false, canCancel: false }
    },
    dispose() {}
  }

  const node = (type, text = '') => ({ type, text, children: [], props: {}, parent: null, style: {} })
  const all = root => [root, ...root.children.flatMap(all)]
  const textOf = root => root.type === '#comment' ? '' : (root.text || '') + root.children.map(textOf).join('')
  const renderer = createRenderer({
    createElement: type => node(type),
    createText: text => node('#text', text),
    createComment: text => node('#comment', text),
    setText: (el, text) => { el.text = text },
    setElementText: (el, text) => { el.text = text; el.children = [] },
    patchProp: (el, key, _prev, val) => { el.props[key] = val },
    parentNode: el => el.parent,
    nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] || null,
    insert(el, parent, anchor) {
      if (el.parent) el.parent.children = el.parent.children.filter(c => c !== el)
      el.parent = parent
      const idx = parent.children.indexOf(anchor)
      if (idx < 0) parent.children.push(el); else parent.children.splice(idx, 0, el)
    },
    remove(el) {
      if (el.parent) el.parent.children = el.parent.children.filter(c => c !== el)
      el.parent = null
    }
  })

  const root = node('root')
  t.after(() => renderer.render(null, root))
  renderer.render(h(Panel, {
    confirm: async () => true,
    bridge: fakeBridge,
    onCastChanged: action => castChanged.push(action)
  }), root)
  await settle()
  await nextTick()

  const cards = all(root).filter(el => el.type === 'article')
  assert.equal(cards.length, 2)
  assert.match(textOf(root), /已安装 1 \/ 2/)
  assert.match(textOf(root), /已识别离线包（ZIP） · 校验通过/)

  const screenCastCard = cards.find(card => card.props['data-plugin-id'] === 'screen-cast')
  assert.match(textOf(screenCastCard), /安装后将显示/)
  assert.match(textOf(screenCastCard), /系统与扩展 → 运行与画质（局域网电视投屏）/)
  assert.match(textOf(screenCastCard), /大屏右上角账户菜单 → 投屏/)
  const installBtn = all(screenCastCard).find(el => el.type === 'button' && textOf(el).trim() === '安装插件')
  assert.ok(installBtn)
  await installBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 600))
  await settle()
  await nextTick()

  assert.deepEqual(castChanged, ['install'])
  assert.match(textOf(root), /已安装 2 \/ 2/)
  assert.match(textOf(screenCastCard), /已安装 · 就绪/)
  assert.match(textOf(screenCastCard), /已启用入口/)
  assert.match(textOf(root), /已在「系统与扩展 → 运行与画质」、大屏右上角账户菜单及「现场操作中心」显示投屏功能/)
  const closeBtn = all(screenCastCard).find(el => el.type === 'button' && el.props['aria-label'] === '关闭提示')
  assert.ok(closeBtn, 'completed progress card uses a compact top-right close button')
  assert.equal(all(screenCastCard).some(el => el.type === 'button' && textOf(el).trim() === '收起'), false)
  closeBtn.props.onClick()
  await nextTick()
  assert.equal(all(screenCastCard).some(el => el.props['aria-label'] === '关闭提示'), false)
  assert.ok(env)
})

test('AdminPanel wires ExtensionPluginsPanel, hides redundant engine banner, and hides cast UI until screen-cast plugin is installed', async () => {
  const panel = await readFile(new URL('../src/views/AdminPanel.vue', import.meta.url), 'utf8')
  const dock = await readFile(new URL('../src/views/DashboardAccountDock.vue', import.meta.url), 'utf8')
  const customerOps = await readFile(new URL('../src/views/CustomerOperations.vue', import.meta.url), 'utf8')
  const factoryCollection = await readFile(new URL('../src/views/admin/components/FactoryCollectionSettings.vue', import.meta.url), 'utf8')
  assert.match(panel, /<ExtensionPluginsPanel[\s\S]*v-if="settingsSubpage === 'plugins'"/)
  assert.match(panel, /<section v-if="canAdminPage\('settings\.runtime'\) && \(castState\.ffmpegAvailable \|\| castState\.casting\)" class="cast-device-panel">/)
  assert.doesNotMatch(panel, /npm run prepare:ffmpeg/)
  assert.match(dock, /v-if="canCast && castPluginInstalled"/)
  assert.match(customerOps, /v-if="canCast && Boolean\(castStatus\) && \(castStatus\.ffmpegAvailable !== false \|\| castStatus\.casting\)"/)
  assert.match(factoryCollection, /<section v-if="pluginInstalled" class="factory-collection-settings"/)
  assert.match(panel, /v-sliding-pill class="secondary-page-nav"/)
  assert.match(panel, /v-sliding-pill class="workshop-step-nav"/)
  assert.match(panel, /class="motion-workspace-modes" v-sliding-pill/)
  assert.match(panel, /<UnsavedChangesBar/)
  assert.match(panel, /<UsersAndSecuritySettings/)
  assert.doesNotMatch(panel, /DataCenterCollectorStrip/)
  assert.match(panel, /class="nav-collapse-btn"[\s\S]*:aria-expanded="!isAdminNavCollapsed"[\s\S]*<svg viewBox="0 0 24 24"><path d="m14 6-6 6 6 6" \/><\/svg>/)
})

test('PluginUninstallDialog defaults to preserving all plugin data and exposes explicit cleanup checkboxes', async () => {
  const dialog = await readFile(new URL('../src/views/admin/components/PluginUninstallDialog.vue', import.meta.url), 'utf8')
  assert.match(dialog, /keepAllData:\s*true/)
  assert.match(dialog, /保留插件配置与数据（推荐）/)
  assert.match(dialog, /removeLocalConfig/)
  assert.match(dialog, /clearHistory/)
  assert.match(dialog, /clearPointConfig/)
  assert.match(dialog, /clearCastHistory/)
})

test('designerWorkspaceMode normalizes and persists standard/advanced tiers safely', async () => {
  const { readDesignerEditTier, saveDesignerEditTier, DESIGNER_EDIT_TIER_KEY } = await import('../src/runtime/designerWorkspaceMode.js')
  const map = new Map()
  const storage = { getItem: k => map.get(k), setItem: (k, v) => map.set(k, v) }
  assert.equal(readDesignerEditTier(storage), 'advanced')
  assert.equal(saveDesignerEditTier('standard', storage), 'standard')
  assert.equal(map.get(DESIGNER_EDIT_TIER_KEY), 'standard')
  assert.equal(readDesignerEditTier(storage), 'standard')
  assert.equal(saveDesignerEditTier('unknown', storage), 'advanced')
})
