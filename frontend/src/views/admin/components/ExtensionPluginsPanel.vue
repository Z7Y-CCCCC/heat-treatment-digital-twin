<script setup>
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { adminApi } from '../../../config/factoryConfig.js'
import {
  canAdminPage,
  createAdminSessionHandoffTicket,
  exchangeAdminSessionHandoffTicket,
  refreshAdminSession,
  setAdminSessionTransition
} from '../../../runtime/adminSession.js'
import {
  createBrowserExtensionPluginBridge,
  resolveExtensionPluginErrorMessage
} from '../../../runtime/extensionPluginBridge.js'
import PluginUninstallDialog from './PluginUninstallDialog.vue'

const props = defineProps({
  confirm: { type: Function, required: true },
  bridge: { type: Object, default: null },
  getCollectorStatus: { type: Function, default: null },
  getCastStatus: { type: Function, default: null }
})
const emit = defineEmits(['open-collector', 'open-cast', 'cast-changed', 'collector-changed'])

const PLUGIN_CATALOG_META = Object.freeze([
  {
    id: 'collector',
    name: '现场 PLC 采集插件',
    category: '数据采集 · 后台服务',
    summary: '独立后台服务，直连车间西门子、三菱、欧姆龙、Modbus 与 OPC-UA 设备并持续落库，关闭大屏后仍不间断采集。',
    unlocks: ['数据与采集 → 采集与来源（现场采集）', '数据与采集 → 采集与来源（工厂采集开关）'],
    installedNotice: '已安装：已在「数据与采集 → 采集与来源」解锁现场采集模式与工厂采集开关。',
    uninstalledNotice: '已卸载：已自动隐藏现场采集模式与工厂采集开关，现场数据均已保留。',
    fallbackSizeText: '约 350 MB',
    actionLabel: '前往采集与来源',
    permissionPage: 'settings.data'
  },
  {
    id: 'screen-cast',
    name: '局域网电视投屏插件',
    category: '大屏展示 · 即装即用',
    summary: '内置视频编码器，可将实时 3D 大屏画面无线推送到同一局域网内支持 DLNA / 多屏互动的电视，无需重启大屏。',
    unlocks: ['系统与扩展 → 运行与画质（局域网电视投屏）', '大屏右上角账户菜单 → 投屏', '现场操作中心 → 启动与投屏'],
    installedNotice: '已安装：已在「系统与扩展 → 运行与画质」、大屏右上角账户菜单及「现场操作中心」显示投屏功能。',
    uninstalledNotice: '已卸载：已自动隐藏后台与大屏中的全部投屏入口与面板。',
    fallbackSizeText: '约 158 MB',
    actionLabel: '前往运行与画质',
    permissionPage: 'settings.runtime'
  }
])

const bridge = props.bridge || createBrowserExtensionPluginBridge()
const loading = ref(false)
const openingFolder = ref(false)
const loadError = ref('')
const globalNotice = ref('')
const pendingUninstallPlugin = ref(null)
const catalogMap = reactive({
  collector: { installed: false, running: false, version: '', sizeBytes: 0, sourceAvailable: false, sourceSizeBytes: 0, packageState: 'missing', packageKind: '', packageFileName: '', packageFileCount: 0, packageError: '', requiresAdmin: true },
  'screen-cast': { installed: false, running: false, version: '', sizeBytes: 0, sourceAvailable: false, sourceSizeBytes: 0, packageState: 'missing', packageKind: '', packageFileName: '', packageFileCount: 0, packageError: '', requiresAdmin: false }
})
const operations = reactive({})
const pollTimers = new Map()
let disposed = false
let sessionTransitionHeld = false

function holdSessionTransition() {
  if (sessionTransitionHeld) return
  sessionTransitionHeld = true
  setAdminSessionTransition(true)
}
function releaseSessionTransition() {
  if (!sessionTransitionHeld) return
  sessionTransitionHeld = false
  setAdminSessionTransition(false)
}

function formatBytes(bytes, fallback) {
  const num = Number(bytes)
  if (!Number.isFinite(num) || num <= 0) return fallback
  const mb = num / (1024 * 1024)
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`
  return `${Math.round(mb)} MB`
}

const plugins = computed(() => PLUGIN_CATALOG_META.map(meta => {
  const live = catalogMap[meta.id] || {}
  const op = operations[meta.id] || null
  const installed = Boolean(live.installed)
  const running = Boolean(live.running)
  const busy = Boolean(op && ['running', 'paused'].includes(op.state))
  const canEdit = canAdminPage(meta.permissionPage, 'edit') || canAdminPage('settings.plugins', 'edit')
  const packageState = live.packageState || (live.sourceAvailable ? 'verified' : 'missing')
  const packageKindLabel = live.packageKind === 'zip' ? 'ZIP' : live.packageKind === 'directory' ? '目录' : ''
  const packageMetaTitle = [
    live.packageFileName ? `文件：${live.packageFileName}` : '',
    live.packageFileCount > 0 ? `共 ${live.packageFileCount} 个校验文件` : ''
  ].filter(Boolean).join(' · ')
  return {
    ...meta,
    installed,
    running,
    version: String(live.version || live.sourceVersion || '').replace(/^v/i, ''),
    sizeText: formatBytes(installed ? live.sizeBytes : (live.sourceSizeBytes || live.sizeBytes), meta.fallbackSizeText),
    sourceAvailable: packageState === 'verified',
    packageState,
    packageKindLabel,
    packageFileName: live.packageFileName || '',
    packageFileCount: Number(live.packageFileCount) || 0,
    packageMetaTitle,
    packageError: live.packageError || '',
    canEdit,
    busy,
    op
  }
}))

const installedCount = computed(() => plugins.value.filter(item => item.installed).length)
const anyBusy = computed(() => plugins.value.some(item => item.busy))

function stopPolling(pluginId) {
  const timer = pollTimers.get(pluginId)
  if (timer) {
    clearTimeout(timer)
    pollTimers.delete(pluginId)
  }
}

async function refreshCatalog() {
  if (disposed || loading.value) return
  loading.value = true
  loadError.value = ''
  try {
    const tasks = []
    if (bridge.native) {
      tasks.push(
        bridge.listCatalog().then(res => {
          for (const item of res?.plugins || []) {
            if (item?.id && catalogMap[item.id]) {
              Object.assign(catalogMap[item.id], item)
            }
          }
        })
      )
    } else {
      const readCollector = props.getCollectorStatus || (() => adminApi.getCollectorStatus())
      const readCast = props.getCastStatus || (() => adminApi.getCastDevices())
      tasks.push(
        readCollector().then(status => {
          if (!status || status.error) return
          const installed = status.pluginInstalled !== false
          catalogMap.collector.installed = installed
          catalogMap.collector.running = installed && status.process?.status === 'running'
        }).catch(() => {}),
        readCast().then(status => {
          if (!status || status.error) return
          const installed = status.cast?.ffmpegAvailable === true
          catalogMap['screen-cast'].installed = installed
          catalogMap['screen-cast'].running = installed
          if (status.cast?.ffmpegVersion) catalogMap['screen-cast'].version = status.cast.ffmpegVersion
        }).catch(() => {})
      )
    }
    await Promise.all(tasks)
  } catch (error) {
    if (!disposed) loadError.value = error?.message || '读取扩展插件状态失败'
  } finally {
    if (!disposed) loading.value = false
  }
}

async function pollOperation(pluginId, operationId, action, handoffToken = '', uninstallOptions = null) {
  const finishFailure = (stageText, code) => {
    stopPolling(pluginId)
    if (pluginId === 'collector') releaseSessionTransition()
    const detail = resolveExtensionPluginErrorMessage(code)
    operations[pluginId] = {
      operationId,
      action,
      state: 'failed',
      progress: 0,
      stage: stageText || detail,
      detail: code?.endsWith('CANCELLED') ? '' : detail,
      canPause: false,
      canCancel: false
    }
    void refreshCatalog()
  }

  const step = async () => {
    if (disposed) {
      stopPolling(pluginId)
      if (pluginId === 'collector') releaseSessionTransition()
      return
    }
    try {
      const status = await bridge.getOperationStatus(pluginId, operationId)
      if (disposed) return
      if (status.state === 'completed') {
        stopPolling(pluginId)
        const cleanedLabels = []
        if (pluginId === 'collector') {
          let handoffCompleted = false
          if (handoffToken) {
            for (let attempt = 0; attempt < 10 && !disposed; attempt++) {
              try {
                await exchangeAdminSessionHandoffTicket(handoffToken)
                handoffCompleted = true
                break
              } catch {
                await new Promise(resolve => setTimeout(resolve, 600))
              }
            }
          }
          if (!handoffCompleted && !disposed) {
            await refreshAdminSession().catch(() => {})
          }
          releaseSessionTransition()
          if (disposed) return
          if (action === 'uninstall' && uninstallOptions) {
            if (uninstallOptions.removeLocalConfig) cleanedLabels.push('本机服务配置与缓存')
            if (uninstallOptions.clearHistory || uninstallOptions.clearPointConfig) {
              try {
                await adminApi.clearCollectorData({
                  clearHistory: Boolean(uninstallOptions.clearHistory),
                  clearPointConfig: Boolean(uninstallOptions.clearPointConfig)
                })
                if (uninstallOptions.clearHistory) cleanedLabels.push('采集历史与报警记录')
                if (uninstallOptions.clearPointConfig) cleanedLabels.push('设备 PLC 点位映射')
              } catch (cleanupErr) {
                loadError.value = cleanupErr?.message || '插件已卸载，但数据库清理未能完成，请重试。'
              }
            }
          }
          emit('collector-changed', action)
        } else if (pluginId === 'screen-cast') {
          if (action === 'uninstall' && uninstallOptions?.clearCastHistory) {
            try {
              await adminApi.clearCastData()
              cleanedLabels.push('已记住的电视设备列表')
            } catch (cleanupErr) {
              loadError.value = cleanupErr?.message || '插件已卸载，但投屏记录清理未能完成。'
            }
          }
          emit('cast-changed', action)
        }
        const meta = PLUGIN_CATALOG_META.find(item => item.id === pluginId)
        const baseCompletedText = action === 'uninstall'
          ? (meta?.uninstalledNotice || status.stage || '插件已卸载')
          : (meta?.installedNotice || status.stage || '插件安装完成')
        const completedText = action === 'uninstall' && cleanedLabels.length
          ? `已卸载：已隐藏对应功能入口，并同步清理了${cleanedLabels.join('、')}。`
          : baseCompletedText
        operations[pluginId] = {
          operationId,
          action,
          state: 'completed',
          progress: 100,
          stage: completedText,
          detail: '',
          canPause: false,
          canCancel: false
        }
        globalNotice.value = completedText
        await refreshCatalog()
        return
      }
      if (status.state === 'failed') {
        finishFailure(status.stage, status.code)
        return
      }
      operations[pluginId] = {
        operationId,
        action: status.action || action,
        state: status.state,
        progress: status.progress,
        stage: status.stage || (action === 'uninstall' ? '正在卸载…' : '正在安装…'),
        detail: '',
        canPause: status.canPause,
        canCancel: status.canCancel
      }
      pollTimers.set(pluginId, setTimeout(step, 450))
    } catch (error) {
      if (disposed) return
      finishFailure('', error?.code)
    }
  }
  await step()
}

function requestUninstall(plugin) {
  if (disposed || anyBusy.value || !plugin.canEdit) return
  pendingUninstallPlugin.value = plugin
}

async function confirmPluginUninstall(uninstallOptions) {
  const plugin = pendingUninstallPlugin.value
  pendingUninstallPlugin.value = null
  if (!plugin || disposed) return
  await startPluginOperation(plugin, 'uninstall', uninstallOptions)
}

async function startPluginOperation(plugin, action, uninstallOptions = null) {
  if (disposed || anyBusy.value || !plugin.canEdit) return
  globalNotice.value = ''
  loadError.value = ''

  let handoffToken = ''
  if (plugin.id === 'collector') {
    holdSessionTransition()
    try {
      const ticket = await createAdminSessionHandoffTicket()
      handoffToken = ticket?.token || ''
    } catch {
      handoffToken = ''
    }
  }

  operations[plugin.id] = {
    operationId: '',
    action,
    state: 'running',
    progress: 8,
    stage: action === 'uninstall' ? `正在准备卸载${plugin.name}…` : `正在校验本地${plugin.name}安装包…`,
    detail: '',
    canPause: false,
    canCancel: false
  }

  try {
    const response = action === 'uninstall'
      ? await bridge.uninstallPlugin(plugin.id, { removeLocalConfig: Boolean(uninstallOptions?.removeLocalConfig) })
      : await bridge.installPlugin(plugin.id)
    if (disposed) {
      if (plugin.id === 'collector') releaseSessionTransition()
      return
    }
    if (!response?.accepted || !response?.operationId) {
      throw Object.assign(new Error('未能启动插件操作'), { code: 'PLUGIN_OPERATION_FAILED' })
    }
    operations[plugin.id].operationId = response.operationId
    await pollOperation(plugin.id, response.operationId, action, handoffToken, uninstallOptions)
  } catch (error) {
    if (plugin.id === 'collector') releaseSessionTransition()
    if (disposed) return
    const detail = error?.message || resolveExtensionPluginErrorMessage(error?.code)
    operations[plugin.id] = {
      operationId: '',
      action,
      state: 'failed',
      progress: 0,
      stage: action === 'uninstall' ? '卸载未能启动' : '安装未能启动',
      detail,
      canPause: false,
      canCancel: false
    }
  }
}

async function controlPluginOperation(plugin, mode) {
  const op = operations[plugin.id]
  if (!op?.operationId || !['running', 'paused'].includes(op.state)) return
  try {
    const next = mode === 'pause'
      ? await bridge.pauseOperation(plugin.id, op.operationId)
      : mode === 'resume'
        ? await bridge.resumeOperation(plugin.id, op.operationId)
        : await bridge.cancelOperation(plugin.id, op.operationId)
    if (!disposed && next && operations[plugin.id]) {
      Object.assign(operations[plugin.id], {
        state: next.state,
        progress: next.progress,
        stage: next.stage,
        canPause: next.canPause,
        canCancel: next.canCancel
      })
    }
  } catch (error) {
    if (!disposed && operations[plugin.id]) {
      operations[plugin.id].detail = error?.message || resolveExtensionPluginErrorMessage(error?.code)
    }
  }
}

function dismissOperation(pluginId) {
  if (operations[pluginId] && !['running', 'paused'].includes(operations[pluginId].state)) {
    delete operations[pluginId]
  }
}

async function openPluginsFolder() {
  if (!bridge.native || openingFolder.value) return
  openingFolder.value = true
  loadError.value = ''
  try {
    await bridge.openPluginsFolder()
  } catch (error) {
    if (!disposed) loadError.value = error?.message || resolveExtensionPluginErrorMessage(error?.code)
  } finally {
    if (!disposed) openingFolder.value = false
  }
}

function handleAutoRefresh() {
  if (disposed || anyBusy.value || loading.value) return
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
  void refreshCatalog()
}

onMounted(() => {
  void refreshCatalog()
  if (typeof window !== 'undefined') window.addEventListener('focus', handleAutoRefresh)
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', handleAutoRefresh)
})

onUnmounted(() => {
  disposed = true
  if (typeof window !== 'undefined') window.removeEventListener('focus', handleAutoRefresh)
  if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', handleAutoRefresh)
  for (const pluginId of [...pollTimers.keys()]) stopPolling(pluginId)
  releaseSessionTransition()
  if (!props.bridge) bridge.dispose()
})
</script>

<template>
  <section class="extension-plugins-panel" aria-label="扩展插件管理">
    <header class="ep-header">
      <div>
        <div class="ep-title-row">
          <h3>扩展插件</h3>
          <span class="ep-count-badge">已安装 {{ installedCount }} / {{ plugins.length }}</span>
        </div>
        <p class="ep-subtitle">将统一规范的插件 <code>.zip</code> 拖入 <code>plugins</code> 目录后切回窗口即可自动识别与校验；支持后台安装、暂停、取消与随时卸载。</p>
      </div>
      <div class="ep-header-actions">
        <button v-if="bridge.native" type="button" class="ep-refresh-btn" :disabled="openingFolder || anyBusy" @click="openPluginsFolder">
          {{ openingFolder ? '正在打开…' : '打开插件目录' }}
        </button>
        <button type="button" class="ep-refresh-btn" :disabled="loading || anyBusy" @click="refreshCatalog">
          {{ loading ? '校验中…' : '刷新检测' }}
        </button>
      </div>
    </header>

    <p v-if="loadError" class="ep-banner ep-banner-error" role="alert">{{ loadError }}</p>
    <p v-else-if="globalNotice" class="ep-banner ep-banner-ok" role="status">{{ globalNotice }}</p>
    <p v-if="!bridge.native" class="ep-banner ep-banner-info" role="status">
      当前为浏览器访问模式，仅展示已检测到的插件状态；安装或卸载请在现场电脑桌面客户端中操作。
    </p>

    <div class="ep-grid">
      <article
        v-for="plugin in plugins"
        :key="plugin.id"
        class="ep-card"
        :class="{ 'is-installed': plugin.installed, 'is-busy': plugin.busy }"
        :data-plugin-id="plugin.id"
      >
        <div class="ep-card-top">
          <div class="ep-card-icon" :class="`icon-${plugin.id}`" aria-hidden="true">
            <svg v-if="plugin.id === 'collector'" viewBox="0 0 24 24">
              <rect x="4" y="4" width="16" height="6" rx="2" />
              <rect x="4" y="14" width="16" height="6" rx="2" />
              <circle cx="8" cy="7" r="1" fill="currentColor" />
              <circle cx="8" cy="17" r="1" fill="currentColor" />
            </svg>
            <svg v-else viewBox="0 0 24 24">
              <rect x="2.5" y="4.5" width="19" height="12.5" rx="2" />
              <path d="M8 20.5h8M12 17v3.5" />
            </svg>
          </div>
          <div class="ep-card-heading">
            <div class="ep-card-name-row">
              <strong>{{ plugin.name }}</strong>
              <span
                class="ep-status-pill"
                :class="plugin.installed ? (plugin.running ? 'is-running' : 'is-installed') : 'is-uninstalled'"
              >
                <i aria-hidden="true"></i>
                {{ plugin.installed ? (plugin.id === 'collector' ? (plugin.running ? '已安装 · 运行中' : '已安装') : '已安装 · 就绪') : '未安装' }}
              </span>
            </div>
            <div class="ep-card-meta">
              <span>{{ plugin.category }}</span>
              <span>{{ plugin.sizeText }}</span>
              <span v-if="plugin.version">v{{ plugin.version }}</span>
            </div>
          </div>
        </div>

        <p class="ep-card-desc">{{ plugin.summary }}</p>

        <div class="ep-unlocks" aria-label="安装后显示的功能入口">
          <span class="ep-unlocks-label">{{ plugin.installed ? '已启用入口' : '安装后将显示' }}</span>
          <div class="ep-unlocks-chips">
            <span v-for="entry in plugin.unlocks" :key="entry" class="ep-unlock-chip">{{ entry }}</span>
          </div>
        </div>

        <div v-if="plugin.op" class="ep-progress-box" :class="`state-${plugin.op.state}`" role="status" aria-live="polite">
          <div class="ep-progress-head">
            <span class="ep-progress-stage">{{ plugin.op.stage }}</span>
            <div class="ep-progress-right">
              <strong class="ep-progress-pct">
                {{ plugin.op.state === 'failed' ? '未完成' : plugin.op.state === 'completed' ? '完成' : plugin.op.state === 'paused' ? `已暂停 ${plugin.op.progress}%` : `${plugin.op.progress}%` }}
              </strong>
              <button
                v-if="['completed', 'failed'].includes(plugin.op.state)"
                type="button"
                class="ep-progress-close"
                aria-label="关闭提示"
                title="关闭"
                @click="dismissOperation(plugin.id)"
              >×</button>
            </div>
          </div>
          <div class="ep-progress-track" role="progressbar" :aria-valuenow="plugin.op.progress" aria-valuemin="0" aria-valuemax="100">
            <div class="ep-progress-fill" :class="{ paused: plugin.op.state === 'paused', failed: plugin.op.state === 'failed', done: plugin.op.state === 'completed' }" :style="{ width: `${plugin.op.state === 'failed' ? 100 : Math.max(4, plugin.op.progress)}%` }"></div>
          </div>
          <p v-if="plugin.op.detail" class="ep-progress-detail">{{ plugin.op.detail }}</p>
          <div v-if="['running', 'paused'].includes(plugin.op.state) && (plugin.op.canPause || plugin.op.state === 'paused' || plugin.op.canCancel)" class="ep-progress-controls">
            <button v-if="plugin.op.state === 'running' && plugin.op.canPause" type="button" class="ep-mini-btn" @click="controlPluginOperation(plugin, 'pause')">暂停</button>
            <button v-if="plugin.op.state === 'paused'" type="button" class="ep-mini-btn is-primary" @click="controlPluginOperation(plugin, 'resume')">继续</button>
            <button v-if="['running', 'paused'].includes(plugin.op.state) && plugin.op.canCancel" type="button" class="ep-mini-btn is-danger" @click="controlPluginOperation(plugin, 'cancel')">取消</button>
          </div>
        </div>

        <footer class="ep-card-footer">
          <div
            class="ep-package-badge"
            :class="`pkg-${plugin.packageState === 'verified' ? 'verified' : plugin.packageState === 'invalid' ? 'invalid' : plugin.installed ? 'installed-only' : 'missing'}`"
            :title="plugin.packageError || plugin.packageMetaTitle"
          >
            <template v-if="plugin.packageState === 'verified'">
              <span class="ep-pkg-mark" aria-hidden="true">✓</span>
              <span>已识别离线包<template v-if="plugin.packageKindLabel">（{{ plugin.packageKindLabel }}）</template> · 校验通过</span>
            </template>
            <template v-else-if="plugin.packageState === 'invalid'">
              <span class="ep-pkg-mark" aria-hidden="true">!</span>
              <span>离线包校验未通过 · {{ plugin.packageError || '格式或清单不完整' }}</span>
            </template>
            <template v-else-if="plugin.installed">
              <span class="ep-pkg-mark" aria-hidden="true">✓</span>
              <span>已安装并就绪</span>
            </template>
            <template v-else>
              <span class="ep-pkg-mark" aria-hidden="true">○</span>
              <span>未检测到离线包 · 请将 .zip 拖入 plugins 目录</span>
            </template>
          </div>
          <div class="ep-card-actions">
            <button
              v-if="plugin.installed"
              type="button"
              class="ep-btn ep-btn-ghost"
              :disabled="anyBusy"
              @click="plugin.id === 'collector' ? emit('open-collector') : emit('open-cast')"
            >
              {{ plugin.actionLabel }}
            </button>
            <button
              v-if="plugin.installed"
              type="button"
              class="ep-btn ep-btn-danger"
              :disabled="anyBusy || !plugin.canEdit || !bridge.native"
              @click="requestUninstall(plugin)"
            >
              {{ plugin.busy && plugin.op?.action === 'uninstall' ? '卸载中…' : '卸载' }}
            </button>
            <button
              v-else
              type="button"
              class="ep-btn ep-btn-primary"
              :disabled="anyBusy || !plugin.canEdit || !bridge.native || !plugin.sourceAvailable"
              @click="startPluginOperation(plugin, 'install')"
            >
              {{ plugin.busy && plugin.op?.action === 'install' ? '安装中…' : '安装插件' }}
            </button>
          </div>
        </footer>
      </article>
    </div>

    <PluginUninstallDialog
      :open="Boolean(pendingUninstallPlugin)"
      :plugin="pendingUninstallPlugin"
      @cancel="pendingUninstallPlugin = null"
      @confirm="confirmPluginUninstall"
    />
  </section>
</template>

<style scoped>
.extension-plugins-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.ep-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 20px 22px;
  border: 1px solid #e4eaf2;
  border-radius: 16px;
  background: linear-gradient(180deg, #ffffff 0%, #fafcff 100%);
  box-shadow: 0 2px 10px rgba(32, 54, 86, 0.035);
}

.ep-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.ep-title-row h3 {
  margin: 0;
  font-size: calc(18px * var(--admin-font-scale, 1));
  font-weight: 700;
  color: #1c2738;
}

.ep-count-badge {
  padding: 3px 10px;
  border-radius: 999px;
  background: #edf4ff;
  color: #2563eb;
  font-size: calc(11px * var(--admin-font-scale, 1));
  font-weight: 600;
}

.ep-subtitle {
  margin: 6px 0 0;
  color: #6b7a90;
  font-size: calc(12.5px * var(--admin-font-scale, 1));
  line-height: 1.55;
}

.ep-subtitle code {
  padding: 1px 5px;
  border-radius: 5px;
  background: #edf2f8;
  color: #2d425d;
  font-size: 0.92em;
}

.ep-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.ep-refresh-btn {
  flex: none;
  padding: 8px 14px;
  border: 1px solid #d9e2ee;
  border-radius: 9px;
  background: #ffffff;
  color: #364963;
  font: inherit;
  font-size: calc(12px * var(--admin-font-scale, 1));
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease;
}

.ep-refresh-btn:hover:not(:disabled) {
  background: #f3f7fc;
  border-color: #b7c9e2;
  color: #1f4f9c;
}

.ep-refresh-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.ep-banner {
  margin: 0;
  padding: 11px 14px;
  border-radius: 11px;
  font-size: calc(12.5px * var(--admin-font-scale, 1));
  line-height: 1.55;
}

.ep-banner-error {
  background: #fff3f2;
  border: 1px solid #f7cbc8;
  color: #b42318;
}

.ep-banner-ok {
  background: #eefaf3;
  border: 1px solid #bce6ce;
  color: #0f7647;
}

.ep-banner-info {
  background: #f2f6fc;
  border: 1px solid #dce6f5;
  color: #48607e;
}

.ep-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
  gap: 16px;
}

.ep-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 20px;
  border: 1px solid #e3e9f2;
  border-radius: 16px;
  background: #ffffff;
  box-shadow: 0 2px 12px rgba(27, 47, 79, 0.035);
  transition: border-color 0.18s ease, box-shadow 0.18s ease;
}

.ep-card:hover {
  border-color: #cfdbe9;
  box-shadow: 0 6px 20px rgba(27, 47, 79, 0.06);
}

.ep-card.is-installed {
  border-color: #d6e4f7;
}

.ep-card-top {
  display: flex;
  align-items: flex-start;
  gap: 14px;
}

.ep-card-icon {
  flex: none;
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: 12px;
  background: #eff5ff;
  color: #2563eb;
}

.ep-card-icon.icon-screen-cast {
  background: #f1f6ff;
  color: #3b6fd8;
}

.ep-card-icon svg {
  width: 22px;
  height: 22px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.75;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.ep-card-heading {
  flex: 1;
  min-width: 0;
}

.ep-card-name-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.ep-card-name-row strong {
  font-size: calc(15.5px * var(--admin-font-scale, 1));
  font-weight: 700;
  color: #1d2838;
}

.ep-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: calc(11px * var(--admin-font-scale, 1));
  font-weight: 600;
}

.ep-status-pill i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.ep-status-pill.is-running {
  background: #eaf8f0;
  color: #0f7b4c;
}

.ep-status-pill.is-installed {
  background: #edf4ff;
  color: #2563eb;
}

.ep-status-pill.is-uninstalled {
  background: #f1f4f8;
  color: #6b7a90;
}

.ep-card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 5px;
  color: #7c8ba1;
  font-size: calc(11.5px * var(--admin-font-scale, 1));
}

.ep-card-meta span + span::before {
  content: '·';
  margin-right: 8px;
  color: #c2ccd9;
}

.ep-card-desc {
  margin: 0;
  color: #4f6078;
  font-size: calc(12.5px * var(--admin-font-scale, 1));
  line-height: 1.65;
}

.ep-unlocks {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 10px;
  background: #f7faff;
  border: 1px solid #e6eef8;
}

.ep-unlocks-label {
  color: #6a7d97;
  font-size: calc(11px * var(--admin-font-scale, 1));
  font-weight: 600;
}

.ep-unlocks-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.ep-unlock-chip {
  padding: 3px 9px;
  border-radius: 7px;
  background: #ffffff;
  border: 1px solid #dbe6f4;
  color: #2c4a73;
  font-size: calc(11.5px * var(--admin-font-scale, 1));
  font-weight: 500;
}

.ep-progress-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid #dce6f5;
  border-radius: 12px;
  background: #f7faff;
}

.ep-progress-box.state-failed {
  background: #fff5f5;
  border-color: #f4ccc9;
}

.ep-progress-box.state-completed {
  background: #f0fbf5;
  border-color: #c2ebd4;
}

.ep-progress-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  font-size: calc(12px * var(--admin-font-scale, 1));
}

.ep-progress-stage {
  flex: 1;
  min-width: 0;
  color: #2c3e55;
  font-weight: 500;
  line-height: 1.5;
}

.ep-progress-right {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.ep-progress-pct {
  flex: none;
  white-space: nowrap;
  color: #2563eb;
  font-variant-numeric: tabular-nums;
}

.ep-progress-close {
  flex: none;
  display: inline-grid;
  place-items: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #6b7d94;
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.ep-progress-close:hover {
  background: rgba(15, 23, 42, 0.08);
  color: #1e293b;
}

.ep-progress-box.state-failed .ep-progress-pct { color: #b42318; }
.ep-progress-box.state-completed .ep-progress-pct { color: #0f7b4c; }

.ep-progress-track {
  height: 7px;
  border-radius: 999px;
  background: #e3eaf4;
  overflow: hidden;
}

.ep-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #3b82f6, #2563eb);
  transition: width 0.28s cubic-bezier(0.22, 1, 0.36, 1);
}

.ep-progress-fill.paused { background: #d97706; }
.ep-progress-fill.failed { background: #dc2626; }
.ep-progress-fill.done { background: #16a34a; }

.ep-progress-detail {
  margin: 0;
  color: #a93026;
  font-size: calc(11.5px * var(--admin-font-scale, 1));
  line-height: 1.5;
}

.ep-progress-controls {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.ep-mini-btn {
  padding: 4px 10px;
  border: 1px solid #d5dfed;
  border-radius: 7px;
  background: #ffffff;
  color: #3a4d66;
  font: inherit;
  font-size: calc(11.5px * var(--admin-font-scale, 1));
  font-weight: 600;
  cursor: pointer;
}

.ep-mini-btn.is-primary {
  border-color: #2563eb;
  background: #2563eb;
  color: #ffffff;
}

.ep-mini-btn.is-danger {
  border-color: #f3c8c4;
  color: #b42318;
}

.ep-card-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: auto;
  padding-top: 12px;
  border-top: 1px solid #eff3f8;
  flex-wrap: wrap;
}

.ep-package-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: calc(11.5px * var(--admin-font-scale, 1));
  font-weight: 600;
  line-height: 1.4;
}

.ep-pkg-mark {
  flex: none;
  font-weight: 700;
}

.ep-package-badge.pkg-verified {
  background: #eaf8f0;
  color: #0f7b4c;
}

.ep-package-badge.pkg-installed-only {
  background: #edf4ff;
  color: #2457a6;
}

.ep-package-badge.pkg-invalid {
  background: #fff2f0;
  color: #b42318;
}

.ep-package-badge.pkg-missing {
  background: #f2f5f9;
  color: #6b7b92;
}

.ep-card-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ep-btn {
  padding: 8px 15px;
  border-radius: 9px;
  border: 1px solid transparent;
  font: inherit;
  font-size: calc(12.5px * var(--admin-font-scale, 1));
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease, opacity 0.16s ease;
}

.ep-btn:disabled {
  opacity: 0.48;
  cursor: default;
}

.ep-btn-primary {
  background: #2563eb;
  color: #ffffff;
  box-shadow: 0 2px 8px rgba(37, 99, 235, 0.22);
}

.ep-btn-primary:hover:not(:disabled) {
  background: #1d4ed8;
}

.ep-btn-ghost {
  background: #f3f7fc;
  border-color: #dce6f4;
  color: #2457a6;
}

.ep-btn-ghost:hover:not(:disabled) {
  background: #e7f0fc;
}

.ep-btn-danger {
  background: #ffffff;
  border-color: #f2ccc8;
  color: #b42318;
}

.ep-btn-danger:hover:not(:disabled) {
  background: #fff3f2;
  border-color: #e9a8a2;
}
</style>
