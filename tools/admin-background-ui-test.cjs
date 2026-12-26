'use strict';
// Exercise the embedded host tab switch against a private database, not an operator session.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { createSmokeSandbox, createSmokeSession, stopOwnedSmokeProcess } = require('../desktop/scripts/smoke-sandbox.cjs');
const { BACKEND_DIR, findFreePort, startLoggedProcess, waitForHttp } = require('../backend/scripts/integration-test-utils.cjs');

async function run() {
    process.env.APP_EMPTY_INSTALL = '1';
    const sandbox = await createSmokeSandbox('admin-background');
    const port = await findFreePort();
    const origin = 'http://127.0.0.1:' + port;
    const server = startLoggedProcess(process.execPath, ['server.js'], {
        cwd: BACKEND_DIR, logFile: path.join(sandbox.directory, 'backend.log'),
        env: { ...sandbox.env, PORT: String(port), HOST: '127.0.0.1',
            FRONTEND_DIST: process.env.FRONTEND_DIST || path.resolve(__dirname, '../frontend/dist') }
    });
    let browser;
    try {
        await waitForHttp(origin + '/api/health', 60000);
        const session = await createSmokeSession(origin, sandbox);
        browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_EXECUTABLE || undefined,
            args: ['--enable-unsafe-swiftshader', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
        const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
        await context.addCookies(session.cookie.split('; ').map(pair => {
            const i = pair.indexOf('=');
            return { name: pair.slice(0,i), value: pair.slice(i+1), url: origin, httpOnly: true, sameSite: 'Strict' };
        }));
        const created = await context.request.post(origin + '/api/factories', {
            headers: { 'X-CSRF-Token': session.csrfToken }, data: { name: '后台资源隔离验收' }
        });
        assert.ok(created.ok(), String(created.status()));
        await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        for (const tab of ['point-monitor', 'composer']) {
            const page = await context.newPage();
            const errors = [];
            page.on('pageerror', e => {errors.push(e.message); console.log('page error',e.message.slice(0,170))});
            await page.addInitScript(activeTab => {
                localStorage.setItem('digital_twin_admin_ui_state_v1', JSON.stringify({ activeTab }));
                const webview = new EventTarget();
                window.chrome ||= {};
                window.chrome.webview = webview;
                window.setHost = (adminVisible, attached = true) => webview.dispatchEvent(new MessageEvent('message', {
                    data: { type: 'host_state', attached, adminVisible, dockReady: true }
                }));
                webview.postMessage = message => { if (message.action === 'state') window.setHost(true) };
                window.clears = 0;
                const clear = WebGL2RenderingContext.prototype.clear;
                WebGL2RenderingContext.prototype.clear = function(...args) {
                    if (this.canvas.closest?.('.composer-preview-stage')) window.clears++;
                    return clear.apply(this, args);
                };
            }, tab);
            const counts = {};
            if (tab === 'point-monitor') {
                const device = { id: 'probe', name: '监视测试' };
                await page.route('**/api/devices', route => route.fulfill({ json: [device] }));
                await page.route('**/api/plc/points/realtime*', route => route.fulfill({ json: {
                    deviceStatuses: [{ deviceId: device.id, online: true, status: 'degraded' }],
                    points: [{ id: 1, device_id: device.id, name: 'temperature', label: '温度', value: null,
                        quality: 'stale', qualityReason: '已 8 秒未更新，限时 6 秒', lastReadAt: Date.now() - 8000 }]
                } }));
            }
            page.on('request', req => {
                const key = new URL(req.url()).pathname;
                if (key.startsWith('/api/')) counts[key] = (counts[key] || 0) + 1;
            });
            await page.goto(origin + '/admin?embedded=unity&surface=admin');
            page.setDefaultTimeout(15000);
            const monitor = tab === 'point-monitor';
            try {
                if (monitor) await page.getByTestId('data-center-monitor').waitFor();
                else {
                    await page.getByRole('button', {name:'三维效果',exact:true}).click();
                    await page.waitForFunction(() => window.clears > 2);
                }
            } catch (error) {
                console.log((await page.locator('body').innerText()).slice(0,240),counts);
                throw error;
            }
            const sample = async (name,ms) => {
                for (const key of Object.keys(counts)) delete counts[key];
                const start = await page.evaluate(() => window.clears);
                await page.waitForTimeout(ms);
                const gl = await page.evaluate(() => window.clears) - start;
                console.log(tab, name, ms, gl, JSON.stringify(counts));
                return { gl, counts: { ...counts } };
            };
            await page.waitForTimeout(1400);
            const initial = await sample('active',1600);
            await page.evaluate(() => window.setHost(false));
            await page.locator('.admin-container.unity-dashboard-tab').waitFor({state:'attached'});
            await page.locator('.admin-body').waitFor({state:'hidden'});
            await page.waitForTimeout(400);
            const hidden = await sample('hidden',monitor ? 6500 : 2000);
            await page.evaluate(() => window.setHost(true));
            await page.locator('.admin-body').waitFor();
            const resumed = await sample('resumed',1600);
            for (const endpoint of ['plc/points/realtime','system/runtime','system/connections/status','system/cast/devices']) {
                assert.equal(hidden.counts['/api/' + endpoint] || 0, 0, endpoint);
            }
            if (monitor) {
                assert.ok(initial.counts['/api/plc/points/realtime'] && resumed.counts['/api/plc/points/realtime']);
                await page.getByText('已 8 秒未更新，限时 6 秒', { exact:true }).waitFor();
            } else {
                assert.ok(initial.gl > 0 && resumed.gl > 0);
                assert.equal(hidden.gl, 0);
                await page.getByRole('button', { name: '俯视排布',exact:true }).click();
                await page.waitForTimeout(400);
                assert.equal((await sample('plan',2000)).gl, 0);
                await page.getByRole('button', { name: '三维效果', exact: true }).click();
                const before = await page.evaluate(() => window.clears);
                await page.waitForFunction(n => window.clears > n + 2, before);
            }
            assert.deepEqual(errors, []);
            await page.close();
        }
    } finally {
        try { await browser?.close(); } finally { await stopOwnedSmokeProcess(server); }
    }
}
run().catch(error => { console.error(error); process.exitCode = 1; });

