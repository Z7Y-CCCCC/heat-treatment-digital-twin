'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
    INSTALL_ERROR_CODES,
    validateCollectorPluginDir,
    findLocalCollectorSource,
    inferLiveInstallPhase,
    createCollectorInstallManager
} = require('../collectorInstallFlow.cjs');
const { startDisplayGateway } = require('../displayGateway.cjs');

const desktopDir = path.resolve(__dirname, '..');
const rootDir = path.resolve(desktopDir, '..');

function createValidPluginDir(targetDir) {
    fs.mkdirSync(path.join(targetDir, 'resources'), { recursive: true });
    const files = [];
    const write = (rel, content) => {
        const full = path.join(targetDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
        files.push({ path: rel.replace(/\\/g, '/'), size: Buffer.byteLength(content), sha256: '0'.repeat(64) });
    };
    write('Install-CollectorPlugin.ps1', '# fixture installer');
    for (let i = 1; i <= 10; i++) write(`resources/file-${i}.txt`, `payload-${i}`);
    fs.writeFileSync(path.join(targetDir, 'plugin-manifest.json'), JSON.stringify({
        product: 'collector-plugin',
        version: '2.3.6',
        files
    }, null, 2));
    return targetDir;
}

async function waitForTerminalState(manager, operationId) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
        const status = manager.getStatus(operationId);
        if (status && status.state !== 'running') return status;
        await new Promise(r => setTimeout(r, 20));
    }
    throw new Error('install operation timed out');
}

test('throws COLLECTOR_PACKAGE_NOT_FOUND immediately when no local plugin exists', t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collector-install-missing-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    let paused = false;
    const manager = createCollectorInstallManager({
        resolveContext: () => ({ isPackaged: true, execPath: path.join(tmp, 'display', '热处理数字孪生大屏.exe'), programFiles: path.join(tmp, 'Program Files') }),
        pauseDisplayBackend: async () => { paused = true; }
    });
    assert.throws(() => manager.start(), error => error.code === INSTALL_ERROR_CODES.NOT_FOUND);
    assert.equal(paused, false);
    assert.equal(manager.isActive(), false);
});

test('rejects tampered or path-traversal local plugin directory before starting', t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collector-install-bad-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const badDir = path.join(tmp, 'collector-runtime');
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'Install-CollectorPlugin.ps1'), '# bad');
    fs.writeFileSync(path.join(badDir, 'plugin-manifest.json'), JSON.stringify({
        product: 'not-a-collector',
        files: Array.from({ length: 10 }, (_, i) => ({ path: `a-${i}.txt` }))
    }));
    assert.throws(() => validateCollectorPluginDir(badDir), error => error.code === INSTALL_ERROR_CODES.INVALID_SOURCE);
    assert.throws(() => findLocalCollectorSource({ isPackaged: false, projectRoot: tmp }),
        error => error.code === INSTALL_ERROR_CODES.INVALID_SOURCE);

    const traversalDir = createValidPluginDir(path.join(tmp, 'traversal'));
    const manifest = JSON.parse(fs.readFileSync(path.join(traversalDir, 'plugin-manifest.json'), 'utf8'));
    manifest.files[0].path = '../escape.txt';
    fs.writeFileSync(path.join(traversalDir, 'plugin-manifest.json'), JSON.stringify(manifest));
    assert.throws(() => validateCollectorPluginDir(traversalDir), error => error.code === INSTALL_ERROR_CODES.INVALID_SOURCE);
});

test('in-app install manager completes all stages without exiting desktop and switches gateway hot', async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collector-install-ok-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const pluginDir = createValidPluginDir(path.join(tmp, 'collector-runtime'));
    const events = [];
    const manager = createCollectorInstallManager({
        resolveContext: () => ({ isPackaged: false, projectRoot: tmp, userDataDir: path.join(tmp, 'ud'), logsDir: path.join(tmp, 'logs') }),
        pauseDisplayBackend: async () => { events.push('pause'); },
        resumeDisplayBackend: async () => { events.push('resume'); },
        runInstallerProcess: async opts => { events.push(['install', opts.pluginDir]); },
        readCollectorOrigin: () => 'http://127.0.0.1:3001',
        waitForCollectorHealth: async origin => { events.push(['health', origin]); },
        switchGatewayToCollector: async origin => { events.push(['switch', origin]); }
    });
    const started = manager.start();
    assert.equal(started.accepted, true);
    assert.match(started.operationId, /^[a-f0-9]{32}$/);
    const finalStatus = await waitForTerminalState(manager, started.operationId);
    assert.equal(finalStatus.state, 'completed');
    assert.equal(finalStatus.progress, 100);
    assert.equal(finalStatus.code, null);
    assert.deepEqual(events, [
        'pause',
        ['install', pluginDir],
        ['health', 'http://127.0.0.1:3001'],
        ['switch', 'http://127.0.0.1:3001']
    ]);
    assert.equal(manager.isActive(), false);
});

test('UAC cancellation or failure automatically resumes display backend without losing display session', async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collector-install-cancel-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    createValidPluginDir(path.join(tmp, 'collector-runtime'));
    const events = [];
    const manager = createCollectorInstallManager({
        resolveContext: () => ({ isPackaged: false, projectRoot: tmp }),
        pauseDisplayBackend: async () => { events.push('pause'); },
        resumeDisplayBackend: async () => { events.push('resume'); },
        runInstallerProcess: async () => {
            events.push('install-cancel');
            throw Object.assign(new Error('canceled'), { code: INSTALL_ERROR_CODES.CANCELLED });
        },
        switchGatewayToCollector: async () => { events.push('switch-must-not-run'); }
    });
    const started = manager.start();
    const finalStatus = await waitForTerminalState(manager, started.operationId);
    assert.equal(finalStatus.state, 'failed');
    assert.equal(finalStatus.code, INSTALL_ERROR_CODES.CANCELLED);
    assert.deepEqual(events, ['pause', 'install-cancel', 'resume']);
    assert.equal(manager.isActive(), false);
});

test('packaged display directory extracts and validates local collector-plugin.zip', { skip: process.platform !== 'win32' }, async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collector-install-zip-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const payload = createValidPluginDir(path.join(tmp, 'source-payload'));
    const installDir = path.join(tmp, 'display-app');
    fs.mkdirSync(installDir, { recursive: true });
    const zipPath = path.join(installDir, 'collector-plugin.zip');
    execFileSync(require('7zip-bin').path7za, ['a', '-tzip', zipPath, '.'], { cwd: payload, windowsHide: true, stdio: 'ignore' });
    let seenPluginDir = '';
    const manager = createCollectorInstallManager({
        resolveContext: () => ({ isPackaged: true, execPath: path.join(installDir, '热处理数字孪生大屏.exe') }),
        tempRoot: tmp,
        runInstallerProcess: async opts => {
            seenPluginDir = opts.pluginDir;
            assert.equal(fs.existsSync(path.join(opts.pluginDir, 'plugin-manifest.json')), true);
        },
        waitForCollectorHealth: async () => true,
        switchGatewayToCollector: async () => {}
    });
    const started = manager.start();
    const finalStatus = await waitForTerminalState(manager, started.operationId);
    assert.equal(finalStatus.state, 'completed');
    assert.ok(seenPluginDir);
    assert.equal(fs.existsSync(seenPluginDir), false, 'temporary extracted staging must be cleaned up');
});

test('displayGateway.setBackendOrigin hot-switches upstream without restarting the UI origin', async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-hot-switch-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const uiDir = path.join(tmp, 'ui');
    fs.mkdirSync(uiDir);
    fs.writeFileSync(path.join(uiDir, 'index.html'), '<html>ok</html>');
    const makeUpstream = label => new Promise(resolve => {
        const srv = http.createServer((req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ label }));
        });
        srv.listen(0, '127.0.0.1', () => resolve({ srv, origin: `http://127.0.0.1:${srv.address().port}` }));
    });
    const u1 = await makeUpstream('display-internal');
    const u2 = await makeUpstream('collector-service');
    t.after(() => { u1.srv.close(); u2.srv.close(); });
    const gw = await startDisplayGateway({ backendOrigin: u1.origin, frontendDir: uiDir });
    t.after(() => gw.close());
    const r1 = await (await fetch(`${gw.origin}/api/health`)).json();
    assert.equal(r1.label, 'display-internal');
    gw.setBackendOrigin(u2.origin);
    const r2 = await (await fetch(`${gw.origin}/api/health`)).json();
    assert.equal(r2.label, 'collector-service');
});

test('pause, resume and cancel controls manage in-flight operations cleanly', async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collector-install-ctrl-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    createValidPluginDir(path.join(tmp, 'collector-runtime'));
    let releasePauseGate;
    const pauseGate = new Promise(resolve => { releasePauseGate = resolve; });
    const events = [];
    const manager = createCollectorInstallManager({
        resolveContext: () => ({ isPackaged: false, projectRoot: tmp }),
        pauseDisplayBackend: async () => { events.push('pause-backend'); await pauseGate; },
        resumeDisplayBackend: async () => { events.push('resume-backend'); },
        runInstallerProcess: async () => { events.push('install'); },
        waitForCollectorHealth: async () => true,
        switchGatewayToCollector: async () => { events.push('switch'); }
    });
    const started = manager.start();
    const paused = manager.pause(started.operationId);
    assert.equal(paused.state, 'paused');
    const resumed = manager.resume(started.operationId);
    assert.equal(resumed.state, 'running');
    const cancelled = manager.cancel(started.operationId);
    assert.ok(cancelled);
    releasePauseGate();
    const terminal = await waitForTerminalState(manager, started.operationId);
    assert.equal(terminal.state, 'failed');
    assert.equal(terminal.code, INSTALL_ERROR_CODES.CANCELLED);
    assert.equal(events.includes('install'), false);
    assert.equal(events.includes('switch'), false);
});

test('startUninstall removes collector service without exiting desktop and switches gateway back to display', async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collector-uninstall-ok-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const events = [];
    const manager = createCollectorInstallManager({
        resolveContext: () => ({ isPackaged: false, projectRoot: tmp, logsDir: path.join(tmp, 'logs') }),
        runUninstallerProcess: async () => { events.push('uninstall-service'); },
        switchGatewayToDisplay: async () => { events.push('switch-display'); }
    });
    const started = manager.startUninstall();
    assert.equal(started.accepted, true);
    const terminal = await waitForTerminalState(manager, started.operationId);
    assert.equal(terminal.action, 'uninstall');
    assert.equal(terminal.state, 'completed');
    assert.equal(terminal.progress, 100);
    assert.deepEqual(events, ['uninstall-service', 'switch-display']);
});

test('inferLiveInstallPhase reflects real backend dependency extraction instead of stale UAC copy', t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collector-phase-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const hostLog = path.join(tmp, 'service-host.log');
    const startedAt = Date.now();
    fs.writeFileSync(hostLog, '[2026-12-26] [Collector] Preparing backend dependencies\n', 'utf8');
    const depPhase = inferLiveInstallPhase({ output: 'StartPending', serviceHostLogPath: hostLog, startedAt, elapsedSec: 42 });
    assert.match(depPhase.stage, /解压运行依赖包.*42 秒/);
    assert.ok(depPhase.progress >= 62);
});

test('defaultRunUninstallerProcess preserves collector-service.json and site data so reinstall keeps original data and dependency cache', () => {
    const flow = fs.readFileSync(path.join(desktopDir, 'collectorInstallFlow.cjs'), 'utf8');
    const start = flow.indexOf('function defaultRunUninstallerProcess(');
    const end = flow.indexOf('function defaultWaitForCollectorHealth(');
    assert.ok(start > 0 && end > start);
    const body = flow.slice(start, end);
    const scriptStart = body.indexOf('const innerScript = `');
    const scriptEnd = body.indexOf('`;', scriptStart);
    assert.ok(scriptStart > 0 && scriptEnd > scriptStart);
    const innerScript = body.slice(scriptStart, scriptEnd);
    assert.doesNotMatch(innerScript, /collector-service\.json|configFile|DT_UNINSTALL_CONFIG/i);
    assert.doesNotMatch(innerScript, /Remove-Item[^\n]*collector(?!Plugin)/i);
    assert.match(innerScript, /sc\.exe" delete \$serviceName/);
});

test('startUninstall defaults to preserving local config and passes removeLocalConfig only when explicitly opted in', async () => {
    const received = [];
    const manager = createCollectorInstallManager({
        resolveContext: () => ({ isPackaged: false, execPath: process.execPath, projectRoot: rootDir }),
        runUninstallerProcess: async opts => { received.push(Boolean(opts.removeLocalConfig)); },
        switchGatewayToDisplay: async () => {}
    });
    const r1 = manager.startUninstall();
    const t1 = await waitForTerminalState(manager, r1.operationId);
    assert.equal(t1.state, 'completed');
    const r2 = manager.startUninstall({ removeLocalConfig: true });
    const t2 = await waitForTerminalState(manager, r2.operationId);
    assert.equal(t2.state, 'completed');
    assert.deepEqual(received, [false, true]);
});

test('desktop packaging includes collectorInstallFlow and endpoints stay behind loopback token gate', () => {
    const pkg = require('../package.json');
    assert.ok(pkg.build.files.includes('collectorInstallFlow.cjs'));
    const main = fs.readFileSync(path.join(desktopDir, 'main.cjs'), 'utf8');
    const start = main.slice(main.indexOf('function startDesktopControlServer()'), main.indexOf('function startDesktopControlServer()') + 10000);
    assert.ok(start.indexOf("pathname === '/collector-plugin/install'") > start.indexOf('suppliedToken !== desktopControlToken'));
    assert.ok(start.indexOf("pathname === '/collector-plugin/uninstall'") > start.indexOf('suppliedToken !== desktopControlToken'));
    assert.ok(start.indexOf('/^\\/collector-plugin\\/install\\/[a-f0-9]{32}\\/(pause|resume|cancel)$/') > start.indexOf('suppliedToken !== desktopControlToken'));
    const bridge = fs.readFileSync(path.join(rootDir, 'native-admin-host', 'CollectorInstallBridge.cs'), 'utf8');
    assert.match(bridge, /ServiceConnectionPolicy\.Allows\(session,\s*"collector_center_data"\)/);
    const server = fs.readFileSync(path.join(rootDir, 'backend', 'server.js'), 'utf8');
    assert.match(server, /assetModelsDir[\s\S]{0,240}EPERM[\s\S]{0,80}EACCES[\s\S]{0,80}EROFS/);
});
