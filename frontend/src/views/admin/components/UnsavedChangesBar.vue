<script setup>
defineProps({
  dirty: { type: Boolean, default: false },
  saving: { type: Boolean, default: false },
  canSave: { type: Boolean, default: true },
  canDiscard: { type: Boolean, default: true },
  message: { type: String, default: '当前页面有未保存的修改' },
  saveLabel: { type: String, default: '保存修改' },
  discardLabel: { type: String, default: '放弃修改' }
})
const emit = defineEmits(['save', 'discard'])
</script>

<template>
  <Transition name="unsaved-bar-slide">
    <div v-if="dirty" class="unsaved-changes-bar" role="region" aria-label="未保存修改操作栏" aria-live="polite">
      <div class="unsaved-changes-copy">
        <span class="unsaved-dot" aria-hidden="true"></span>
        <strong>{{ message }}</strong>
      </div>
      <div class="unsaved-changes-actions">
        <button
          v-if="canDiscard"
          type="button"
          class="unsaved-btn unsaved-btn-ghost"
          :disabled="saving"
          @click="emit('discard')"
        >{{ discardLabel }}</button>
        <button
          type="button"
          class="unsaved-btn unsaved-btn-primary"
          :disabled="saving || !canSave"
          @click="emit('save')"
        >{{ saving ? '保存中…' : saveLabel }}</button>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.unsaved-changes-bar {
  position: sticky;
  bottom: 16px;
  z-index: 35;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  max-width: 720px;
  margin: 20px auto 0;
  padding: 11px 14px 11px 18px;
  border: 1px solid #d4e2f7;
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.94);
  backdrop-filter: blur(14px);
  box-shadow: 0 12px 32px rgba(24, 49, 89, 0.14), 0 2px 6px rgba(24, 49, 89, 0.06);
}

.unsaved-changes-copy {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.unsaved-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #d97706;
  box-shadow: 0 0 0 4px rgba(217, 119, 6, 0.16);
}

.unsaved-changes-copy strong {
  color: #1e2d42;
  font-size: calc(13px * var(--admin-font-scale, 1));
  font-weight: 600;
}

.unsaved-changes-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.unsaved-btn {
  padding: 7px 14px;
  border-radius: 9px;
  border: 1px solid transparent;
  font: inherit;
  font-size: calc(12.5px * var(--admin-font-scale, 1));
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease, opacity 0.16s ease;
}

.unsaved-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.unsaved-btn-ghost {
  background: #f4f7fb;
  border-color: #dce5f0;
  color: #4b5e77;
}

.unsaved-btn-ghost:hover:not(:disabled) {
  background: #e9eff7;
  color: #1f2f46;
}

.unsaved-btn-primary {
  background: #2563eb;
  color: #ffffff;
  box-shadow: 0 2px 8px rgba(37, 99, 235, 0.24);
}

.unsaved-btn-primary:hover:not(:disabled) {
  background: #1d4ed8;
}

.unsaved-bar-slide-enter-active,
.unsaved-bar-slide-leave-active {
  transition: opacity 0.22s ease, transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
}

.unsaved-bar-slide-enter-from,
.unsaved-bar-slide-leave-to {
  opacity: 0;
  transform: translateY(10px);
}
</style>
