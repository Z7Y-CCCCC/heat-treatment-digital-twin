const assert = require('assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createRunDirectory } = require('./integration-test-utils.cjs');
const { createAdminAuth } = require('../services/adminAuth');

const runDirectory = createRunDirectory('admin-auth');
process.env.APP_DATA_DIR = path.join(runDirectory, 'http-data');
process.env.LICENSE_ENFORCE = 'false';
delete process.env.ADMIN_API_TOKEN;
delete process.env.MCP_API_TOKEN;
const password = crypto.randomBytes(24).toString('base64url');
const replacementPassword = crypto.randomBytes(24).toString('base64url');
const checks = [];

async function chineseAccountChecks() {
    const dataDir = path.join(runDirectory, 'chinese-account-data');
    const service = createAdminAuth({ dataDir });
    const six = crypto.randomBytes(3).toString('hex');
    const changedSix = `${six.slice(0, 5)}${six[5] === 'a' ? 'b' : 'a'}`;
    const owner = await service.setup(six, 'six-setup');
    const create = input => service.createUser(owner.token, owner.status.csrfToken,
        { username: '普通用户1', role: 'customer', password: six, ...input });
    for (const username of ['张', '无效 用户', '车'.repeat(33), '1用户', '用户<script>', 'ADMIN']) {
        await assert.rejects(create({ username }), { code: 'ADMIN_USER_FORMAT' });
    }
    for (const password of ['12345', '      ', 'x'.repeat(129)]) {
        await assert.rejects(create({ password }), { code: 'ADMIN_PASSWORD_FORMAT' });
    }
    const user = await create({ username: ' 普通用户1 ' });
    assert.equal(user.username, '普通用户1');
    await create({ username: '张三' });
    await create({ username: '车'.repeat(32) });
    await create({ username: 'Workshop_A' });
    await create({ username: '值班员_A-1' });
    await assert.rejects(create({ username: ' 普通用户1 ' }), { code: 'ADMIN_USER_EXISTS' });
    await assert.rejects(create({ username: 'workshop_A' }), { code: 'ADMIN_USER_EXISTS' });
    await assert.rejects(create({ username: '值班员_a-1' }), { code: 'ADMIN_USER_EXISTS' });
    const login = await service.login(six, 'chinese-login', '', '普通用户1');
    assert.equal(login.status.user.id, user.id);
    assert.equal(login.status.user.role, 'customer');
    assert.equal(login.status.permissions.manageUsers, false);
    assert.throws(() => service.listUsers(login.token, login.status.csrfToken), { code: 'ADMIN_PERMISSION_DENIED' });
    assert.equal((await service.login(six, 'ascii-login', '', 'WORKSHOP_A')).status.user.username, 'workshop_a');
    assert.equal((await service.login(six, 'mixed-login', '', '值班员_A-1')).status.user.username, '值班员_a-1');
    await assert.rejects(service.login('12345', 'short-login', '', '普通用户1'), { code: 'ADMIN_PASSWORD_FORMAT' });
    await assert.rejects(service.changePassword(login.token, login.status.csrfToken, six, '12345', 'short-change'), { code: 'ADMIN_PASSWORD_FORMAT' });
    const changed = await service.changePassword(login.token, login.status.csrfToken, six, changedSix, 'six-change');
    assert.equal(changed.status.user.username, '普通用户1');
    assert.equal(service.status(login.token).authenticated, false);
    await assert.rejects(service.login(six, 'old-six', '', '普通用户1'), { code: 'ADMIN_PASSWORD_INVALID' });
    await assert.rejects(service.updateUser(owner.token, owner.status.csrfToken, user.id,
        { enabled: true, password: '12345' }), { code: 'ADMIN_PASSWORD_FORMAT' });
    // Re-read the credential file, not just in-memory accounts. Chinese names
    // must never make the next service start reject its security configuration.
    const reloaded = createAdminAuth({ dataDir });
    assert.equal((await reloaded.login(changedSix, 'reloaded-chinese', '', '普通用户1')).status.user.id, user.id);
    const reloadedOwner = await reloaded.login(six, 'reloaded-owner');
    await reloaded.updateUser(reloadedOwner.token, reloadedOwner.status.csrfToken, user.id, { enabled: true, password: six });
    assert.equal((await reloaded.login(six, 'reset-six', '', '普通用户1')).status.authenticated, true);
    await assert.rejects(reloaded.login(changedSix, 'pre-reset-six', '', '普通用户1'), { code: 'ADMIN_PASSWORD_INVALID' });
    const saved = fs.readFileSync(path.join(dataDir, 'admin-security.json'), 'utf8');
    assert.equal(saved.includes(`"password": "${six}"`), false);
    checks.push('Chinese, mixed and legacy ASCII accounts: six-character setup/create/login/change/reset, duplicate checks and credential reload');
}

async function serviceChecks() {
    let time = 100000;
    const dataDir = path.join(runDirectory, 'service-data');
    const service = createAdminAuth({ dataDir, now: () => time });
    assert.equal(service.status('').configured, false);
    assert.throws(() => service.requireSession('', ''), { code: 'ADMIN_AUTH_REQUIRED' });
    await assert.rejects(service.setup('short', 'local'), { code: 'ADMIN_PASSWORD_FORMAT' });
    const first = await service.setup(password, 'local');
    assert.equal(first.status.authenticated, true);
    await assert.rejects(service.setup(replacementPassword, 'local'), { code: 'ADMIN_ALREADY_CONFIGURED' });
    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'admin-security.json'), 'utf8'));
    assert.equal(stored.password.hash.length, 128);
    assert.equal(JSON.stringify(stored).includes(password), false);
    assert.equal('password' in first.status, false);
    checks.push('first-run setup, salted password hash, no credential leakage');

    assert.throws(() => service.touch(first.token, 'invalid'), { code: 'ADMIN_CSRF_INVALID' });
    for (const value of [0, 481, -1, 1.5, '30', null]) {
        assert.throws(() => service.updateSettings(first.token, first.status.csrfToken, value), { code: 'ADMIN_IDLE_FORMAT' });
    }
    service.updateSettings(first.token, first.status.csrfToken, 5);
    for (let i = 0; i < 29; i++) {
        time += 10000;
        assert.equal(service.status(first.token).authenticated, true);
    }
    time += 10000;
    assert.equal(service.status(first.token).authenticated, false);
    assert.equal(service.status(first.token).displayAuthenticated, true);
    assert.equal(service.status(first.token).permissions.edit, false);
    assert.doesNotThrow(() => service.requireSession(first.token, first.status.csrfToken, { permission: 'view' }));
    assert.throws(() => service.requireSession(first.token, first.status.csrfToken, { permission: 'edit' }), { code: 'ADMIN_AUTH_REQUIRED' });
    checks.push('idle timeout locks admin edits while the authenticated display remains visible');

    const active = await service.login(password, 'local');
    time += 4 * 60000;
    service.touch(active.token, active.status.csrfToken);
    time += 4 * 60000;
    assert.equal(service.status(active.token).authenticated, true);
    time += 60000;
    assert.equal(service.status(active.token).authenticated, false);
    const bounded = await service.login(password, 'local');
    const deadline = bounded.status.absoluteExpiresAt;
    while (time + 4 * 60000 < deadline) {
        time += 4 * 60000;
        service.touch(bounded.token, bounded.status.csrfToken);
    }
    time = deadline;
    assert.equal(service.status(bounded.token).authenticated, false);
    assert.equal(service.status(bounded.token).displayAuthenticated, true);
    checks.push('real admin activity renews idle time; eight-hour admin limit does not blank display');

    const windowA = await service.login(password, 'local');
    const windowB = await service.login(password, 'local');
    service.lock(windowA.token, windowA.status.csrfToken);
    assert.equal(service.status(windowA.token).authenticated, false);
    assert.equal(service.status(windowB.token).authenticated, false);
    assert.equal(service.status(windowA.token).displayAuthenticated, true);
    assert.equal(service.status(windowB.token).displayAuthenticated, true);
    checks.push('manual lock removes admin privileges from every window, not display access');

    const lockOwner = await service.login(password, 'lock-race');
    const pendingLogin = service.login(password, 'pending-login');
    service.lock(lockOwner.token, lockOwner.status.csrfToken);
    await assert.rejects(pendingLogin, { code: 'ADMIN_AUTH_REQUIRED' });
    checks.push('manual lock cancels password verification already in flight');

    const stale = await service.login(password, 'stale-window');
    time += 4 * 60000;
    const stillActive = await service.login(password, 'active-window');
    time += 60000;
    assert.throws(() => service.lock(stale.token, stale.status.csrfToken), { code: 'ADMIN_AUTH_REQUIRED' });
    assert.equal(service.status(stillActive.token).authenticated, true);
    service.lock(stillActive.token, stillActive.status.csrfToken);
    assert.equal(service.lock(stillActive.token, stillActive.status.csrfToken).authenticated, false);
    checks.push('an expired window cannot falsely confirm that other active sessions were locked');

    const changing = await service.login(password, 'local');
    const other = await service.login(password, 'local');
    await assert.rejects(service.changePassword(changing.token, changing.status.csrfToken, 'wrong-password', replacementPassword, 'local'), { code: 'ADMIN_PASSWORD_INVALID' });
    const changed = await service.changePassword(changing.token, changing.status.csrfToken, password, replacementPassword, 'local');
    assert.equal(service.status(changed.token).authenticated, true);
    assert.equal(service.status(changing.token).authenticated, false);
    assert.equal(service.status(other.token).authenticated, false);
    await assert.rejects(service.login(password, 'old-password-test'), { code: 'ADMIN_PASSWORD_INVALID' });
    const restarted = createAdminAuth({ dataDir, now: () => time });
    assert.equal(restarted.status(changed.token).authenticated, true);
    assert.equal(restarted.status('').configured, true);
    assert.equal(restarted.status('').idleTimeoutMinutes, 5);
    assert.equal((await restarted.login(replacementPassword, 'local')).status.authenticated, true);
    checks.push('password changes revoke old sessions; restart preserves settings and the valid replacement session');

    const owner = await restarted.login(replacementPassword, 'owner-users');
    const viewerAccount = await restarted.createUser(owner.token, owner.status.csrfToken,
        { username: 'viewer_one', displayName: '值班查看员', role: 'viewer', password });
    const customerAccount = await restarted.createUser(owner.token, owner.status.csrfToken,
        { username: 'customer_one', displayName: '现场操作员', role: 'customer', password });
    assert.equal(restarted.listUsers(owner.token, owner.status.csrfToken).length, 2);
    assert.equal('password' in restarted.listUsers(owner.token, owner.status.csrfToken)[0], false);
    const viewer = await restarted.login(password, 'viewer-login', '', 'viewer_one');
    const customer = await restarted.login(password, 'customer-login', '', 'customer_one');
    assert.equal(viewer.status.user.role, 'viewer');
    assert.equal(customer.status.permissions.launch, true);
    assert.throws(() => restarted.createNativeTicket(viewer.token, viewer.status.csrfToken), { code: 'ADMIN_PERMISSION_DENIED' });
    assert.throws(() => restarted.requireSession(viewer.token, viewer.status.csrfToken, { permission: 'edit' }), { code: 'ADMIN_PERMISSION_DENIED' });
    assert.throws(() => restarted.listUsers(customer.token, customer.status.csrfToken), { code: 'ADMIN_PERMISSION_DENIED' });
    await restarted.updateUser(owner.token, owner.status.csrfToken, viewerAccount.id,
        { displayName: '现场操作员', role: 'customer', enabled: true });
    assert.equal(restarted.status(viewer.token).authenticated, false);
    assert.equal(restarted.status(viewer.token).displayAuthenticated, false);
    assert.throws(() => restarted.requireSession(viewer.token, viewer.status.csrfToken), { code: 'ADMIN_AUTH_REQUIRED' });
    const promoted = await restarted.login(password, 'viewer-login', '', 'viewer_one');
    assert.equal(promoted.status.permissions.launch, true);
    restarted.deleteUser(owner.token, owner.status.csrfToken, viewerAccount.id);
    assert.equal(restarted.status(promoted.token).authenticated, false);
    await restarted.updateUser(owner.token, owner.status.csrfToken, customerAccount.id,
        { displayName: '现场操作员', role: 'customer', enabled: false });
    assert.equal(restarted.status(customer.token).authenticated, false);
    await assert.rejects(restarted.login(password, 'disabled-login', '', 'customer_one'), { code: 'ADMIN_PASSWORD_INVALID' });
    const nativeTicket = restarted.createNativeTicket(owner.token, owner.status.csrfToken);
    assert.match(nativeTicket.ticket, /^[a-f0-9]{64}$/);
    const nativeSession = restarted.exchangeNativeTicket(nativeTicket.ticket);
    assert.equal(nativeSession.status.authenticated, true);
    assert.equal(nativeSession.status.user.id, 'owner');
    assert.throws(() => restarted.exchangeNativeTicket(nativeTicket.ticket), { code: 'NATIVE_TICKET_INVALID' });
    const revokedTicket = restarted.createNativeTicket(owner.token, owner.status.csrfToken);
    restarted.lock(owner.token, owner.status.csrfToken);
    assert.throws(() => restarted.exchangeNativeTicket(revokedTicket.ticket), { code: 'NATIVE_TICKET_INVALID' });
    assert.equal(restarted.status(nativeSession.token).displayAuthenticated, true);
    const unlockedOwner = await restarted.login(replacementPassword, 'owner-unlock', owner.token);
    assert.equal(restarted.status(nativeSession.token).displayAuthenticated, true);
    restarted.logout(unlockedOwner.token, unlockedOwner.status.csrfToken);
    assert.equal(restarted.status(nativeSession.token).displayAuthenticated, false);
    checks.push('single-use short-lived native handoff tickets enforce launch permission and session revocation');
    const persistedUsers = createAdminAuth({ dataDir, now: () => time });
    const persistedOwner = await persistedUsers.login(replacementPassword, 'owner-after-restart');
    assert.equal(persistedUsers.listUsers(persistedOwner.token, persistedOwner.status.csrfToken).length, 1);
    checks.push('named users, viewer/customer permissions, revocation and persistence');

    for (let i = 0; i < 4; i++) {
        await assert.rejects(restarted.login('wrong-password', 'brute-force'), { code: 'ADMIN_PASSWORD_INVALID' });
    }
    await assert.rejects(restarted.login('wrong-password', 'brute-force'), { code: 'ADMIN_RATE_LIMITED' });
    await assert.rejects(restarted.login(replacementPassword, 'brute-force'), { code: 'ADMIN_RATE_LIMITED' });
    time += 60000;
    assert.equal((await restarted.login(replacementPassword, 'brute-force')).status.authenticated, true);
    checks.push('failed-password throttling and recovery without real-time sleeps');

    const racing = createAdminAuth({ dataDir: path.join(runDirectory, 'race-data') });
    const setupResults = await Promise.allSettled([racing.setup(password, 'one'), racing.setup(replacementPassword, 'two')]);
    assert.equal(setupResults.filter(item => item.status === 'fulfilled').length, 1);
    const damagedDir = path.join(runDirectory, 'damaged-data');
    fs.mkdirSync(damagedDir, { recursive: true });
    fs.writeFileSync(path.join(damagedDir, 'admin-security.json'), '{}');
    assert.throws(() => createAdminAuth({ dataDir: damagedDir }), { code: 'ADMIN_CONFIG_UNAVAILABLE' });
    checks.push('setup races and damaged credentials fail closed');

    // Cross-backend same-credential session handoff (display <-> collector switch)
    let handoffTime = 2000000;
    const sourceDir = path.join(runDirectory, 'handoff-source');
    const targetSameDir = path.join(runDirectory, 'handoff-target-same');
    const targetDiffDir = path.join(runDirectory, 'handoff-target-diff');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(targetSameDir, { recursive: true });
    fs.mkdirSync(targetDiffDir, { recursive: true });
    const sourceAuth = createAdminAuth({ dataDir: sourceDir, now: () => handoffTime });
    const sourceOwner = await sourceAuth.setup(password, 'handoff-src');
    const createdCustomer = await sourceAuth.createUser(sourceOwner.token, sourceOwner.status.csrfToken, {
        username: 'handoff_op', displayName: '交接操作员', role: 'customer', password: replacementPassword
    });
    fs.copyFileSync(path.join(sourceDir, 'admin-security.json'), path.join(targetSameDir, 'admin-security.json'));
    const targetSameAuth = createAdminAuth({ dataDir: targetSameDir, now: () => handoffTime });
    const targetDiffAuth = createAdminAuth({ dataDir: targetDiffDir, now: () => handoffTime });
    await targetDiffAuth.setup(replacementPassword, 'handoff-diff');

    // Display-only session must never mint a handoff ticket
    const displaySession = sourceAuth.bootstrapDisplay();
    assert.throws(() => sourceAuth.createHandoffTicket(displaySession.token, displaySession.status.csrfToken), { code: 'ADMIN_AUTH_REQUIRED' });

    // Owner handoff succeeds on matching credentials, stays single-use, and never extends absolute expiry
    handoffTime += 10 * 60 * 1000;
    const ownerHandoff = sourceAuth.createHandoffTicket(sourceOwner.token, sourceOwner.status.csrfToken, 'main');
    assert.ok(ownerHandoff.handoffToken.includes('.'));
    const exchangedOwner = targetSameAuth.exchangeHandoffTicket(ownerHandoff.handoffToken);
    assert.equal(exchangedOwner.status.authenticated, true);
    assert.equal(exchangedOwner.status.user.role, 'owner');
    assert.equal(exchangedOwner.slotId, 'main');
    assert.equal(exchangedOwner.status.absoluteExpiresAt, sourceOwner.status.absoluteExpiresAt, 'handoff must not extend absolute expiry');
    assert.throws(() => targetSameAuth.exchangeHandoffTicket(ownerHandoff.handoffToken), { code: 'ADMIN_HANDOFF_INVALID' }, 'single-use replay rejected');
    assert.throws(() => targetDiffAuth.exchangeHandoffTicket(ownerHandoff.handoffToken), { code: 'ADMIN_HANDOFF_INVALID' }, 'mismatched credentials fail closed');

    // Secondary user handoff succeeds only when matching user is enabled with matching password hash
    const sourceCustomer = await sourceAuth.login(replacementPassword, 'handoff-customer', '', 'handoff_op');
    const slotId = 'a'.repeat(24);
    const customerHandoff = sourceAuth.createHandoffTicket(sourceCustomer.token, sourceCustomer.status.csrfToken, slotId);
    const exchangedCustomer = targetSameAuth.exchangeHandoffTicket(customerHandoff.handoffToken);
    assert.equal(exchangedCustomer.status.authenticated, true);
    assert.equal(exchangedCustomer.status.user.id, createdCustomer.id);
    assert.equal(exchangedCustomer.slotId, slotId);

    // Tampered and expired handoff tokens fail closed
    const expiringHandoff = sourceAuth.createHandoffTicket(sourceOwner.token, sourceOwner.status.csrfToken);
    const tampered = expiringHandoff.handoffToken.slice(0, -1) + (expiringHandoff.handoffToken.endsWith('a') ? 'b' : 'a');
    assert.throws(() => targetSameAuth.exchangeHandoffTicket(tampered), { code: 'ADMIN_HANDOFF_INVALID' });
    handoffTime += 6 * 60 * 1000;
    assert.throws(() => targetSameAuth.exchangeHandoffTicket(expiringHandoff.handoffToken), { code: 'ADMIN_HANDOFF_INVALID' });
    checks.push('same-credential cross-backend session handoff enforces HMAC binding, single-use, TTL and expiry cap');
}

async function httpChecks() {
    const express = require('express');
    const { createCorsMiddleware, protectManagementWrites } = require('../middleware/security');
    const app = express();
    app.use(createCorsMiddleware());
    app.use(express.json());
    app.use('/api/admin-auth', require('../routes/adminAuth')());
    app.use(protectManagementWrites);
    let writes = 0;
    let previewPayload;
    app.get('/api/config', (req, res) => res.json({ display: 'running' }));
    app.put('/api/settings', (req, res) => res.json({ success: true, writes: ++writes }));
    app.get('/api/database/backups/test/download', (req, res) => res.json({ private: true }));
    app.use('/api/native-preview', require('../routes/nativePreview')({ wsServer: {
        broadcastToRole(type, payload) { previewPayload = payload; return 1; }
    } }));
    app.post('/api/internal/shutdown', (req, res) => res.status(403).json({ error: 'shutdown token still required' }));
    app.post('/api/mcp', (req, res) => res.json({ success: true }));
    app.use((req, res) => res.status(404).json({ error: 'not found' }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    process.env.PORT = String(server.address().port);
    const origin = `http://127.0.0.1:${process.env.PORT}`;
    async function request(url, { method = 'GET', body, cookie, csrf, headers = {} } = {}) {
        const response = await fetch(`${origin}/api${url}`, {
            method,
            headers: {
                'X-Admin-Request': '1',
                ...(body ? { 'Content-Type': 'application/json' } : {}),
                ...(cookie ? { Cookie: cookie } : {}),
                ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
                ...headers
            },
            ...(body ? { body: JSON.stringify(body) } : {})
        });
        const data = await response.json();
        const cookieUpdates = response.headers.getSetCookie?.() || [response.headers.get('set-cookie')].filter(Boolean);
        const cookieJar = new Map(String(cookie || '').split(';').map(value => {
            const separator = value.indexOf('=');
            return separator < 0 ? null : [value.slice(0, separator).trim(), value.slice(separator + 1).trim()];
        }).filter(Boolean));
        for (const update of cookieUpdates) {
            const pair = update.split(';', 1)[0], separator = pair.indexOf('=');
            if (separator < 0) continue;
            const name = pair.slice(0, separator), value = pair.slice(separator + 1);
            if (value) cookieJar.set(name, value);
            else cookieJar.delete(name);
        }
        return { response, data, cookie: [...cookieJar].map(([name, value]) => `${name}=${value}`).join('; ') };
    }
    try {
        assert.equal((await request('/config')).response.status, 401, 'the live dashboard must require a signed-in account');
        assert.equal((await request('/settings', { method: 'PUT', body: {} })).response.status, 401);
        assert.equal((await request('/database/backups/test/download')).response.status, 401);
        const rejectedOrigin = await request('/admin-auth/setup', { method: 'POST', body: { password }, headers: { Origin: 'https://untrusted.invalid' } });
        assert.equal(rejectedOrigin.response.status, 403);
        const setup = await request('/admin-auth/setup', { method: 'POST', body: { password } });
        assert.equal(setup.response.status, 200);
        const setCookie = setup.response.headers.get('set-cookie');
        assert.ok(setCookie.includes('HttpOnly') && setCookie.includes('SameSite=Strict') && setCookie.includes('Path=/api'));
        assert.ok(setup.response.headers.getSetCookie().some(value => /_ws=/.test(value) && value.includes('Path=/ws') && value.includes('HttpOnly')),
            'authenticated dashboard socket receives a narrow HttpOnly cookie');
        assert.equal(setCookie.includes('Secure'), false, 'loopback HTTP must remain usable');
        assert.equal(setup.response.headers.get('cache-control'), 'no-store');
        const credentials = { cookie: setup.cookie, csrf: setup.data.csrfToken };
        assert.equal((await request('/admin-auth/session', credentials)).data.authenticated, true);
        assert.equal((await request('/config', credentials)).response.status, 200);
        assert.equal(setup.data.user.role, 'owner');
        const nativeTicket = await request('/admin-auth/native-ticket', { method: 'POST', body: {}, ...credentials });
        assert.equal(nativeTicket.response.status, 200);
        assert.match(nativeTicket.data.ticket, /^[a-f0-9]{64}$/);
        const nativeExchange = await request('/admin-auth/native-exchange', { method: 'POST', body: { ticket: nativeTicket.data.ticket } });
        assert.equal(nativeExchange.response.status, 200);
        assert.equal(nativeExchange.data.authenticated, true);
        assert.ok(nativeExchange.response.headers.get('set-cookie').includes('Path=/api'));
        assert.equal((await request('/admin-auth/session', { cookie: nativeExchange.cookie })).data.authenticated, true);
        const handoffTicket = await request('/admin-auth/handoff-ticket', { method: 'POST', body: {}, ...credentials });
        assert.equal(handoffTicket.response.status, 200);
        assert.equal(typeof handoffTicket.data.handoffToken, 'string');
        const handoffExchange = await request('/admin-auth/handoff-exchange', { method: 'POST', body: { handoffToken: handoffTicket.data.handoffToken } });
        assert.equal(handoffExchange.response.status, 200);
        assert.equal(handoffExchange.data.authenticated, true);
        assert.ok(handoffExchange.response.headers.get('set-cookie').includes('Path=/api'));
        assert.equal((await request('/admin-auth/session', { cookie: handoffExchange.cookie })).data.authenticated, true);
        assert.equal((await request('/admin-auth/handoff-exchange', { method: 'POST', body: { handoffToken: handoffTicket.data.handoffToken } })).response.status, 401);
        assert.equal((await request('/admin-auth/native-exchange', { method: 'POST', body: { ticket: nativeTicket.data.ticket } })).response.status, 401);
        const createdViewer = await request('/admin-auth/users', { method: 'POST', body: {
            username: 'shift_viewer', displayName: '值班查看员', role: 'viewer', password: replacementPassword
        }, ...credentials });
        assert.equal(createdViewer.response.status, 201);
        const savedViewer = await request('/admin-auth/accounts/login', { method: 'POST', body: {
            username: 'shift_viewer', password: replacementPassword, slotId: '0123456789abcdef01234567'
        }, cookie: credentials.cookie });
        assert.equal(savedViewer.response.status, 200);
        assert.equal(savedViewer.data.accountSlotId, '0123456789abcdef01234567');
        assert.equal((await request('/admin-auth/session', { cookie: savedViewer.cookie })).data.user.username, 'shift_viewer');
        const accountList = await request('/admin-auth/accounts', { cookie: savedViewer.cookie });
        assert.deepEqual(accountList.data.accounts.map(account => account.slotId).sort(), ['0123456789abcdef01234567', 'main']);
        const switchedOwner = await request('/admin-auth/accounts/activate', { method: 'POST', body: { slotId: 'main' },
            cookie: savedViewer.cookie, csrf: setup.data.csrfToken });
        assert.equal(switchedOwner.data.user.role, 'owner');
        const switchedViewer = await request('/admin-auth/accounts/activate', { method: 'POST', body: { slotId: '0123456789abcdef01234567' },
            cookie: switchedOwner.cookie, csrf: savedViewer.data.csrfToken });
        assert.equal((await request('/admin-auth/session', { cookie: switchedViewer.cookie })).data.user.username, 'shift_viewer');
        assert.ok(switchedViewer.response.headers.getSetCookie().some(value => /_ws=/.test(value) && value.includes('Path=/ws')),
            'switching the active account refreshes the socket identity');
        const signedOutViewer = await request('/admin-auth/accounts/logout', { method: 'POST', cookie: switchedViewer.cookie,
            csrf: savedViewer.data.csrfToken });
        assert.equal(signedOutViewer.data.authenticated, false);
        assert.equal(signedOutViewer.data.accountSlotId, 'none');
        assert.ok(signedOutViewer.response.headers.getSetCookie().some(value => /_ws=/.test(value) && value.includes('Path=/ws') && value.includes('Expires=')),
            'sign-out clears the dashboard socket cookie');
        assert.deepEqual((await request('/admin-auth/accounts', { cookie: signedOutViewer.cookie })).data.accounts.map(account => account.slotId), ['main']);
        const restoredOwner = await request('/admin-auth/accounts/activate', { method: 'POST', body: { slotId: 'main' },
            cookie: signedOutViewer.cookie, csrf: setup.data.csrfToken });
        assert.equal(restoredOwner.data.user.role, 'owner');
        checks.push('multiple named HttpOnly account sessions switch without passwords and sign out independently');
        const viewerLogin = await request('/admin-auth/login', { method: 'POST', body: {
            username: 'shift_viewer', password: replacementPassword
        } });
        assert.equal(viewerLogin.data.user.role, 'viewer');
        const viewerTicket = await request('/admin-auth/native-ticket', { method: 'POST', body: {}, cookie: viewerLogin.cookie,
            csrf: viewerLogin.data.csrfToken });
        assert.equal(viewerTicket.response.status, 403);
        assert.equal((await request('/settings', { method: 'PUT', body: {}, cookie: viewerLogin.cookie,
            csrf: viewerLogin.data.csrfToken })).response.status, 403);
        assert.equal((await request('/database/backups/test/download', { cookie: viewerLogin.cookie })).response.status, 403);
        assert.equal((await request('/admin-auth/users', { cookie: viewerLogin.cookie })).response.status, 403);
        checks.push('viewer account is denied management writes, private reads and user administration over HTTP');
        assert.equal((await request('/settings', { method: 'PUT', body: {}, cookie: credentials.cookie })).response.status, 403);
        assert.equal((await request('/settings', { method: 'PUT', body: {}, ...credentials, headers: { Origin: 'https://untrusted.invalid' } })).response.status, 403);
        assert.equal((await request('/settings', { method: 'PUT', body: {}, ...credentials })).response.status, 200);
        assert.equal((await request('/database/backups/test/download', credentials)).response.status, 200);
        const saved = await request('/admin-auth/settings', { method: 'PUT', body: { idleTimeoutMinutes: 15 }, ...credentials });
        assert.equal(saved.data.idleTimeoutMinutes, 15);
        const devCors = await request('/admin-auth/session', { headers: { Origin: 'http://localhost:5173' } });
        assert.equal(devCors.response.headers.get('access-control-allow-credentials'), 'true');
        const otherLocalService = await request('/admin-auth/session', { headers: { Origin: 'http://localhost:49999' } });
        assert.equal(otherLocalService.response.headers.get('access-control-allow-credentials'), null);
        checks.push('HTTP login cookie, one-time native session exchange, CSRF/origin checks and settings endpoint');

        const navigation = await request('/native-preview/navigate', { method: 'POST', body: {
            action: 'view', viewId: 'factory', devices: [{ id: 'injected' }], includeLayout: true, view: { malicious: true }
        }, ...credentials });
        assert.equal(navigation.response.status, 200);
        assert.equal('devices' in previewPayload, false);
        assert.equal('view' in previewPayload, false);
        assert.equal('includeLayout' in previewPayload, false);
        assert.equal((await request('/native-preview/navigate', { method: 'POST', body: { action: 'apply' }, ...credentials })).response.status, 400);
        assert.equal((await request('/native-preview/navigate', { method: 'POST', body: { action: 'view' }, ...credentials, headers: { Origin: 'https://untrusted.invalid' } })).response.status, 403);
        assert.equal((await request('/native-preview', { method: 'POST', body: { action: 'apply' } })).response.status, 401);
        checks.push('public viewing remains available without exposing layout mutation');

        const second = await request('/admin-auth/login', { method: 'POST', body: { password } });
        const locked = await request('/admin-auth/lock', { method: 'POST', ...credentials });
        assert.equal(locked.response.status, 200);
        assert.equal((await request('/admin-auth/session', { cookie: second.cookie })).data.authenticated, false);
        assert.equal((await request('/admin-auth/session', { cookie: second.cookie })).data.displayAuthenticated, true);
        assert.equal((await request('/config', credentials)).response.status, 200);
        assert.ok(locked.response.headers.getSetCookie().some(value => /_ws=[a-f0-9]{64}/.test(value)),
            'locking admin retains the dashboard socket cookie');
        assert.equal((await request('/settings', { method: 'PUT', body: {}, ...credentials })).response.status, 401);
        const loggedOut = await request('/admin-auth/accounts/logout', { method: 'POST', ...credentials });
        assert.equal(loggedOut.response.status, 200);
        assert.equal((await request('/config', { cookie: loggedOut.cookie })).response.status, 401);
        assert.equal((await request('/config', { cookie: second.cookie })).response.status, 200);
        assert.equal((await request('/SETTINGS', { method: 'PUT', body: {} })).response.status, 401);
        const upperApi = await fetch(`${origin}/API/settings`, { method: 'PUT' });
        assert.equal(upperApi.status, 401);
        assert.equal((await request('/mcp', { method: 'POST', body: {} })).response.status, 401);
        assert.equal((await request('/internal/not-shutdown', { method: 'POST' })).response.status, 401);
        assert.equal((await request('/internal/shutdown', { method: 'POST' })).response.status, 403);
        process.env.ADMIN_API_TOKEN = crypto.randomBytes(32).toString('hex');
        assert.equal((await request('/settings', { method: 'PUT', body: {}, headers: { 'X-Admin-Token': process.env.ADMIN_API_TOKEN } })).response.status, 200);
        delete process.env.ADMIN_API_TOKEN;
        process.env.MCP_API_TOKEN = crypto.randomBytes(32).toString('hex');
        assert.equal((await request('/mcp', { method: 'POST', body: {}, headers: { 'X-MCP-Token': process.env.MCP_API_TOKEN } })).response.status, 200);
        delete process.env.MCP_API_TOKEN;
        assert.equal(writes, 2);
        checks.push('lock blocks writes/MCP/case variants while trusted automation remains compatible');
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
}

(async () => {
    await chineseAccountChecks();
    await serviceChecks();
    await httpChecks();
    const result = { success: true, checks, artifacts: runDirectory };
    fs.writeFileSync(path.join(runDirectory, 'result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
})().catch(error => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
});
