<script setup>
import { ref } from 'vue'
import { vSlidingPill } from '../../../directives/slidingPill.js'
import PlatformUsersSettings from './PlatformUsersSettings.vue'
import AdminSecuritySettings from './AdminSecuritySettings.vue'

const props = defineProps({
  initialSection: { type: String, default: 'users' }
})

const activeSection = ref(props.initialSection === 'security' ? 'security' : 'users')
</script>

<template>
  <section class="users-security-workspace" aria-label="用户与安全">
    <nav v-sliding-pill class="users-security-tabs" role="tablist" aria-label="用户与安全切换">
      <button
        type="button"
        role="tab"
        :aria-selected="activeSection === 'users'"
        :class="{ active: activeSection === 'users' }"
        @click="activeSection = 'users'"
      >用户与权限</button>
      <button
        type="button"
        role="tab"
        :aria-selected="activeSection === 'security'"
        :class="{ active: activeSection === 'security' }"
        @click="activeSection = 'security'"
      >后台安全</button>
    </nav>
    <PlatformUsersSettings v-if="activeSection === 'users'" />
    <AdminSecuritySettings v-else />
  </section>
</template>

<style scoped>
.users-security-workspace {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.users-security-tabs {
  display: inline-flex;
  align-self: flex-start;
  gap: 4px;
  padding: 4px;
  border: 1px solid #e1e8f2;
  border-radius: 12px;
  background: #f3f6fb;
}

.users-security-tabs button {
  padding: 7px 16px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: #5b6e87;
  font: inherit;
  font-size: calc(13px * var(--admin-font-scale, 1));
  font-weight: 600;
  cursor: pointer;
  transition: color 0.16s ease;
}

.users-security-tabs button.active {
  background: #ffffff;
  color: #1f54b3;
  box-shadow: 0 2px 6px rgba(31, 61, 108, 0.08);
}
</style>
