<script setup>
import { computed, reactive, watch } from 'vue'

const props = defineProps({
  open: { type: Boolean, default: false },
  plugin: { type: Object, default: null }
})
const emit = defineEmits(['cancel', 'confirm'])

const state = reactive({
  keepAllData: true,
  removeLocalConfig: false,
  clearHistory: false,
  clearPointConfig: false,
  clearCastHistory: false
})

watch(() => [props.open, props.plugin?.id], () => {
  state.keepAllData = true
  state.removeLocalConfig = false
  state.clearHistory = false
  state.clearPointConfig = false
  state.clearCastHistory = false
})

watch(() => state.keepAllData, keep => {
  if (keep) {
    state.removeLocalConfig = false
    state.clearHistory = false
    state.clearPointConfig = false
    state.clearCastHistory = false
  }
})

const isCollector = computed(() => props.plugin?.id === 'collector')
const hasAnyCleanupChoice = computed(() => {
  if (state.keepAllData) return false
  return isCollector.value
    ? (state.removeLocalConfig || state.clearHistory || state.clearPointConfig)
    : state.clearCastHistory
})
const hasDestructiveDbChoice = computed(() => !state.keepAllData && isCollector.value && (state.clearHistory || state.clearPointConfig))

function submit() {
  emit('confirm', {
    keepAllData: state.keepAllData,
    removeLocalConfig: !state.keepAllData && isCollector.value && state.removeLocalConfig,
    clearHistory: !state.keepAllData && isCollector.value && state.clearHistory,
    clearPointConfig: !state.keepAllData && isCollector.value && state.clearPointConfig,
    clearCastHistory: !state.keepAllData && !isCollector.value && state.clearCastHistory
  })
}
</script>

<template>
  <div v-if="open && plugin" class="pu-backdrop" role="dialog" aria-modal="true" :aria-label="`卸载${plugin.name}`" @click.self="emit('cancel')">
    <div class="pu-dialog">
      <header class="pu-header">
        <div>
          <h4>卸载 {{ plugin.name }}</h4>
          <p v-if="isCollector">将停止本机独立采集服务并自动切回展示模式，工厂、设备、模型与大屏画面均不受影响。</p>
          <p v-else>将移除本机视频编码器，后台与大屏中的投屏入口会自动隐藏，可随时重新安装。</p>
        </div>
        <button type="button" class="pu-close" aria-label="关闭" @click="emit('cancel')">×</button>
      </header>

      <div class="pu-body">
        <label class="pu-option pu-option-keep" :class="{ active: state.keepAllData }">
          <input v-model="state.keepAllData" type="checkbox" />
          <div>
            <strong>保留插件配置与数据（推荐）</strong>
            <small>只卸载插件程序与后台服务；以后重新安装时自动接回原有配置与历史记录。</small>
          </div>
        </label>

        <div v-if="!state.keepAllData" class="pu-cleanup-list" aria-label="同时清理的数据项">
          <p class="pu-cleanup-title">选择要同步清理的项目（未勾选的项目将继续保留）：</p>

          <template v-if="isCollector">
            <label class="pu-option">
              <input v-model="state.removeLocalConfig" type="checkbox" />
              <div>
                <strong>清理本机采集服务配置与运行缓存</strong>
                <small>移除 ProgramData 下的 collector-service.json、运行日志与应急队列缓存。</small>
              </div>
            </label>
            <label class="pu-option is-danger">
              <input v-model="state.clearHistory" type="checkbox" />
              <div>
                <strong>清空数据库中的采集历史与报警记录</strong>
                <small>清空 point_samples、event_logs、metric_snapshots 中的历史数据（不可恢复）。</small>
              </div>
            </label>
            <label class="pu-option is-danger">
              <input v-model="state.clearPointConfig" type="checkbox" />
              <div>
                <strong>清除设备 PLC 点位映射并停用设备 PLC 连接</strong>
                <small>清空 data_points 点位配置并将设备 PLC 开关置为停用，保留设备台账与 3D 场景。</small>
              </div>
            </label>
          </template>

          <template v-else>
            <label class="pu-option">
              <input v-model="state.clearCastHistory" type="checkbox" />
              <div>
                <strong>清除已记住的局域网电视设备记录</strong>
                <small>移除本机保存的历史投屏目标列表（cast-history.json）。</small>
              </div>
            </label>
          </template>

          <p v-if="hasDestructiveDbChoice" class="pu-warn" role="alert">
            注意：已勾选数据库清理项，执行后无法撤销；建议先在「数据库与备份」完成快照备份。
          </p>
        </div>
      </div>

      <footer class="pu-footer">
        <button type="button" class="pu-btn" @click="emit('cancel')">取消</button>
        <button type="button" class="pu-btn pu-btn-danger" @click="submit">
          {{ hasAnyCleanupChoice ? '确认卸载并清理所选项' : '保留数据并卸载' }}
        </button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.pu-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2600;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgba(15, 23, 42, 0.42);
  backdrop-filter: blur(4px);
}

.pu-dialog {
  width: min(500px, 100%);
  border: 1px solid #dce5f1;
  border-radius: 16px;
  background: #ffffff;
  box-shadow: 0 24px 60px rgba(15, 23, 42, 0.22);
  overflow: hidden;
}

.pu-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 20px 14px;
  border-bottom: 1px solid #eef2f7;
}

.pu-header h4 {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: #182230;
}

.pu-header p {
  margin: 6px 0 0;
  font-size: 12.5px;
  color: #64748b;
  line-height: 1.55;
}

.pu-close {
  flex: none;
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: #64748b;
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
}

.pu-close:hover {
  background: #f1f5f9;
  color: #0f172a;
}

.pu-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 20px;
}

.pu-option {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 12px;
  border: 1px solid #e2e8f0;
  border-radius: 11px;
  background: #f8fafd;
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}

.pu-option input {
  margin-top: 3px;
  flex: none;
}

.pu-option strong {
  display: block;
  font-size: 13px;
  font-weight: 600;
  color: #1e293b;
}

.pu-option small {
  display: block;
  margin-top: 3px;
  font-size: 11.5px;
  color: #64748b;
  line-height: 1.45;
}

.pu-option-keep.active {
  border-color: #93c5fd;
  background: #eff6ff;
}

.pu-option.is-danger:has(input:checked) {
  border-color: #fca5a5;
  background: #fff5f5;
}

.pu-cleanup-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pu-cleanup-title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: #475569;
}

.pu-warn {
  margin: 2px 0 0;
  padding: 9px 11px;
  border-radius: 9px;
  border: 1px solid #fecaca;
  background: #fef2f2;
  color: #b91c1c;
  font-size: 12px;
  line-height: 1.5;
}

.pu-footer {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  padding: 14px 20px;
  border-top: 1px solid #eef2f7;
  background: #fafcff;
}

.pu-btn {
  padding: 8px 15px;
  border-radius: 9px;
  border: 1px solid #d5dfed;
  background: #ffffff;
  color: #334155;
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}

.pu-btn:hover {
  background: #f1f5f9;
}

.pu-btn-danger {
  border-color: #dc2626;
  background: #dc2626;
  color: #ffffff;
}

.pu-btn-danger:hover {
  background: #b91c1c;
}
</style>
