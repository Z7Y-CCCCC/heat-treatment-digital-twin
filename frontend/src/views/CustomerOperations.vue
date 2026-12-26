<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { adminApi } from '../config/factoryConfig.js'
import { adminSession, startAdminSessionTracking, stopAdminSessionTracking, logoutCurrentAdminAccount } from '../runtime/adminSession.js'
import AdminWindowChrome from './admin/components/AdminWindowChrome.vue'

const route = useRoute()
const router = useRouter()
const castDevices = ref([])
const selectedDeviceId = ref('')
const castStatus = ref(null)
const databaseBackups = ref([])
const siteBackups = ref([])
const busy = ref('')
const message = ref('')
const failure = ref(false)
let disposed = false
let backupReadSequence = 0
let databaseBackupRevision = 0
let siteBackupRevision = 0
const canCast = computed(() => adminSession.permissions.cast)
const canBackup = computed(() => adminSession.permissions.backup)
const embedded = computed(() => route.query.embedded === 'unity')
const nativeAdminSurface = computed(() => embedded.value && route.query.surface !== 'overlay'
    && typeof window.chrome?.webview?.postMessage === 'function')

function returnToDashboard() {
    if (nativeAdminSurface.value) {
        window.chrome.webview.postMessage({ type: 'host_action', action: 'show_dashboard' })
        return
    }
    router.push({ path: '/group' })
}

function showResult(text, isFailure = false) {
    message.value = text
    failure.value = isFailure
}

async function perform(key, task, successText) {
    if (disposed || busy.value) return
    busy.value = key
    message.value = ''
    try {
        const result = await task()
        if (disposed) return
        if (result?.error || result?.success === false) throw new Error(result.error || '操作失败')
        if (result?.cast) castStatus.value = result.cast
        showResult(successText)
        return result
    } catch (error) {
        if (!disposed) showResult(error.message || '操作失败，请重试', true)
    } finally {
        busy.value = ''
    }
}

async function loadCastDevices(refresh = false) {
    const result = await perform('cast-refresh', () => refresh ? adminApi.refreshCastDevices() : adminApi.getCastDevices(), '')
    if (!result) return
    castDevices.value = result.devices || []
    castStatus.value = result.cast || castStatus.value
    if (!castDevices.value.some(device => device.id === selectedDeviceId.value)) selectedDeviceId.value = castDevices.value[0]?.id || ''
    if (result.error) showResult(result.error, true)
}

async function startCasting() {
    const result = await perform('cast-start', () => adminApi.startCast(selectedDeviceId.value), '已开始投屏')
    if (result?.cast) castStatus.value = result.cast
}

async function stopCasting() {
    const result = await perform('cast-stop', () => adminApi.stopCast(), '投屏已停止')
    if (result?.cast) castStatus.value = result.cast
}

async function loadBackups() {
    if (disposed) return
    const sequence = ++backupReadSequence
    const revisions = [databaseBackupRevision, siteBackupRevision]
    const outcomes = await Promise.allSettled([adminApi.getDatabaseBackups(), adminApi.getSiteBackups()])
    if (disposed || sequence !== backupReadSequence) return
    const current = [databaseBackupRevision, siteBackupRevision]
    const valid = item => item.status === 'fulfilled' && item.value?.success !== false && !item.value?.error && Array.isArray(item.value?.backups)
    const lists = [databaseBackups, siteBackups]
    outcomes.forEach((item, index) => {
        if (revisions[index] === current[index] && valid(item)) lists[index].value = item.value.backups
    })
    const failed = outcomes.find((item, index) => revisions[index] === current[index] && !valid(item))
    if (failed) showResult(failed.reason?.message || failed.value?.error || '读取备份清单失败', true)
}

async function createDatabaseBackup() {
    const result = await perform('database-backup', () => adminApi.createDatabaseBackup(), '数据库备份已创建')
    if (result) {
        databaseBackupRevision++
        databaseBackups.value = result.status?.backups || [result.backup, ...databaseBackups.value].filter(Boolean)
    }
}

async function createSiteBackup() {
    const result = await perform('site-backup', () => adminApi.createSiteBackup(), '整站备份包已创建')
    if (result) {
        siteBackupRevision++
        siteBackups.value = result.status?.backups || [result.backup, ...siteBackups.value].filter(Boolean)
    }
}

function formatDate(value) {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? String(value || '—') : date.toLocaleString('zh-CN', { hour12: false })
}

async function signOut() {
    await logoutCurrentAdminAccount()
}

onMounted(async () => {
    startAdminSessionTracking()
    const tasks = []
    if (canCast.value) tasks.push(loadCastDevices())
    if (canBackup.value) tasks.push(loadBackups())
    await Promise.all(tasks)
})
onUnmounted(() => { disposed = true; backupReadSequence++; stopAdminSessionTracking() })
</script>

<template>
  <div class="customer-shell">
    <AdminWindowChrome v-if="nativeAdminSurface" />
    <main class="customer-ops" :class="{ embedded: nativeAdminSurface }">
        <header class="ops-header">
            <button class="ops-back" type="button" @click="returnToDashboard">← <span>返回大屏</span></button>
            <div class="ops-title"><small>ON-SITE OPERATIONS</small><h1>现场操作中心</h1><p>{{ adminSession.user?.displayName }} · {{ adminSession.user?.username }}</p></div>
            <button class="ops-signout" type="button" @click="signOut">退出登录</button>
        </header>

        <section v-if="canCast && Boolean(castStatus) && (castStatus.ffmpegAvailable !== false || castStatus.casting)" class="ops-card cast-card">
            <div class="card-heading"><div><small>DISPLAY</small><h2>启动与投屏</h2><p>选择现场可用的屏幕，把当前大屏画面投送到目标设备。</p></div><span class="state-indicator" :class="{ active: castStatus?.casting }">{{ castStatus?.casting ? '正在投屏' : '现场可用' }}</span></div>
            <div class="cast-controls">
                <label>投屏目标
                    <select v-model="selectedDeviceId" :disabled="!castDevices.length || Boolean(busy)">
                        <option value="" disabled>{{ castDevices.length ? '请选择目标设备' : '尚未发现目标设备' }}</option>
                        <option v-for="device in castDevices" :key="device.id" :value="device.id">{{ device.name }} · {{ device.address }}</option>
                    </select>
                </label>
                <button type="button" class="secondary-action" :disabled="Boolean(busy)" @click="loadCastDevices(true)">{{ busy === 'cast-refresh' ? '搜索中…' : '搜索设备' }}</button>
                <button type="button" class="primary-action" :disabled="Boolean(busy) || !selectedDeviceId" @click="startCasting">{{ busy === 'cast-start' ? '正在连接…' : '开始投屏' }}</button>
                <button type="button" class="secondary-action" :disabled="Boolean(busy) || !castStatus?.casting" @click="stopCasting">停止投屏</button>
            </div>
            <p v-if="castStatus?.session" class="cast-current">当前目标：{{ castStatus.session.deviceName }}<span>· {{ castStatus.session.viewers || 0 }} 个观看端</span></p>
        </section>

        <section v-if="canBackup" class="ops-card backup-card">
            <div class="card-heading"><div><small>RECOVERY</small><h2>备份与下载</h2><p>现场账户可创建并下载备份；配置策略、删除或恢复数据由管理员负责。</p></div><button class="secondary-action" :disabled="Boolean(busy)" @click="loadBackups">刷新清单</button></div>
            <div class="backup-columns">
                <article class="backup-kind">
                    <div class="backup-kind-heading"><div><h3>数据库备份</h3><p>保存当前业务数据库快照</p></div><button class="primary-action" :disabled="Boolean(busy)" @click="createDatabaseBackup">{{ busy === 'database-backup' ? '创建中…' : '立即备份' }}</button></div>
                    <div v-if="databaseBackups.length" class="backup-list">
                        <div v-for="backup in databaseBackups" :key="backup.filename" class="backup-row"><span><strong>{{ backup.filename }}</strong><small>{{ formatDate(backup.createdAt || backup.created_at || backup.timestamp) }}</small></span><a :href="adminApi.databaseBackupDownloadUrl(backup.filename)">下载</a></div>
                    </div>
                    <p v-else class="empty-list">暂无可下载的数据库备份</p>
                </article>
                <article class="backup-kind">
                    <div class="backup-kind-heading"><div><h3>整站灾备包</h3><p>包含平台配置与现场资源</p></div><button class="primary-action" :disabled="Boolean(busy)" @click="createSiteBackup">{{ busy === 'site-backup' ? '打包中…' : '创建灾备包' }}</button></div>
                    <div v-if="siteBackups.length" class="backup-list">
                        <div v-for="backup in siteBackups" :key="backup.filename" class="backup-row"><span><strong>{{ backup.filename }}</strong><small>{{ formatDate(backup.createdAt || backup.created_at || backup.timestamp) }}</small></span><a :href="adminApi.siteBackupDownloadUrl(backup.filename)">下载</a></div>
                    </div>
                    <p v-else class="empty-list">暂无可下载的整站灾备包</p>
                </article>
            </div>
        </section>
        <p v-if="message" class="ops-message" :class="{ failed: failure }" role="status">{{ message }}</p>
        <footer class="ops-footer">权限由系统管理员分配 · 所有数据操作在本机安全会话中执行</footer>
    </main>
  </div>
</template>

<style scoped>
.customer-shell{min-height:100vh;display:flex;flex-direction:column}.customer-shell>.customer-ops{flex:1}
.customer-ops{box-sizing:border-box;min-height:100vh;padding:42px clamp(22px,6vw,96px) 28px;background:#f5f7fb;color:#1e293b;font-family:Inter,"Segoe UI","Microsoft YaHei UI",sans-serif}.customer-ops.embedded{min-height:calc(100vh - 46px);padding-top:32px}.ops-header{display:grid;grid-template-columns:1fr minmax(280px,2fr) 1fr;align-items:center;gap:20px;max-width:1120px;margin:0 auto 28px;padding-bottom:20px;border-bottom:1px solid #e2e8f0}.ops-back,.ops-signout{justify-self:start;padding:8px 14px;border:1px solid #d7e0ec;border-radius:9px;background:#ffffff;color:#475569;font:inherit;font-size:12px;font-weight:600;cursor:pointer;transition:background-color .16s ease,border-color .16s ease,color .16s ease}.ops-back:hover,.ops-signout:hover{background:#eef4ff;border-color:#b2c9eb;color:#1d4ed8}.ops-signout{justify-self:end}.ops-title{text-align:center}.ops-title small,.card-heading small{color:#64748b;font-size:10px;font-weight:600;letter-spacing:.14em}.ops-title h1{margin:6px 0 4px;font-size:23px;font-weight:700;color:#0f172a}.ops-title p{margin:0;color:#64748b;font-size:12px}.ops-card{max-width:1100px;margin:0 auto 18px;padding:22px 24px;border:1px solid #e3e9f2;border-radius:16px;background:#ffffff;box-shadow:0 2px 12px rgba(27,47,79,.04)}.card-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:20px}.card-heading h2{margin:6px 0;font-size:17px;font-weight:700;color:#1e293b}.card-heading p,.backup-kind-heading p{margin:0;color:#64748b;font-size:12px;line-height:1.6}.state-indicator{padding:5px 11px;border:1px solid #dbe4f0;border-radius:999px;background:#f4f7fb;color:#52657c;font-size:11px;font-weight:600;white-space:nowrap}.state-indicator.active{border-color:#bce6ce;color:#0f7b4c;background:#eaf8f0}.cast-plugin-note{margin:16px 0 0;padding:13px 16px;border:1px dashed #cbd7e7;border-radius:11px;background:#f8fafd;color:#52657d;font-size:12.5px;line-height:1.6}.cast-controls{display:grid;grid-template-columns:minmax(260px,1fr) auto auto auto;align-items:end;gap:10px;margin-top:20px}.cast-controls label{display:grid;gap:7px;color:#52657c;font-size:12px;font-weight:500}.cast-controls select{box-sizing:border-box;height:39px;padding:0 12px;border:1px solid #d5dfec;border-radius:9px;background:#fff;color:#1e293b;font:inherit;font-size:12.5px}.primary-action,.secondary-action{height:39px;padding:0 15px;border:1px solid transparent;border-radius:9px;background:#2563eb;color:#ffffff;font:inherit;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap;transition:background-color .16s ease,border-color .16s ease,opacity .16s ease}.primary-action:hover:not(:disabled){background:#1d4ed8}.secondary-action{border-color:#d5dfec;background:#f8fafd;color:#3b4f68}.secondary-action:hover:not(:disabled){background:#edf4ff;border-color:#b2c9eb;color:#1d4ed8}.primary-action:disabled,.secondary-action:disabled{opacity:.48;cursor:default}.cast-current{margin:14px 0 0;color:#475569;font-size:12px}.cast-current span{margin-left:7px;color:#64748b}.backup-columns{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:18px}.backup-kind{min-width:0;padding:18px;border:1px solid #e5ebf3;border-radius:12px;background:#f9fbfe}.backup-kind-heading{display:flex;align-items:center;justify-content:space-between;gap:12px}.backup-kind-heading h3{margin:0 0 4px;font-size:14px;font-weight:700;color:#1e293b}.backup-kind-heading .primary-action{height:34px;padding:0 13px}.backup-list{margin-top:14px;border-top:1px solid #e5ebf3}.backup-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px solid #edf2f7}.backup-row>span{display:grid;gap:4px;min-width:0}.backup-row strong{overflow:hidden;color:#334155;font-size:12px;font-weight:600;text-overflow:ellipsis;white-space:nowrap}.backup-row small{color:#64748b;font-size:11px}.backup-row a{color:#2563eb;font-size:12px;font-weight:600;text-decoration:none;white-space:nowrap}.backup-row a:hover{text-decoration:underline}.empty-list{margin:14px 0 2px;color:#8292a8;font-size:12px}.ops-message{max-width:1100px;margin:14px auto 0;padding:10px 14px;border-radius:10px;background:#eefaf3;color:#0f7b4c;font-size:12.5px}.ops-message.failed{background:#fff3f2;color:#b42318}.ops-footer{max-width:1100px;margin:24px auto 0;color:#8292a8;font-size:11px;text-align:center}@media(max-width:760px){.customer-ops{padding:24px 15px}.ops-header{grid-template-columns:auto 1fr;gap:14px}.ops-title{grid-column:1/-1;grid-row:2;text-align:left}.ops-signout{grid-column:2;grid-row:1}.cast-controls{grid-template-columns:1fr 1fr}.cast-controls label{grid-column:1/-1}.backup-columns{grid-template-columns:1fr}.ops-card{padding:19px}}
</style>
