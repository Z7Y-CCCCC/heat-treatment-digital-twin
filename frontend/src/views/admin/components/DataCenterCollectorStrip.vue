<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { adminApi } from '../../../config/factoryConfig.js'
import { canAdminPage } from '../../../runtime/adminSession.js'
import { FACTORY_SCOPE_CHANGE_EVENT } from '../../../runtime/factoryScope.js'

const emit = defineEmits(['open-collector', 'open-plugins'])

const status = ref(null)
const loading = ref(false)
let disposed = false

const MODE_LABELS = {
  external: '外部接口',
  integrated_plc: '现场采集',
  simulation: '模拟演示'
}

const canOpenCollector = computed(() => canAdminPage('settings.data'))
const canOpenPlugins = computed(() => canAdminPage('settings.plugins'))

const modeLabel = computed(() => MODE_LABELS[status.value?.configuredMode] || '数据采集')
const pluginMissing = computed(() => status.value?.pluginInstalled === false)
const stateTone = computed(() => {
  if (!status.value) return 'muted'
  if (status.value.state === 'healthy') return 'ok'
  if (status.value.state === 'simulation') return 'sim'
  if (status.value.state === 'degraded' || status.value.state === 'starting') return 'warn'
  if (status.value.state === 'offline') return 'err'
  return 'muted'
})

const summaryText = computed(() => {
  if (!status.value) return loading.value ? '正在读取当前数据来源…' : ''
  const mode = status.value.configuredMode
  if (mode === 'external') return '当前使用外部接口数据源，不启动本机 PLC 采集'
  if (mode === 'simulation') return '当前为模拟演示数据，不连接现场 PLC'
  if (pluginMissing.value) return '现场 PLC 采集插件尚未安装'
  const normal = status.value.counts?.normal ?? 0
  const abnormal = status.value.counts?.abnormal ?? 0
  if (abnormal > 0) return `现场采集运行中 · ${normal} 台正常，${abnormal} 台异常`
  return status.value.processRunning ? `现场采集运行正常 · ${normal} 台设备在线` : '现场采集服务等待就绪'
})

async function load() {
  if (disposed || loading.value || !canAdminPage('settings.data')) return
  loading.value = true
  try {
    const res = await adminApi.getCollectorStatus()
    if (!disposed && res && !res.error) status.value = res
  } catch { /* non-blocking quick status strip */ }
  finally {
    if (!disposed) loading.value = false
  }
}

onMounted(() => {
  void load()
  if (typeof window !== 'undefined') window.addEventListener(FACTORY_SCOPE_CHANGE_EVENT, load)
})
onUnmounted(() => {
  disposed = true
  if (typeof window !== 'undefined') window.removeEventListener(FACTORY_SCOPE_CHANGE_EVENT, load)
})
</script>

<template>
  <div v-if="status && !pluginMissing && canOpenCollector" class="dc-collector-strip" :class="`tone-${stateTone}`" role="status">
    <div class="dc-collector-info">
      <span class="dc-collector-dot" aria-hidden="true"></span>
      <span class="dc-collector-mode">{{ modeLabel }}</span>
      <span class="dc-collector-summary">{{ summaryText }}</span>
    </div>
    <div class="dc-collector-actions">
      <button type="button" class="dc-strip-btn" @click="emit('open-collector')">
        切换采集来源
      </button>
    </div>
  </div>
</template>

<style scoped>
.dc-collector-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  margin-bottom: 14px;
  padding: 10px 14px;
  border: 1px solid #e3e9f2;
  border-radius: 12px;
  background: #ffffff;
  box-shadow: 0 2px 8px rgba(27, 47, 79, 0.03);
}

.dc-collector-info {
  display: flex;
  align-items: center;
  gap: 9px;
  flex-wrap: wrap;
  min-width: 0;
}

.dc-collector-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #94a3b8;
}

.dc-collector-strip.tone-ok .dc-collector-dot { background: #16a34a; box-shadow: 0 0 0 3px rgba(22, 163, 74, 0.14); }
.dc-collector-strip.tone-sim .dc-collector-dot { background: #3b82f6; box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.14); }
.dc-collector-strip.tone-warn .dc-collector-dot { background: #d97706; box-shadow: 0 0 0 3px rgba(217, 119, 6, 0.14); }
.dc-collector-strip.tone-err .dc-collector-dot { background: #dc2626; box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.14); }

.dc-collector-mode {
  padding: 2px 9px;
  border-radius: 999px;
  background: #eef4ff;
  color: #2457a6;
  font-size: calc(11.5px * var(--admin-font-scale, 1));
  font-weight: 600;
}

.dc-collector-summary {
  color: #53657d;
  font-size: calc(12.5px * var(--admin-font-scale, 1));
}

.dc-collector-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.dc-strip-btn {
  padding: 5px 11px;
  border: 1px solid #d6e0ee;
  border-radius: 8px;
  background: #f8fafd;
  color: #365070;
  font: inherit;
  font-size: calc(12px * var(--admin-font-scale, 1));
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.dc-strip-btn:hover {
  background: #edf4ff;
  border-color: #aac4eb;
  color: #1f4f9c;
}

.dc-strip-btn.is-accent {
  border-color: #2563eb;
  background: #2563eb;
  color: #ffffff;
}

.dc-strip-btn.is-accent:hover {
  background: #1d4ed8;
}
</style>
