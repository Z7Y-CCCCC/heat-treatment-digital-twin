<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { adminApi } from '../../../config/factoryConfig.js'
import { canAdminPage, createAdminSessionHandoffTicket, exchangeAdminSessionHandoffTicket, refreshAdminSession, setAdminSessionTransition } from '../../../runtime/adminSession.js'
import { getFactoryScope, FACTORY_SCOPE_CHANGE_EVENT } from '../../../runtime/factoryScope.js'
import { createBrowserCollectorPluginInstallBridge, resolveCollectorInstallErrorMessage } from '../../../runtime/collectorPluginInstallBridge.js'
import { vSlidingPill } from '../../../directives/slidingPill.js'
const props = defineProps({
  confirm: { type: Function, required: true },
  alert: { type: Function, default: null },
  installCollectorPlugin: { type: Function, default: null },
  uninstallCollectorPlugin: { type: Function, default: null },
  pollCollectorInstallStatus: { type: Function, default: null },
  controlCollectorInstall: { type: Function, default: null }
})
const emit = defineEmits(['open-plugins'])
const data = ref(null), error = ref(''), actionError = ref(''), message = ref(''), busy = ref(false), installing = ref(false), detail = ref(false)
const pendingPlcSelection = ref(false)
const installProgress = ref(null)
const activeOperationId = ref('')
let timer, abort, installPollTimer, disposed = false, loading = false, generation = 0, sessionTransitionHeld = false
const installBridge = createBrowserCollectorPluginInstallBridge()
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
const PLUGIN_MISSING_TIP = '未安装采集插件，请先安装采集插件后再启用现场采集。'
const source = computed(() => data.value?.configuredMode)
const displayedSource = computed(() => (pendingPlcSelection.value && data.value?.pluginInstalled === false ? 'integrated_plc' : source.value))
const modeLabels = { external: '外部接口', integrated_plc: '现场采集', simulation: '模拟演示' }
const actual = computed(() => data.value?.factories?.[0]?.mode)
const devices = computed(() => data.value?.factories?.[0]?.devices || [])
const historyStorage = computed(() => data.value?.factories?.[0]?.historyStorage || null)
const eventStorage = computed(() => data.value?.factories?.[0]?.eventStorage || null)
const storageAlert = computed(() => {
  const parts = []
  if (historyStorage.value?.gap?.paused) parts.push(`历史写入已暂停（本次未入队 ${historyStorage.value.gap.samples || 0} 条）`)
  else if (historyStorage.value?.gap?.samples > 0) parts.push(`历史曾暂停（本次未入队 ${historyStorage.value.gap.samples} 条）`)
  if ((historyStorage.value?.status === 'error' && historyStorage.value?.pendingSamples > 0) || historyStorage.value?.pendingSamples >= 4096) parts.push(`历史待入库 ${historyStorage.value.pendingSamples} 条`)
  if ((eventStorage.value?.status === 'error' && eventStorage.value?.pendingEvents > 0) || eventStorage.value?.pendingEvents >= 32) parts.push(`报警待入库 ${eventStorage.value.pendingEvents} 条`)
  if (eventStorage.value?.heldBatches > 0 || eventStorage.value?.volatileBatches > 0) parts.push(`报警应急队列待回放 ${(eventStorage.value.heldBatches || 0) + (eventStorage.value.volatileBatches || 0)} 批`)
  if (eventStorage.value?.unpersistedBatches > 0) parts.push(`存在未持久化报警 ${eventStorage.value.unpersistedBatches} 批`)
  return parts.join(' · ')
})
const statusNames = { normal: '正常', abnormal: '异常', pending: '连接中', disabled: '未启用' }
const time = n => n ? new Date(n).toLocaleTimeString('zh-CN', { hour12: false }) : '—'
const milliseconds = n => n == null ? '—' : `${Math.round(n)} ms`
function stopInstallPolling() {
  if (installPollTimer) { clearTimeout(installPollTimer); installPollTimer = null }
}
function dismissInstallProgress() {
  if (installing.value) return
  installProgress.value = null
  activeOperationId.value = ''
}
async function refresh() {
  if (disposed || loading || busy.value || installing.value || document.visibilityState === 'hidden') return
  loading = true; const controller = new AbortController(); abort = controller
  const version = ++generation, scope = getFactoryScope(), timeout = setTimeout(() => controller.abort(), 6000)
  try {
    const next = await adminApi.getCollectorStatus(controller.signal)
    if (disposed || version !== generation || scope !== getFactoryScope()) return
    if (next.error) throw Error(next.error)
    if (!next.counts || !next.process) throw Error('采集状态响应无效')
    data.value = next; error.value = ''
    if (next.pluginInstalled !== false) {
      pendingPlcSelection.value = false
      if (actionError.value === PLUGIN_MISSING_TIP || actionError.value.includes('采集插件')) actionError.value = ''
    }
  } catch (cause) { if (!disposed && version === generation) error.value = cause.name === 'AbortError' ? '采集状态读取超时' : cause.message }
  finally { clearTimeout(timeout); if (version === generation) { abort = null; loading = false } }
}
async function activatePlcAfterInstall(scope) {
  if (disposed || scope !== getFactoryScope() || !data.value || data.value.pluginInstalled === false) return
  if (data.value.configuredMode === 'integrated_plc') return
  try {
    const result = await adminApi.setCollectorMode({ mode: 'integrated_plc', expectedMode: data.value.configuredMode })
    if (disposed || scope !== getFactoryScope()) return
    if (result?.success && result.mode === 'integrated_plc') {
      data.value.configuredMode = 'integrated_plc'
      await refresh()
    }
  } catch (cause) {
    if (!disposed && scope === getFactoryScope()) {
      actionError.value = cause?.message || '采集插件已安装，请重新解锁后启用现场采集'
    }
  }
}
async function pollOperationLoop(operationId, action, scope, handoffToken = '') {
  const readStatus = props.pollCollectorInstallStatus || (id => installBridge.getInstallStatus(id))
  const finishFailure = (stageText, code) => {
    stopInstallPolling()
    releaseSessionTransition()
    installing.value = false
    const detailText = resolveCollectorInstallErrorMessage(code)
    installProgress.value = {
      action,
      state: 'failed',
      progress: 0,
      stage: stageText || detailText,
      detail: code === 'COLLECTOR_INSTALL_CANCELLED' ? '' : detailText,
      canPause: false,
      canCancel: false
    }
    if (code !== 'COLLECTOR_INSTALL_CANCELLED') actionError.value = detailText
    void refresh()
  }
  const step = async () => {
    if (disposed || scope !== getFactoryScope()) { stopInstallPolling(); releaseSessionTransition(); installing.value = false; return }
    try {
      const status = await readStatus(operationId)
      if (disposed || scope !== getFactoryScope()) { stopInstallPolling(); releaseSessionTransition(); installing.value = false; return }
      if (status.state === 'completed') {
        stopInstallPolling()
        let handoffCompleted = false
        if (handoffToken) {
          try {
            const exchanged = await exchangeAdminSessionHandoffTicket(handoffToken)
            handoffCompleted = Boolean(exchanged?.authenticated)
          } catch { /* fallback to refreshAdminSession below */ }
        }
        releaseSessionTransition()
        if (!handoffCompleted) {
          try { await refreshAdminSession({ force: true }) } catch { /* ignore */ }
        }
        if (disposed || scope !== getFactoryScope()) { installing.value = false; return }
        installProgress.value = {
          action,
          state: 'completed',
          progress: 100,
          stage: status.stage || (action === 'uninstall' ? '采集插件已卸载，现场数据已保留' : '采集插件安装完成'),
          detail: '',
          canPause: false,
          canCancel: false
        }
        installing.value = false
        actionError.value = ''
        message.value = ''
        await refresh()
        if (action === 'install') await activatePlcAfterInstall(scope)
        return
      }
      if (status.state === 'failed') {
        finishFailure(status.stage, status.code)
        return
      }
      installProgress.value = {
        action,
        state: status.state === 'paused' ? 'paused' : 'running',
        progress: status.state === 'paused' ? (status.progress || installProgress.value?.progress || 10) : Math.max(installProgress.value?.progress || 8, status.progress || 8),
        stage: status.stage || (action === 'uninstall' ? '正在卸载采集插件…' : '正在安装采集插件…'),
        detail: '',
        canPause: Boolean(status.canPause),
        canCancel: Boolean(status.canCancel)
      }
      installPollTimer = setTimeout(step, 400)
    } catch (cause) {
      finishFailure(cause?.message, cause?.code)
    }
  }
  await step()
}
async function startPluginInstallFlow() {
  if (busy.value || installing.value || !data.value || !canAdminPage('settings.data', 'edit')) return
  const scope = getFactoryScope()
  message.value = ''
  actionError.value = ''
  installing.value = true
  generation++; abort?.abort(); abort = null; loading = false
  installProgress.value = { action: 'install', state: 'running', progress: 8, stage: '正在校验本地采集插件包…', detail: '', canPause: true, canCancel: true }
  try {
    let handoffToken = ''
    try { handoffToken = await createAdminSessionHandoffTicket() } catch { /* older backend fallback */ }
    if (disposed || scope !== getFactoryScope()) { installing.value = false; return }
    holdSessionTransition()
    const triggerInstall = props.installCollectorPlugin || (() => installBridge.requestInstall())
    const result = await triggerInstall()
    if (disposed || scope !== getFactoryScope()) { releaseSessionTransition(); installing.value = false; return }
    if (result?.accepted !== true || !result?.operationId) throw Object.assign(Error('未能启动采集插件安装，请检查本地安装目录后重试。'), { code: 'COLLECTOR_INSTALL_FAILED' })
    activeOperationId.value = result.operationId
    await pollOperationLoop(result.operationId, 'install', scope, handoffToken)
  } catch (cause) {
    releaseSessionTransition()
    if (disposed || scope !== getFactoryScope()) { installing.value = false; return }
    installing.value = false
    const errMsg = cause?.message || PLUGIN_MISSING_TIP
    installProgress.value = { action: 'install', state: 'failed', progress: 0, stage: '无法安装采集插件', detail: errMsg, canPause: false, canCancel: false }
    actionError.value = errMsg
    void refresh()
  }
}
async function startPluginUninstallFlow() {
  if (busy.value || installing.value || !data.value || data.value.pluginInstalled === false || !canAdminPage('settings.data', 'edit')) return
  const scope = getFactoryScope()
  if (!await props.confirm('确定要卸载采集插件吗？卸载后会停止现场采集服务，原有现场配置与历史数据将完整保留。', {
    title: '卸载采集插件',
    type: 'warning',
    confirmText: '卸载',
    cancelText: '取消'
  })) return
  if (disposed || scope !== getFactoryScope()) return
  message.value = ''
  actionError.value = ''
  installing.value = true
  generation++; abort?.abort(); abort = null; loading = false
  installProgress.value = { action: 'uninstall', state: 'running', progress: 15, stage: '正在准备卸载采集插件…', detail: '', canPause: false, canCancel: true }
  try {
    let handoffToken = ''
    try { handoffToken = await createAdminSessionHandoffTicket() } catch { /* older backend fallback */ }
    if (disposed || scope !== getFactoryScope()) { installing.value = false; return }
    holdSessionTransition()
    const triggerUninstall = props.uninstallCollectorPlugin || (() => installBridge.requestUninstall())
    const result = await triggerUninstall()
    if (disposed || scope !== getFactoryScope()) { releaseSessionTransition(); installing.value = false; return }
    if (result?.accepted !== true || !result?.operationId) throw Object.assign(Error('未能启动采集插件卸载。'), { code: 'COLLECTOR_UNINSTALL_FAILED' })
    activeOperationId.value = result.operationId
    await pollOperationLoop(result.operationId, 'uninstall', scope, handoffToken)
  } catch (cause) {
    releaseSessionTransition()
    if (disposed || scope !== getFactoryScope()) { installing.value = false; return }
    installing.value = false
    const errMsg = cause?.message || '采集插件卸载未完成'
    installProgress.value = { action: 'uninstall', state: 'failed', progress: 0, stage: '采集插件卸载未完成', detail: errMsg, canPause: false, canCancel: false }
    actionError.value = errMsg
    void refresh()
  }
}
async function controlActiveOperation(command) {
  const id = activeOperationId.value
  if (!id || !installing.value) return
  try {
    const runControl = props.controlCollectorInstall
      || ((cmd, opId) => cmd === 'pause' ? installBridge.pauseInstall(opId)
        : cmd === 'resume' ? installBridge.resumeInstall(opId)
        : installBridge.cancelInstall(opId))
    const next = await runControl(command, id)
    if (disposed || !next) return
    if (installProgress.value) {
      installProgress.value = {
        ...installProgress.value,
        state: next.state || installProgress.value.state,
        progress: typeof next.progress === 'number' ? next.progress : installProgress.value.progress,
        stage: next.stage || installProgress.value.stage,
        canPause: Boolean(next.canPause),
        canCancel: Boolean(next.canCancel)
      }
    }
  } catch { /* next poll reconciles authoritative status */ }
}
async function changeSource(mode) {
  if (busy.value || installing.value || !data.value || !canAdminPage('settings.data', 'edit')) return
  if (mode === 'integrated_plc' && data.value.pluginInstalled === false) {
    pendingPlcSelection.value = true
    message.value = ''
    actionError.value = PLUGIN_MISSING_TIP
    return
  }
  if (pendingPlcSelection.value && mode === source.value) {
    pendingPlcSelection.value = false
    if (actionError.value === PLUGIN_MISSING_TIP) actionError.value = ''
    return
  }
  if (mode === source.value) return
  pendingPlcSelection.value = false
  const scope = getFactoryScope(), expectedMode = source.value
  // A status request started before this choice must not restore the previous
  // capsule after the durable mode write completes. Only the server owns it.
  generation++; abort?.abort(); abort = null; loading = false
  busy.value = true; actionError.value = ''; message.value = ''
  try {
    if (!await props.confirm(mode === 'simulation' ? '切换为模拟演示？当前工厂将暂停读取 PLC。' : mode === 'external' ? '切换为外部接口？当前工厂将暂停读取 PLC。' : '切换为现场采集？将按后台已保存的设备与点位配置读取。')) return
    if (disposed || scope !== getFactoryScope() || !data.value) return
    const result = await adminApi.setCollectorMode({ mode, expectedMode })
    if (disposed || scope !== getFactoryScope()) return
    if (!result.success || result.mode !== mode) throw Error(result.error || '数据来源切换失败')
    data.value.configuredMode = result.mode
    if (!result.runtimeApplied) message.value = '已保存，等待采集进程恢复同步'
  } catch (cause) { if (!disposed && scope === getFactoryScope()) actionError.value = cause.message }
  finally { busy.value = false; await refresh() }
}
const onVisible = () => { if (document.visibilityState !== 'hidden') refresh() }
const onScope = () => { stopInstallPolling(); releaseSessionTransition(); installing.value = false; pendingPlcSelection.value = false; installProgress.value = null; activeOperationId.value = ''; generation++; abort?.abort(); loading = false; data.value = null; message.value = ''; error.value = ''; actionError.value = ''; refresh() }
onMounted(() => { refresh(); timer = setInterval(refresh, 2000); document.addEventListener('visibilitychange', onVisible); window.addEventListener(FACTORY_SCOPE_CHANGE_EVENT, onScope) })
onUnmounted(() => { disposed = true; stopInstallPolling(); releaseSessionTransition(); generation++; abort?.abort(); clearInterval(timer); installBridge.dispose(); document.removeEventListener('visibilitychange', onVisible); window.removeEventListener(FACTORY_SCOPE_CHANGE_EVENT, onScope) })
</script>
<template>
  <section class="collector-runtime" aria-label="采集进程健康状态" :data-state="error ? 'offline' : data?.state">
    <header><div class="runtime-heading"><span class="health-dot"></span><div><h3>{{ error ? '采集状态未连接' : data?.label || '正在检测采集进程…' }}</h3><p>{{ error || data?.reason || (data?.pluginInstalled===false ? '仅启用内置数据来源（现场 PLC 采集插件未安装）' : data?.processRunning ? '已连接独立采集进程' : '自动检测后台采集状态') }}</p></div></div>
      <nav v-sliding-pill aria-label="采集数据来源"><button :aria-pressed="displayedSource==='external'" :disabled="busy||installing||!data||!!error||!canAdminPage('settings.data','edit')" @click="changeSource('external')">外部接口</button><button v-if="data?.pluginInstalled !== false" :aria-pressed="displayedSource==='integrated_plc'" :disabled="busy||installing||!data||!!error||!canAdminPage('settings.data','edit')" @click="changeSource('integrated_plc')">现场采集</button><button :aria-pressed="displayedSource==='simulation'" :disabled="busy||installing||!data||!!error||!canAdminPage('settings.data','edit')" @click="changeSource('simulation')">模拟演示</button></nav>
    </header>
    <p v-if="data && !error" class="runtime-notice" role="status">
      已设置：{{ modeLabels[source] || '未知' }} · 当前运行：{{ modeLabels[actual] || '未确认' }}。
      <strong v-if="actual !== source" class="warn">尚未确认切换完成，请勿据此判断现场状态。</strong>
      <template v-else-if="actual === 'simulation'">点位与报警仅用于演示，不代表现场状态，不写入 PLC。</template>
      <template v-else-if="actual === 'integrated_plc'">只读取已配置的现场点位。采集异常时标明原因，不使用模拟值补齐。</template>
      <template v-else>不启动内置 PLC 读取或模拟器。请为组件绑定外部数据源。</template>
    </p>
    <div v-if="data && !error && data.pluginInstalled === false && !installProgress" class="plugin-hint-bar" role="status">
      <span>如需直连车间 PLC 实时采集，请前往「系统与扩展 → 扩展插件」安装现场 PLC 采集插件。</span>
      <button type="button" class="plugin-btn-ghost" @click="emit('open-plugins')">前往扩展插件</button>
    </div>
    <div v-if="pendingPlcSelection && data?.pluginInstalled === false && !installProgress" class="plugin-missing-bar" role="alert">
      <span>{{ PLUGIN_MISSING_TIP }}</span>
      <button type="button" class="plugin-btn-primary" @click="startPluginInstallFlow">安装采集插件</button>
    </div>
    <div v-if="installProgress" class="plugin-install-card" :class="'is-' + installProgress.state" role="status" aria-live="polite">
      <div class="plugin-install-top">
        <div class="plugin-install-title">
          <span class="plugin-install-dot"></span>
          <strong>{{
            installProgress.action === 'uninstall'
              ? (installProgress.state === 'completed' ? '采集插件已卸载' : installProgress.state === 'failed' ? '采集插件卸载未完成' : '正在卸载采集插件')
              : (installProgress.state === 'completed' ? '采集插件已安装' : installProgress.state === 'failed' ? '采集插件安装未完成' : installProgress.state === 'paused' ? '已暂停安装采集插件' : '正在安装采集插件')
          }}</strong>
        </div>
        <div class="plugin-install-top-right">
          <span class="plugin-install-percent">{{ installProgress.state === 'failed' ? '未完成' : installProgress.progress + '%' }}</span>
          <button v-if="installProgress.state === 'completed' || installProgress.state === 'failed'" type="button" class="plugin-install-close" aria-label="关闭提示" title="关闭" @click="dismissInstallProgress">×</button>
        </div>
      </div>
      <div class="plugin-install-track" role="progressbar" :aria-valuenow="installProgress.progress" aria-valuemin="0" aria-valuemax="100">
        <div class="plugin-install-bar" :style="{ width: (installProgress.state === 'failed' ? 100 : installProgress.progress) + '%' }"></div>
      </div>
      <p class="plugin-install-stage">{{ installProgress.stage }}</p>
      <p v-if="installProgress.detail" class="plugin-install-detail">{{ installProgress.detail }}</p>
      <div v-if="installProgress.state === 'running' || installProgress.state === 'paused' || (installProgress.state === 'failed' && installProgress.action === 'install')" class="plugin-install-actions">
        <template v-if="installProgress.state === 'running' || installProgress.state === 'paused'">
          <button v-if="installProgress.action === 'install'" type="button" class="plugin-btn-ghost" :disabled="!installProgress.canPause" :title="installProgress.canPause ? '' : '正在写入系统服务，当前阶段不可暂停'" @click="controlActiveOperation(installProgress.state === 'paused' ? 'resume' : 'pause')">{{ installProgress.state === 'paused' ? '继续' : '暂停' }}</button>
          <button type="button" class="plugin-btn-danger" :disabled="!installProgress.canCancel" @click="controlActiveOperation('cancel')">取消</button>
        </template>
        <template v-else>
          <button v-if="installProgress.state === 'failed' && installProgress.action === 'install'" type="button" class="plugin-btn-primary" @click="startPluginInstallFlow">重试安装</button>
        </template>
      </div>
    </div>
    <p v-if="actionError && !installProgress && !(pendingPlcSelection && data?.pluginInstalled === false)" role="alert" class="runtime-action-error">{{actionError}}</p>
    <p v-if="data && !error && storageAlert" class="runtime-notice" role="status"><span class="warn">{{ storageAlert }}</span></p>
    <template v-if="data?.pluginInstalled !== false">
      <div class="runtime-metrics"><div><small>正常设备</small><strong>{{error?'—':data?.counts.normal??'—'}}</strong></div><div><small>异常设备</small><strong :class="{warn:!error&&data?.counts.abnormal}">{{error?'—':data?.counts.abnormal??'—'}}</strong></div><div><small>数据响应耗时</small><strong>{{error?'—':milliseconds(data?.process.telemetryDelayMs)}}</strong></div><div><small>最近采样</small><strong>{{error?'—':time(data?.lastSampleAt)}}</strong></div></div>
      <footer>
        <span>服务心跳 {{error?'—':milliseconds(data?.process.heartbeatAgeMs)}}</span>
        <div class="footer-actions">
          <button v-if="data && !error && data.pluginInstalled === true && canAdminPage('settings.data','edit')" type="button" class="footer-uninstall" :disabled="busy||installing" @click="startPluginUninstallFlow">卸载采集插件</button>
          <button :aria-expanded="detail" @click="detail=!detail">{{detail?'收起设备与技术详情':'设备状态与详情'}}</button>
        </div>
      </footer>
      <div v-if="detail" class="runtime-devices">
        <div v-if="data?.process?.pid || data?.process?.memoryRssBytes || data?.process?.restartCount" class="runtime-tech-meta">
          <span v-if="data?.process.pid">进程 PID {{data.process.pid}}</span>
          <span v-if="data?.process.memoryRssBytes">内存占用 {{Math.round(data.process.memoryRssBytes/1048576)}} MB</span>
          <span v-if="data?.process.restartCount">自动恢复 {{data.process.restartCount}} 次</span>
        </div>
        <table><thead><tr><th>设备</th><th>状态</th><th>读取耗时</th><th>最近读取</th><th>说明</th></tr></thead><tbody><tr v-for="d in devices" :key="d.deviceId"><td>{{d.name}}</td><td :class="d.state">{{error?'未连接':statusNames[d.state]}}</td><td>{{milliseconds(d.scanMs)}}</td><td>{{time(d.lastReadAt)}}</td><td>{{d.message}}</td></tr></tbody></table><p v-if="!devices.length">暂无启用的采集设备</p>
      </div>
    </template>
    <p v-if="busy" role="status" class="runtime-notice">正在切换数据来源…</p>
    <p v-if="message" role="status" class="runtime-notice">{{message}}</p>
  </section>
</template>
<style scoped>
.collector-runtime{border:1px solid #e0e6ef;border-radius:12px;background:white;margin-bottom:18px;padding:20px 22px;color:#28364b}.collector-runtime header,.collector-runtime footer{display:flex;align-items:center;justify-content:space-between;gap:15px;flex-wrap:wrap}.runtime-heading{display:flex;gap:12px;align-items:center}.runtime-heading h3{margin:0;font-size:calc(17px * var(--admin-font-scale, 1))}.runtime-heading p{margin:7px 0 0;font-size:calc(12px * var(--admin-font-scale, 1));color:#8290a3}.health-dot{height:10px;width:10px;border-radius:50%;background:#92a3b6}.collector-runtime[data-state=healthy] .health-dot{background:#36ad86;box-shadow:0 0 0 5px #36ad8612}.collector-runtime[data-state=degraded] .health-dot,.collector-runtime[data-state=starting] .health-dot{background:#d9a449}.collector-runtime[data-state=offline] .health-dot{background:#d66b6b}.collector-runtime[data-state=simulation] .health-dot{background:#6c88d6}nav{display:flex;padding:4px;border:1px solid #e3e9f2;border-radius:24px;background:#f4f7fb}nav button{border:0;padding:8px 16px;border-radius:20px;background:transparent;font:inherit;font-size:calc(12px * var(--admin-font-scale, 1));color:#7c8da4;cursor:pointer}nav button[aria-pressed=true]{background:white;color:#2766c8;box-shadow:0 2px 7px #3e59831a}nav button:disabled{cursor:default}.runtime-metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;padding:22px 0 18px}.runtime-metrics>div{border-right:1px solid #ecf0f5;display:grid;gap:9px}.runtime-metrics>div:last-child{border:0}small{font-size:calc(11px * var(--admin-font-scale, 1));color:#8a97aa}strong{font-size:calc(22px * var(--admin-font-scale, 1));font-weight:600;font-variant-numeric:tabular-nums}.warn,.abnormal{color:#bf6856}footer{font-size:calc(11px * var(--admin-font-scale, 1));color:#93a0b1;border-top:1px solid #edf1f6;padding-top:12px}footer button{border:0;background:transparent;color:#4e77a5;font:inherit;cursor:pointer}.footer-actions{display:flex;align-items:center;gap:14px}.footer-uninstall{color:#b85852}.footer-uninstall:disabled{opacity:.45;cursor:default}.runtime-devices{max-height:235px;overflow:auto;margin-top:16px;border:1px solid #e6ebf2;border-radius:8px}.runtime-tech-meta{display:flex;flex-wrap:wrap;gap:12px;padding:8px 12px;background:#f8fafd;border-bottom:1px solid #edf1f6;font-size:calc(11px * var(--admin-font-scale,1));color:#76879d}table{border-collapse:collapse;width:100%;font-size:calc(12px * var(--admin-font-scale, 1));text-align:left}th{background:#f7f9fc;position:sticky;top:0;color:#8a97aa;font-weight:500}td,th{padding:10px;border-bottom:1px solid #edf1f6;white-space:nowrap}.normal{color:#329073}.runtime-devices p,.runtime-notice{padding:10px;font-size:calc(12px * var(--admin-font-scale, 1));color:#8a97aa}@media(max-width:850px){.runtime-metrics{grid-template-columns:1fr 1fr}.collector-runtime{padding:16px}}
.runtime-action-error{font-size:calc(12px * var(--admin-font-scale, 1));font-weight:500;color:#d13b3b;padding:0 10px;margin:4px 0 0}
.plugin-hint-bar{margin:8px 0 4px;padding:11px 14px;border-radius:10px;border:1px solid #e1eaf6;background:#f7faff;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.plugin-hint-bar span{font-size:calc(12px * var(--admin-font-scale, 1));color:#4e637f}
.plugin-missing-bar{margin:8px 0 4px;padding:12px 14px;border-radius:10px;border:1px solid #f4d0cd;background:#fff7f6;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.plugin-missing-bar span{font-size:calc(12px * var(--admin-font-scale, 1));font-weight:500;color:#cf3939}
.plugin-install-card{margin:10px 0 6px;padding:16px 18px;border-radius:10px;border:1px solid #d6e4fb;background:linear-gradient(180deg,#f7faff 0%,#ffffff 100%);display:grid;gap:10px}
.plugin-install-card.is-paused{border-color:#ead9b7;background:linear-gradient(180deg,#fffbf2 0%,#ffffff 100%)}
.plugin-install-card.is-completed{border-color:#bfe7d7;background:linear-gradient(180deg,#f3fcf8 0%,#ffffff 100%)}
.plugin-install-card.is-failed{border-color:#f2c7c3;background:linear-gradient(180deg,#fff6f5 0%,#ffffff 100%)}
.plugin-install-top{display:flex;align-items:center;justify-content:space-between;gap:12px}
.plugin-install-top-right{display:inline-flex;align-items:center;gap:6px;flex:none}
.plugin-install-close{display:inline-grid;place-items:center;width:22px;height:22px;padding:0;border:0;border-radius:6px;background:transparent;color:#6b7d94;font-size:16px;line-height:1;cursor:pointer}
.plugin-install-close:hover{background:rgba(15,23,42,.08);color:#1e293b}
.plugin-install-title{display:flex;align-items:center;gap:8px}
.plugin-install-title strong{font-size:calc(13px * var(--admin-font-scale, 1));font-weight:600;color:#1e3552}
.plugin-install-dot{width:8px;height:8px;border-radius:50%;background:#2d74e7;box-shadow:0 0 0 4px #2d74e720;animation:plugin-pulse 1.6s ease-in-out infinite}
.plugin-install-card.is-paused .plugin-install-dot{background:#d99a32;box-shadow:0 0 0 4px #d99a3220;animation:none}
.plugin-install-card.is-completed .plugin-install-dot{background:#2ea67a;box-shadow:0 0 0 4px #2ea67a22;animation:none}
.plugin-install-card.is-failed .plugin-install-dot{background:#d13b3b;box-shadow:0 0 0 4px #d13b3b20;animation:none}
.plugin-install-percent{font-size:calc(13px * var(--admin-font-scale, 1));font-weight:600;color:#2766c8;font-variant-numeric:tabular-nums;white-space:nowrap}
.plugin-install-card.is-paused .plugin-install-percent{color:#b67c1f}
.plugin-install-card.is-completed .plugin-install-percent{color:#238b65}
.plugin-install-card.is-failed .plugin-install-percent{color:#c93535}
.plugin-install-track{height:8px;border-radius:999px;background:#e5edf8;overflow:hidden}
.plugin-install-card.is-paused .plugin-install-track{background:#f3ead7}
.plugin-install-card.is-completed .plugin-install-track{background:#daf3e9}
.plugin-install-card.is-failed .plugin-install-track{background:#f9dfdd}
.plugin-install-bar{height:100%;border-radius:999px;background:linear-gradient(90deg,#2d74e7 0%,#5ca1ff 50%,#2d74e7 100%);background-size:200% 100%;transition:width .35s ease;animation:plugin-shimmer 1.8s linear infinite}
.plugin-install-card.is-paused .plugin-install-bar{background:#d99a32;animation:none}
.plugin-install-card.is-completed .plugin-install-bar{background:#2ea67a;animation:none}
.plugin-install-card.is-failed .plugin-install-bar{background:#d13b3b;animation:none}
.plugin-install-stage{margin:0;font-size:calc(12px * var(--admin-font-scale, 1));color:#4c617d}
.plugin-install-detail{margin:0;font-size:calc(12px * var(--admin-font-scale, 1));color:#c93535;font-weight:500}
.plugin-install-actions{display:flex;gap:10px;padding-top:2px}
.plugin-btn-primary{border:0;border-radius:6px;padding:6px 14px;background:#2766c8;color:white;font:inherit;font-size:calc(12px * var(--admin-font-scale, 1));cursor:pointer}
.plugin-btn-primary:hover{background:#1f57b0}
.plugin-btn-ghost{border:1px solid #d5dfec;border-radius:6px;padding:6px 12px;background:white;color:#5a6e88;font:inherit;font-size:calc(12px * var(--admin-font-scale, 1));cursor:pointer}
.plugin-btn-ghost:disabled,.plugin-btn-danger:disabled{opacity:.45;cursor:default}
.plugin-btn-danger{border:1px solid #efc6c3;border-radius:6px;padding:6px 12px;background:#fff7f6;color:#c93535;font:inherit;font-size:calc(12px * var(--admin-font-scale, 1));cursor:pointer}
.plugin-btn-danger:hover:not(:disabled){background:#feeceb}
@keyframes plugin-pulse{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(1.18);opacity:.68}}
@keyframes plugin-shimmer{0%{background-position:200% 0}100%{background-position:-200% 0}}
</style>
