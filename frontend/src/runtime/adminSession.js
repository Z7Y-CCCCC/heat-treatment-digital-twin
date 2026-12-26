import { reactive, shallowRef } from 'vue'
import { API_BASE } from './backendEndpoint.js'
import { getFactoryScope } from './factoryScope.js'
import { canPage, canAccessAdmin, normalizePagePermissions, allowsRequirement } from '../../../shared/pagePermissions.mjs'
import { apiPermission } from '../../../shared/apiPermissions.mjs'
import { getAdminPageCatalog as localPageCatalog, mergeAdminPageCatalog } from '../../../shared/adminPages.mjs'

export const adminPageCatalog = shallowRef(localPageCatalog())
export function applyAdminPageCatalog(pages) {
    if (mergeAdminPageCatalog(pages)) {
        adminPageCatalog.value = localPageCatalog()
        const old = adminSession.pagePermissions
        const current = Object.fromEntries(adminPageCatalog.value.map(page => [page.key,
            Object.fromEntries(page.actions.map(action => [action, !page.ownerOnly && old[page.key]?.view === true && old[page.key]?.[action] === true]))
        ]))
        adminSession.pagePermissions = normalizePagePermissions(current, { owner: adminSession.user?.role === 'owner' && adminSession.authenticated })
    }
    return adminPageCatalog.value
}
export async function getAdminPageCatalog() {
    const expectedGeneration = generation
    const data = await authRequest('/page-catalog')
    return expectedGeneration === generation ? applyAdminPageCatalog(data.pages) : adminPageCatalog.value
}

export function canAdminPage(key, action = 'view') {
    return adminSession.authenticated && canPage(adminSession.pagePermissions, key, action)
}
export function canOpenAdmin() { return adminSession.authenticated && canAccessAdmin(adminSession.pagePermissions) }
export function canAdminApi(path, method = 'GET', body) {
    return allowsRequirement(apiPermission(path, method, body), {
        owner: adminSession.user?.role === 'owner', active: adminSession.authenticated,
        permissions: adminSession.permissions, pagePermissions: adminSession.pagePermissions
    })
}

export const adminSession = reactive({
    ready: false,
    configured: true,
    authenticated: false,
    displayAuthenticated: false,
    displayOnly: false,
    displayStartupSupported: null,
    user: null,
    pagePermissions: normalizePagePermissions(),
    permissions: { view: false, edit: false, manageUsers: false, launch: false, cast: false, backup: false },
    idleTimeoutMinutes: 30,
    maxSessionHours: 8,
    expiresAt: 0,
    accountSlotId: '',
    sessionRevision: 0,
    lockPending: false,
    serviceUnavailable: false,
    warning: ''
})

// Credentials stay in an HttpOnly cookie. Only the anti-CSRF value is held in
// memory; neither the password nor a login flag/token is saved in Web Storage.
let csrfToken = ''
let generation = 0
let refreshPromise = null
let channel = null
let trackingStarted = false
let pendingLock = false
let pendingLockCsrf = ''
let lastPollAt = 0
let lastTouchAt = 0
let touchTimer = null
let lockPromise = null
let pollTimer = null
let activityHandler = null
let displayBootstrapPromise = null
let sessionTransitionDepth = 0

export function setAdminSessionTransition(active) {
    if (active) sessionTransitionDepth += 1
    else sessionTransitionDepth = Math.max(0, sessionTransitionDepth - 1)
}

function permissionsForRole(role) {
    const administrator = role === 'owner'
    const customer = role === 'customer' || role === 'editor'
    return {
        view: ['owner', 'customer', 'editor', 'viewer'].includes(role),
        edit: administrator,
        manageUsers: administrator,
        launch: administrator || customer,
        cast: administrator || customer,
        backup: administrator || customer
    }
}

function applySession(data, expectedGeneration = generation) {
    if (expectedGeneration !== generation) return
    const hasAccess = data?.authenticated === true || data?.displayAuthenticated === true
    const readOnlyDisplay = data?.displayOnly === true && data.authenticated === false && data.displayAuthenticated === true
        && data.user?.role === 'display' && data.permissions?.view === true && data.permissions?.launch === true
        && !data.permissions.edit && !data.permissions.manageUsers && !data.permissions.cast && !data.permissions.backup
    if (!data || typeof data.configured !== 'boolean' || typeof data.authenticated !== 'boolean'
        || (hasAccess && ((!data.configured && !readOnlyDisplay) || !data.user || typeof (data.user.id || data.user.username) !== 'string'
            || !data.user.role || typeof data.csrfToken !== 'string' || !data.csrfToken))
        || (data.authenticated && data.displayAuthenticated === false)) {
        adminSession.serviceUnavailable = true
        throw Object.assign(new Error('后台会话状态响应异常，请稍后重试'), { code: 'ADMIN_SERVICE_UNAVAILABLE' })
    }
    if (data.pageCatalog) applyAdminPageCatalog(data.pageCatalog)
    adminSession.ready = true
    adminSession.configured = data.configured !== false
    adminSession.authenticated = data.authenticated === true
    adminSession.displayOnly = readOnlyDisplay
    adminSession.displayAuthenticated = data.displayAuthenticated === true
        || (data.displayAuthenticated === undefined && data.authenticated === true)
    adminSession.user = adminSession.displayAuthenticated || adminSession.authenticated ? data.user || null : null
    try {
        adminSession.pagePermissions = adminSession.authenticated
            ? normalizePagePermissions(data.pagePermissions, { owner: data.user?.role === 'owner' }) : normalizePagePermissions()
    } catch { adminSession.pagePermissions = normalizePagePermissions() }
    const fallbackPermissions = adminSession.displayAuthenticated || adminSession.authenticated ? permissionsForRole(data.user?.role) : null
    adminSession.permissions = fallbackPermissions ? { ...fallbackPermissions, ...(data.permissions || {}),
        edit: adminSession.authenticated && (data.permissions?.edit ?? fallbackPermissions.edit),
        manageUsers: adminSession.authenticated && (data.permissions?.manageUsers ?? fallbackPermissions.manageUsers) }
        : { view: false, edit: false, manageUsers: false, launch: false, cast: false, backup: false }
    adminSession.idleTimeoutMinutes = data.idleTimeoutMinutes || 30
    adminSession.maxSessionHours = data.maxSessionHours || 8
    adminSession.expiresAt = data.expiresAt || 0
    const previousSlot = adminSession.accountSlotId
    const existingSlot = previousSlot === 'main' || /^[a-f0-9]{24}$/.test(previousSlot) ? previousSlot : ''
    adminSession.accountSlotId = String(data.accountSlotId || (adminSession.displayAuthenticated || adminSession.authenticated ? existingSlot || 'main' : ''))
    const nextCsrfToken = adminSession.displayAuthenticated || adminSession.authenticated ? data.csrfToken || '' : ''
    // A password change can replace credentials without changing username or
    // account slot. Publish a non-secret epoch so the native handoff renews too.
    if (csrfToken !== nextCsrfToken) adminSession.sessionRevision++
    csrfToken = nextCsrfToken
    adminSession.serviceUnavailable = false
    adminSession.warning = ''
}

function clearSession(message = '') {
    generation += 1
    csrfToken = ''
    adminSession.authenticated = false
    adminSession.displayAuthenticated = false
    adminSession.displayOnly = false
    adminSession.user = null
    adminSession.pagePermissions = normalizePagePermissions()
    adminSession.permissions = { view: false, edit: false, manageUsers: false, launch: false, cast: false, backup: false }
    adminSession.expiresAt = 0
    adminSession.accountSlotId = ''
    adminSession.warning = message
    window.clearTimeout(touchTimer)
    touchTimer = null
}

function clearAdminAccess() {
    generation += 1
    adminSession.authenticated = false
    adminSession.pagePermissions = normalizePagePermissions()
    adminSession.permissions = { ...adminSession.permissions, edit: false, manageUsers: false }
    window.clearTimeout(touchTimer)
    touchTimer = null
}

async function authRequest(path, { method = 'GET', body } = {}, csrf = csrfToken) {
    const requestGeneration = generation
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), 10000)
    try {
        const response = await window.fetch(`${API_BASE}/admin-auth${path}`, {
            method,
            credentials: 'include',
            cache: 'no-store',
            signal: controller.signal,
            headers: {
                'X-Admin-Request': '1',
                ...(body ? { 'Content-Type': 'application/json' } : {}),
                ...(csrf ? { 'X-CSRF-Token': csrf } : {})
            },
            ...(body ? { body: JSON.stringify(body) } : {})
        })
        let data
        try { data = await response.json() }
        catch { throw Object.assign(new Error('后台安全服务响应异常，请稍后重试'), { code: 'ADMIN_SERVICE_UNAVAILABLE', status: response.status }) }
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw Object.assign(new Error('后台安全服务响应异常，请稍后重试'), { code: 'ADMIN_SERVICE_UNAVAILABLE', status: response.status })
        if (sessionTransitionDepth === 0 && !response.ok && data.code === 'ADMIN_AUTH_REQUIRED' && requestGeneration === generation) {
            if (adminSession.displayAuthenticated) void refreshAdminSession()
            else clearSession('后台会话已失效，请重新输入密码')
        }
        if (!response.ok) throw Object.assign(new Error(data.error || '后台安全服务暂不可用'), {
            code: data.code,
            status: response.status,
            retryAfterSeconds: Number(data.retryAfterSeconds || response.headers.get('Retry-After')) || 0
        })
        return data
    } catch (error) {
        if (sessionTransitionDepth === 0 && requestGeneration === generation && (error.name === 'AbortError' || error instanceof TypeError || error.status >= 500 || error.code === 'ADMIN_SERVICE_UNAVAILABLE')) {
            adminSession.serviceUnavailable = true
        }
        if (error.name === 'AbortError' || error instanceof TypeError) {
            throw new Error('无法连接后台安全服务，请检查服务状态后重试')
        }
        throw error
    } finally {
        window.clearTimeout(timer)
    }
}

function broadcast(type, warning = '') {
    channel?.postMessage({ type, warning })
}

function confirmPendingLock() {
    if (lockPromise) return lockPromise
    lockPromise = performPendingLock().finally(() => { lockPromise = null })
    return lockPromise
}

async function performPendingLock() {
    try {
        // A concurrent window may have renewed the cookie before the lock request.
        const current = await authRequest('/session')
        const locked = await authRequest('/lock', { method: 'POST' }, current.csrfToken || pendingLockCsrf)
        pendingLock = false
        adminSession.lockPending = false
        pendingLockCsrf = ''
        applySession(locked)
        broadcast('locked')
        return true
    } catch (error) {
        if (error.status === 401 && error.code === 'ADMIN_AUTH_REQUIRED') {
            // An expired cookie cannot revoke another window's active session.
            // A definitive refusal must allow re-authentication; network failures
            // remain pending and fail closed until the server can confirm a lock.
            pendingLock = false
            adminSession.lockPending = false
            pendingLockCsrf = ''
            adminSession.warning = error.message
            broadcast('lock-rejected', error.message)
            return false
        }
        adminSession.warning = '页面已锁定，但服务器尚未确认。请恢复连接并点击“重试锁定”，确认成功后再离开。'
        return false
    }
}

export async function refreshAdminSession({ force = false } = {}) {
    if (sessionTransitionDepth > 0 && !force) return null
    if (refreshPromise) return refreshPromise
    const expectedGeneration = generation
    refreshPromise = (async () => {
        if (pendingLock) return confirmPendingLock()
        try {
            const nativeDisplayOwner = window.chrome?.webview?.postMessage
                && new URLSearchParams(window.location.search).get('embedded') === 'unity'
                && new URLSearchParams(window.location.search).get('surface') !== 'overlay'
            // On native cold start, obtain the display cookie before the first
            // session read. Do not spend one round trip confirming anonymity.
            if (!adminSession.ready && nativeDisplayOwner && adminSession.displayStartupSupported !== false) {
                try { await bootstrapDisplayAccess() }
                catch (error) { if (adminSession.displayStartupSupported !== false) throw error }
            }
            let data = await authRequest('/session')
            if (data?.displayAuthenticated === false && nativeDisplayOwner
                && adminSession.displayStartupSupported !== false) {
                await bootstrapDisplayAccess()
                data = await authRequest('/session')
            }
            applySession(data, expectedGeneration)
            return data
        } catch (error) {
            if (expectedGeneration === generation) {
                if (adminSession.displayAuthenticated) adminSession.warning = error.message
                else clearSession(error.message)
                adminSession.ready = true
            }
            return null
        }
    })().finally(() => { refreshPromise = null })
    return refreshPromise
}

export async function unlockAdmin(password, setup = false, username = 'admin') {
    if (pendingLock && !(await confirmPendingLock()) && pendingLock) throw new Error(adminSession.warning)
    const expectedGeneration = ++generation
    const data = await authRequest(setup ? '/setup' : '/login', { method: 'POST', body: { password, username } })
    applySession(data, expectedGeneration)
    lastTouchAt = Date.now()
    broadcast('changed')
}

export async function listAdminAccounts() {
    const data = await authRequest('/accounts')
    const accounts = data.accounts || []
    const known = new Set(accounts.map(account => account.user?.username))
    return [...accounts, ...(data.recentUsernames || []).filter(username => !known.has(username)).map(username => ({
        slotId: `remembered:${username}`, user: { username, displayName: username }, needsLogin: true
    }))]
}

export async function listAdminLoginChoices() {
    const data = await authRequest('/accounts')
    return { accounts: data.accounts || [], recentUsernames: data.recentUsernames || [], lastUsername: data.lastUsername || '' }
}

export async function addAdminAccount(slotId, username, password) {
    const expectedGeneration = ++generation
    const data = await authRequest('/accounts/login', {
        method: 'POST',
        body: { slotId, username, password }
    }, '')
    applySession(data, expectedGeneration)
    lastTouchAt = Date.now()
    broadcast('changed')
    return data
}

export async function activateAdminAccount(slotId, csrfForAccount) {
    const expectedGeneration = ++generation
    const data = await authRequest('/accounts/activate', {
        method: 'POST',
        body: { slotId }
    }, csrfForAccount)
    applySession(data, expectedGeneration)
    lastTouchAt = Date.now()
    broadcast('changed')
    return data
}

export async function logoutCurrentAdminAccount() {
    const expectedGeneration = ++generation
    let data = await authRequest('/accounts/logout', { method: 'POST' })
    if (window.chrome?.webview?.postMessage && new URLSearchParams(window.location.search).get('embedded') === 'unity')
        data = await authRequest('/session') // Independent read-only display survives admin sign-out.
    applySession(data, expectedGeneration)
    broadcast('changed')
    return data
}

export async function lockAdmin() {
    pendingLockCsrf = csrfToken || pendingLockCsrf
    pendingLock = true
    adminSession.lockPending = true
    clearAdminAccess()
    broadcast('lock-pending')
    return confirmPendingLock()
}

export async function saveAdminSecuritySettings(idleTimeoutMinutes) {
    const expectedGeneration = generation
    const data = await authRequest('/settings', { method: 'PUT', body: { idleTimeoutMinutes } })
    applySession(data, expectedGeneration)
    broadcast('changed')
}

export async function changeAdminPassword(currentPassword, newPassword) {
    const expectedGeneration = generation
    const data = await authRequest('/password', { method: 'PUT', body: { currentPassword, newPassword } })
    applySession(data, expectedGeneration)
    broadcast('changed')
}

export async function listPlatformUsers() {
    return (await authRequest('/users')).users || []
}

export async function createPlatformUser(input) {
    return (await authRequest('/users', { method: 'POST', body: input })).user
}

export async function updatePlatformUser(id, input) {
    return (await authRequest(`/users/${encodeURIComponent(id)}`, { method: 'PUT', body: input })).user
}

export async function deletePlatformUser(id) {
    return authRequest(`/users/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function issueNativeSessionTicket() {
    const data = await authRequest(adminSession.authenticated || adminSession.displayStartupSupported === false
        ? '/native-ticket' : '/native-display-ticket', { method: 'POST', body: {} })
    return data.ticket
}

export async function createAdminSessionHandoffTicket() {
    if (!adminSession.authenticated) return ''
    const data = await authRequest('/handoff-ticket', { method: 'POST', body: {} })
    return typeof data?.handoffToken === 'string' ? data.handoffToken : ''
}

export async function exchangeAdminSessionHandoffTicket(handoffToken) {
    if (!handoffToken || typeof handoffToken !== 'string') return null
    const expectedGeneration = ++generation
    const data = await authRequest('/handoff-exchange', { method: 'POST', body: { handoffToken } }, '')
    applySession(data, expectedGeneration)
    lastTouchAt = Date.now()
    broadcast('changed')
    return data
}

export async function bootstrapDisplayAccess() {
    if (!displayBootstrapPromise) displayBootstrapPromise = (async () => {
        let data
        try { data = await authRequest('/display-bootstrap', { method: 'POST', body: {} }) }
        catch (error) {
            if (error.status === 404 || error.status === 501) adminSession.displayStartupSupported = false
            throw error
        }
        if (data?.success !== true || data.displayOnly !== true) throw new Error('数据服务尚未支持免登录展示，请更新数据服务后重试')
        adminSession.displayStartupSupported = true
        broadcast('changed')
        return data
    })().finally(() => { displayBootstrapPromise = null })
    return displayBootstrapPromise
}

export async function adminFetch(input, options = {}) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, window.location.href)
    const backend = new URL(API_BASE)
    if (url.origin !== backend.origin || !url.pathname.startsWith('/api/')) return window.fetch(input, options)
    const headers = new Headers(options.headers || (input instanceof Request ? input.headers : undefined))
    const method = String(options.method || (input instanceof Request ? input.method : 'GET')).toUpperCase()
    // UX preflight only; the server independently enforces the same policy.
    // Never send a draft from a stale page after its permission was revoked.
    if (adminSession.ready && !['GET', 'HEAD', 'OPTIONS'].includes(method)
        && !url.pathname.startsWith('/api/admin-auth') && !url.pathname.startsWith('/api/license')) {
        let body
        try { if (typeof options.body === 'string') body = JSON.parse(options.body) } catch { /* server validates malformed JSON */ }
        if (!canAdminApi(url.pathname, method, body)) return new Response(JSON.stringify({
            success: false, code: 'ADMIN_PERMISSION_DENIED', error: '当前账户没有此页面的操作权限'
        }), { status: adminSession.authenticated ? 403 : 401, headers: { 'Content-Type': 'application/json' } })
    }
    const surfacePath = window.location.pathname
    const displaySurface = surfacePath === '/overlay' || surfacePath === '/site'
    const factoryId = displaySurface
        ? new URLSearchParams(window.location.search).get('factoryId') || ''
        : getFactoryScope()
    if (factoryId && !headers.has('X-Factory-ID')) headers.set('X-Factory-ID', factoryId)
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfToken) headers.set('X-CSRF-Token', csrfToken)
    const expectedGeneration = generation
    const response = await window.fetch(input, { ...options, headers, credentials: 'include' })
    if (response.status === 401 && sessionTransitionDepth === 0) {
        const data = await response.clone().json().catch(() => ({}))
        if (data.code === 'ADMIN_AUTH_REQUIRED' && generation === expectedGeneration) {
            if (adminSession.displayAuthenticated) void refreshAdminSession()
            else clearSession('后台会话已失效，请重新输入密码')
        }
    }
    return response
}

function workspaceIsVisible() {
    if (document.visibilityState === 'hidden') return false
    const workspace = document.querySelector('[data-admin-workspace]')
    if (workspace) return !workspace.classList.contains('unity-dashboard-tab')
    return false
}

async function touchSession() {
    touchTimer = null
    if (sessionTransitionDepth > 0 || !adminSession.authenticated || pendingLock || !workspaceIsVisible()) return
    const expectedGeneration = generation
    lastTouchAt = Date.now()
    try {
        const data = await authRequest('/touch', { method: 'POST' })
        applySession(data, expectedGeneration)
    } catch (error) {
        if (generation === expectedGeneration) {
            // A failed heartbeat is not proof of logout. Keep the last confirmed
            // display identity; only an authoritative session snapshot can revoke
            // it. API writes are still independently checked by the server.
            adminSession.warning = error.message
            if (error.status === 401 || error.status === 403) await refreshAdminSession()
        }
    }
}

export function startAdminSessionTracking() {
    if (trackingStarted) return stopAdminSessionTracking
    trackingStarted = true
    if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel('digital-twin-admin-access')
        channel.onmessage = ({ data }) => {
            if (data?.type === 'lock-pending') {
                pendingLockCsrf = csrfToken || pendingLockCsrf
                pendingLock = true
                adminSession.lockPending = true
                clearAdminAccess()
            } else if (data?.type === 'locked' || data?.type === 'lock-rejected') {
                pendingLock = false
                pendingLockCsrf = ''
                adminSession.lockPending = false
                adminSession.warning = data.type === 'lock-rejected' ? String(data.warning || '请重新解锁后再次锁定后台') : ''
                void refreshAdminSession()
            }
            else if (data?.type === 'changed') {
                // Another WebView changed the active cookie. Discard an older
                // in-flight poll, then fetch the newly selected identity.
                generation += 1
                const pending = refreshPromise
                void (async () => {
                    if (pending) await pending
                    await refreshAdminSession()
                })()
            }
        }
    }
    activityHandler = event => {
        if (!event.isTrusted || !adminSession.authenticated || !workspaceIsVisible()) return
        if (Date.now() - lastTouchAt >= 10000) touchSession()
        else if (!touchTimer) touchTimer = window.setTimeout(touchSession, 10000 - (Date.now() - lastTouchAt))
    }
    for (const eventName of ['pointerdown', 'pointermove', 'keydown', 'wheel']) {
        window.addEventListener(eventName, activityHandler, { capture: true, passive: true })
    }
    window.addEventListener('focus', handleWindowFocus)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    pollTimer = window.setInterval(() => {
        if (sessionTransitionDepth > 0) return
        const now = Date.now()
        if ((adminSession.authenticated || adminSession.displayAuthenticated || pendingLock || adminSession.serviceUnavailable)
            && (now - lastPollAt >= 10000 || (adminSession.authenticated && now >= adminSession.expiresAt))) {
            lastPollAt = now
            refreshAdminSession()
        }
    }, 1000)
    return stopAdminSessionTracking
}

function handleWindowFocus() {
    if (sessionTransitionDepth > 0) return
    refreshAdminSession()
}

function handleVisibilityChange() {
    if (sessionTransitionDepth > 0) return
    if (document.visibilityState === 'visible') refreshAdminSession()
}

export function stopAdminSessionTracking() {
    if (!trackingStarted) return
    trackingStarted = false
    for (const eventName of ['pointerdown', 'pointermove', 'keydown', 'wheel']) {
        window.removeEventListener(eventName, activityHandler, { capture: true })
    }
    window.removeEventListener('focus', handleWindowFocus)
    document.removeEventListener('visibilitychange', handleVisibilityChange)
    window.clearInterval(pollTimer)
    window.clearTimeout(touchTimer)
    pollTimer = null
    touchTimer = null
    activityHandler = null
    channel?.close()
    channel = null
}
