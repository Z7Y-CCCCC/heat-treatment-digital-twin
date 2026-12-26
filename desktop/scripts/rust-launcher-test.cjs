'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const desktopDir = path.resolve(__dirname, '..');
const rootDir = path.resolve(desktopDir, '..');

test('desktop/supervisor.cjs has zero Electron dependency and references only existing desktop modules', () => {
    const supervisorPath = path.join(desktopDir, 'supervisor.cjs');
    const source = fs.readFileSync(supervisorPath, 'utf8');
    assert.doesNotMatch(source, /require\(['"]electron['"]\)/, 'Rust launcher supervisor must never depend on Electron');
    const localRequires = [...source.matchAll(/require\(['"](\.\/[^'"]+)['"]\)/g)].map(m => m[1]);
    assert.ok(localRequires.length >= 8);
    for (const rel of localRequires) {
        const resolved = path.join(desktopDir, rel);
        assert.ok(fs.existsSync(resolved), `missing supervisor module: ${rel}`);
    }
    assert.match(source, /scheduleBackendRestart/);
    assert.match(source, /syncAutoStartOnce/);
    assert.match(source, /ensureExtensionPluginsController\(\)\.handleRequest/);
    assert.match(source, /showCollectorCenter/);
    assert.match(source, /showDeploymentWindow/);
    assert.match(source, /createStandaloneWindowsController/);
    assert.match(source, /createServiceControl/);
});

test('desktop/supervisor.cjs maintains full production parity with desktop/main.cjs', () => {
    const supervisor = fs.readFileSync(path.join(desktopDir, 'supervisor.cjs'), 'utf8');
    const helpers = fs.readFileSync(path.join(desktopDir, 'supervisorHelpers.cjs'), 'utf8');
    const combined = `${supervisor}\n${helpers}`;
    assert.ok(supervisor.split(/\r?\n/).length < 1500, 'desktop/supervisor.cjs must remain below the 1500-line complexity cap');
    // 1. Exact graceful backend shutdown header matching backend/server.js & main.cjs
    assert.match(supervisor, /'x-shutdown-token': token/);
    assert.doesNotMatch(supervisor, /x-desktop-shutdown-token/);
    // 2. Packaged dependency extraction via AdminHost --extract-dependencies + SHA-256 marker
    assert.match(combined, /ensureBackendDependencies/);
    assert.match(combined, /--extract-dependencies/);
    assert.match(combined, /publishDirectory/);
    // 3. Empty DB template & config seeding + client mode skips local MySQL
    assert.match(supervisor, /seedTemplateConfiguration/);
    assert.match(supervisor, /if \(deployment\.mode === 'client'\)/);
    // 4. Strict collector runtime identity & display startup contract assertion
    assert.match(combined, /health\.runtime\?\.serviceName !== 'HeatTreatmentCollector'/);
    assert.match(supervisor, /assertDisplayStartupSupported/);
    // 5. Complete packaged env vars (licensing, backups, bundled mysql tools)
    assert.match(supervisor, /LICENSE_PUBLIC_KEY_FILE/);
    assert.match(supervisor, /LICENSE_MACHINE_STATE_FILE/);
    assert.match(supervisor, /DESKTOP_AUTO_START_SUPPORTED/);
    assert.match(supervisor, /SQLITE_RECOVERY_TEMPLATE/);
    assert.match(supervisor, /MYSQLDUMP_PATH/);
    // 6. Control server startup-ready, appearance persistence & legacy collector endpoints
    assert.match(supervisor, /pathname === '\/startup-ready'/);
    assert.match(supervisor, /'\/appearance\/light', '\/appearance\/dark'/);
    assert.match(supervisor, /\/collector-plugin\/install/);
    // 7. Unity startup progress parser & 3s AdminHost heartbeat self-recovery
    assert.match(combined, /monitorNativeStartup/);
    assert.match(combined, /\\\[StartupProgress\\\]/);
    assert.match(supervisor, /startNativeHostMonitor/);
    assert.match(supervisor, /probeBackendHealth/);
    // 8. Packaged prerequisites & standalone activation gate
    assert.match(supervisor, /ensurePrerequisites/);
    assert.match(supervisor, /runStandaloneActivation/);
});

test('desktop/standaloneWindows.cjs enforces token gate and serves deployment + activation bridges', async () => {
    const http = require('node:http');
    const os = require('node:os');
    const { createStandaloneWindowsController } = require('../standaloneWindows.cjs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-standalone-win-'));
    try {
        const ctrl = createStandaloneWindowsController({
            userDataDir: tmpDir,
            isPackaged: false,
            desktopAssetsDir: () => path.join(desktopDir, 'assets'),
            emitHost: () => {},
            launchStandaloneWindow: () => null
        });
        const server = http.createServer((req, res) => {
            const parsed = new URL(req.url, 'http://127.0.0.1');
            if (!ctrl.handleRequest(req, res, parsed)) { res.writeHead(404); res.end(); }
        });
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        const port = server.address().port;
        try {
            const get = (p, headers = {}) => new Promise((resolve, reject) => {
                http.get({ host: '127.0.0.1', port, path: p, headers }, res => {
                    let body = '';
                    res.on('data', c => { body += c; });
                    res.on('end', () => resolve({ status: res.statusCode, body }));
                }).on('error', reject);
            });
            const denied = await get('/deployment/index.html');
            assert.equal(denied.status, 403);
            const okHtml = await get(`/deployment/index.html?token=${ctrl.deploymentUiToken}`);
            assert.equal(okHtml.status, 200);
            assert.match(okHtml.body, /bridge\.js\?token=/);
            assert.match(okHtml.body, /connect-src 'self'/);
            fs.writeFileSync(path.join(tmpDir, 'deployment.json'), JSON.stringify({ mode: 'display' }));
            const loadRes = await get('/deployment/api/load', { 'x-deployment-token': ctrl.deploymentUiToken });
            assert.equal(loadRes.status, 200);
            assert.equal(JSON.parse(loadRes.body).config.mode, 'display');
            const actDenied = await get('/activation/index.html');
            assert.equal(actDenied.status, 403);
            const actHtml = await get(`/activation/index.html?token=${ctrl.activationUiToken}`);
            assert.equal(actHtml.status, 200);
            assert.match(actHtml.body, /activationPanel/);
            assert.match(actHtml.body, /bridge\.js\?token=/);
        } finally {
            server.close();
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('desktop-launcher-rs preserves exact original tray menu items and standalone deployment host', () => {
    const rsDir = path.join(rootDir, 'desktop-launcher-rs');
    const cargo = fs.readFileSync(path.join(rsDir, 'Cargo.toml'), 'utf8');
    assert.match(cargo, /HeatTreatmentDigitalTwinLauncher/);
    const job = fs.readFileSync(path.join(rsDir, 'src', 'job_object.rs'), 'utf8');
    assert.match(job, /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/);
    const win32 = fs.readFileSync(path.join(rsDir, 'src', 'win32_util.rs'), 'utf8');
    assert.match(win32, /CreateMutexW/);
    assert.match(win32, /SetThreadExecutionState/);
    assert.match(win32, /MessageBoxW/);
    const tray = fs.readFileSync(path.join(rsDir, 'src', 'tray.rs'), 'utf8');
    assert.match(tray, /Shell_NotifyIconW/);
    assert.match(tray, /"打开软件"/);
    assert.match(tray, /"采集运行中心…"/);
    assert.match(tray, /"部署与连接…"/);
    assert.match(tray, /"退出"/);
    const mainRs = fs.readFileSync(path.join(rsDir, 'src', 'main.rs'), 'utf8');
    assert.match(mainRs, /--collector-center/);
    assert.match(mainRs, /--configure-deployment/);
    assert.match(mainRs, /open_collector_center/);
    assert.match(mainRs, /open_deployment/);
    const startup = fs.readFileSync(path.join(rsDir, 'src', 'startup_window.rs'), 'utf8');
    assert.match(startup, /ErrorButtonHit/);
    assert.match(startup, /重试启动/);
    const standaloneForm = path.join(rootDir, 'native-admin-host', 'StandaloneWebViewForm.cs');
    assert.ok(fs.existsSync(standaloneForm), 'StandaloneWebViewForm.cs must exist for deployment window');
});
