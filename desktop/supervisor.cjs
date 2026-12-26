'use strict';
/**
 * Pure Node.js desktop supervisor for the lightweight Rust native launcher
 * (`desktop-launcher-rs/target/release/HeatTreatmentDigitalTwinLauncher.exe`).
 *
 * Zero Electron / Chromium dependency. Reuses the verified desktop modules
 * (`mysqlRuntime`, `displayGateway`, `deployment`, `collectorPluginPresence`,
 * `collectorInstallFlow`, `screenCastPluginFlow`, `extensionPluginsControl`,
 * `logManager`, `processLifecycle`, `nativeClientPath`) verbatim.
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const { MysqlRuntime } = require('./mysqlRuntime.cjs');
const { startDisplayGateway } = require('./displayGateway.cjs');
const { createRotatingLogWriter, cleanupLogArchives } = require('./logManager.cjs');
const { hasProcessExited, terminateProcessTree } = require('./processLifecycle.cjs');
const { deploymentFile, resolveDeployment, saveDeployment } = require('./deployment.cjs');
const { resolveCollectorStartupPolicy } = require('./collectorStartupPolicy.cjs');
const { queryWindowsCollectorServiceState, reconcileUninstalledCollectorDeployment } = require('./collectorPluginPresence.cjs');
const { resolveNativeClientPath, validateNativeClientFiles } = require('./nativeClientPath.cjs');
const { createCollectorInstallManager } = require('./collectorInstallFlow.cjs');
const { createScreenCastPluginManager } = require('./screenCastPluginFlow.cjs');
const { createExtensionPluginsController } = require('./extensionPluginsControl.cjs');
const { createServiceControl, collectorCenterArguments } = require('./serviceControl.cjs');
const { collectorCenterExecutable } = require('./collectorLocation.cjs');
const { probeCollectorConnection } = require('./connectionHealth.cjs');

const APP_DATA_FOLDER = 'heat-treatment-digital-twin-desktop';
const FIXED_GATEWAY_PORT = 18081;

const isPackaged = process.env.DT_LAUNCHER_PACKAGED === '1'
    || fs.existsSync(path.join(path.dirname(process.env.DT_LAUNCHER_EXE || process.execPath), 'resources', 'backend', 'server.js'));
const projectRoot = isPackaged ? '' : path.resolve(__dirname, '..');
const resourcesDir = isPackaged
    ? path.join(path.dirname(process.env.DT_LAUNCHER_EXE || process.execPath), 'resources')
    : path.join(__dirname, 'resources');

function getUserDataDir() {
    if (process.env.DT_USER_DATA_DIR) return path.resolve(process.env.DT_USER_DATA_DIR);
    const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || process.cwd(), 'AppData', 'Roaming');
    return path.join(appData, APP_DATA_FOLDER);
}

function resourcePath(...parts) {
    return path.join(resourcesDir, ...parts);
}

function ensureDirectory(directory) {
    fs.mkdirSync(directory, { recursive: true });
    return directory;
}

function emitHost(payload) {
    try {
        process.stdout.write(`${JSON.stringify(payload)}\n`);
    } catch { /* host pipe closed */ }
}

function emitProgress(stage, progress, title, detail = '') {
    emitHost({ type: 'progress', stage, progress, title, detail });
}

function findAvailablePort(startPort = 3101) {
    return new Promise((resolve, reject) => {
        const tryPort = port => {
            const server = net.createServer();
            server.unref();
            server.once('error', () => {
                if (port > startPort + 200) reject(new Error('无法找到可用本地端口'));
                else tryPort(port + 1);
            });
            server.listen(port, '127.0.0.1', () => {
                server.close(() => resolve(port));
            });
        };
        tryPort(startPort);
    });
}

function isLoopbackAddress(address = '') {
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function httpGetJson(url, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, { timeout: timeoutMs }, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => {
                try {
                    resolve({ statusCode: res.statusCode, data: JSON.parse(body) });
                } catch {
                    resolve({ statusCode: res.statusCode, data: null });
                }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(new Error('timeout')); });
    });
}

async function waitForHealth(url, timeoutMs = 45000, watchedProcess = null) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (watchedProcess && hasProcessExited(watchedProcess)) {
            throw new Error(`数据服务已提前退出（退出码 ${watchedProcess.exitCode ?? '未知'}）`);
        }
        try {
            const res = await httpGetJson(url, 2500);
            if (res.statusCode === 200 && res.data && res.data.status === 'ok') return res.data;
        } catch { /* retry */ }
        await new Promise(r => setTimeout(r, 350));
    }
    throw new Error(`等待数据服务就绪超时：${url}`);
}

const userDataDir = ensureDirectory(getUserDataDir());
let isQuitting = false;
let deployment = { mode: 'display' };
let writablePaths = null;
let mysqlRuntime = null;
let backendProcess = null;
let backendPort = null;
let backendShutdownToken = null;
let backendAdminToken = null;
let backendLogStream = null;
let backendErrorLogStream = null;
let displayInternalPort = null;
let displayGateway = null;
let applicationOrigin = null;
let desktopControlServer = null;
let desktopControlOrigin = null;
let desktopControlToken = null;
let deploymentUiToken = null;
let deploymentDialogProcess = null;
let nativeProcess = null;
let nativeLogStream = null;
let nativeErrorLogStream = null;
let collectorInstallManager = null;
let screenCastPluginManager = null;
let extensionPluginsController = null;
let collectorInstallInProgress = false;
let hasShownTrayBalloon = false;
let backendRestartTimer = null;
let backendRestartAttempt = 0;
let backendRestartInProgress = false;
let autoStartSyncTimer = null;
let appliedAutoStart = null;
let logCleanupTimer = null;

function nativeClientDirectory() {
    const directory = isPackaged
        ? resourcePath('native-client')
        : path.resolve(__dirname, '..', 'unity-client', 'Builds', 'Windows');
    return resolveNativeClientPath(directory, { io: fs, platform: process.platform });
}

function nativeAdminHostExecutable() {
    return path.join(nativeClientDirectory(), 'AdminHost', 'HeatTreatmentAdminHost.exe');
}

function nativeHostPipePath() {
    const pid = nativeProcess?.pid;
    return pid ? `\\\\.\\pipe\\HeatTreatmentAdminHost_${pid}` : '';
}

function sendNativeHostCommand(command, timeout = 1200) {
    const pipePath = nativeHostPipePath();
    if (!pipePath) return Promise.resolve(false);
    return new Promise(resolve => {
        let settled = false;
        const finish = value => { if (!settled) { settled = true; resolve(value); } };
        const socket = net.createConnection(pipePath);
        const timer = setTimeout(() => { socket.destroy(); finish(false); }, timeout);
        socket.once('connect', () => {
            socket.write(`${command}\n`);
            socket.end();
        });
        socket.once('close', () => { clearTimeout(timer); finish(true); });
        socket.once('error', () => { clearTimeout(timer); finish(false); });
    });
}

function launchNativeAdminHost(showAdmin) {
    if (isQuitting) return;
    const executable = nativeAdminHostExecutable();
    if (!applicationOrigin || !nativeProcess || hasProcessExited(nativeProcess) || !fs.existsSync(executable)) return;
    const fixedRuntime = path.join(path.dirname(executable), 'WebView2Runtime');
    const args = [
        '--url', `${applicationOrigin}/admin?embedded=unity`,
        '--parent-pid', String(nativeProcess.pid),
        '--user-data', path.join(userDataDir, 'webview2')
    ];
    if (fs.existsSync(fixedRuntime)) args.push('--fixed-runtime', fixedRuntime);
    if (desktopControlOrigin) args.push('--desktop-control-url', desktopControlOrigin);
    if (desktopControlToken) args.push('--desktop-control-token', desktopControlToken);
    if (!showAdmin) args.push('--dashboard-mode');
    const child = spawn(executable, args, {
        cwd: path.dirname(executable),
        windowsHide: false,
        detached: false,
        env: { ...process.env, HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '' },
        stdio: 'ignore'
    });
    child.unref();
}

async function initializeWritableData() {
    const dataDir = ensureDirectory(path.join(userDataDir, 'data'));
    const uploadsDir = ensureDirectory(path.join(userDataDir, 'uploads'));
    const logsDir = ensureDirectory(path.join(userDataDir, 'logs'));
    const dependenciesDir = isPackaged
        ? path.join(userDataDir, 'backend-dependencies')
        : path.resolve(__dirname, '..', 'backend', 'node_modules');
    const nodeBinary = fs.existsSync(resourcePath('runtime', 'node.exe'))
        ? resourcePath('runtime', 'node.exe')
        : process.execPath;
    const hostScript = isPackaged
        ? resourcePath('backend', 'services', 'privateMysqlHost.js')
        : path.resolve(__dirname, '..', 'backend', 'services', 'privateMysqlHost.js');
    const templateFile = resourcePath('templates', 'factory-template.db');
    let managedMysql = false;

    const mysqlRuntimeDir = resourcePath('mysql');
    if (fs.existsSync(path.join(mysqlRuntimeDir, 'bin', 'mysqld.exe'))) {
        emitProgress('database', 24, '正在准备本机 MySQL', '初始化本地数据库服务');
        mysqlRuntime = new MysqlRuntime({
            root: userDataDir,
            ...(isPackaged ? { linkDirectory: path.join(process.env.ProgramData || 'C:\\ProgramData', 'HeatTreatmentDigitalTwinDisplayLinks') } : {}),
            runtimeDir: mysqlRuntimeDir,
            nodeBinary,
            hostScript,
            dependenciesDir,
            templateFile,
            onProgress: detail => emitProgress('database', 28, '正在准备本机 MySQL', detail)
        });
        const started = await mysqlRuntime.start();
        managedMysql = Boolean(started?.managed);
    }

    return {
        dataDir,
        uploadsDir,
        logsDir,
        managedMysql,
        dependenciesDir
    };
}

async function startBackend(port, writable) {
    if (isQuitting) throw new Error('程序正在退出');
    if (backendProcess && !hasProcessExited(backendProcess)) return backendProcess;

    const backendDir = isPackaged ? resourcePath('backend') : path.resolve(__dirname, '..', 'backend');
    const frontendDir = isPackaged ? resourcePath('frontend') : path.resolve(__dirname, '..', 'frontend', 'dist');
    const nodeBinary = fs.existsSync(resourcePath('runtime', 'node.exe')) ? resourcePath('runtime', 'node.exe') : process.execPath;

    backendPort = port;
    backendShutdownToken = crypto.randomBytes(32).toString('hex');
    backendAdminToken = crypto.randomBytes(32).toString('hex');
    const [outLog, errLog] = await Promise.all([
        createRotatingLogWriter(writable.logsDir, 'backend.log'),
        createRotatingLogWriter(writable.logsDir, 'backend-error.log')
    ]);
    backendLogStream = outLog;
    backendErrorLogStream = errLog;

    const child = spawn(nodeBinary, [path.join(backendDir, 'server.js')], {
        cwd: backendDir,
        windowsHide: true,
        env: {
            ...process.env,
            NODE_ENV: 'production',
            HOST: '127.0.0.1',
            PORT: String(port),
            APP_DATA_DIR: writable.dataDir,
            UPLOADS_DIR: writable.uploadsDir,
            FRONTEND_DIST: frontendDir,
            APP_RUNTIME_ROLE: 'display',
            APP_RUNTIME_OWNER: 'display',
            ENABLE_CORS: 'false',
            REMOTE_ACCESS_ENABLED: 'false',
            PUBLIC_ORIGIN: '',
            DESKTOP_PACKAGED: isPackaged ? 'true' : 'false',
            LICENSE_ENFORCE: isPackaged ? 'true' : (process.env.LICENSE_ENFORCE ?? 'false'),
            DESKTOP_SHUTDOWN_TOKEN: backendShutdownToken,
            ADMIN_API_TOKEN: backendAdminToken,
            DESKTOP_CONTROL_URL: desktopControlOrigin || '',
            DESKTOP_CONTROL_TOKEN: desktopControlToken || '',
            SCREEN_CAST_PLUGIN_MODE: '1',
            SCREEN_CAST_PLUGIN_DIR: path.join(userDataDir, 'plugins', 'screen-cast'),
            CAST_WINDOW_TITLE: process.env.CAST_WINDOW_TITLE || 'Heat Treatment Digital Twin',
            NODE_PATH: writable.dependenciesDir
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    backendProcess = child;
    child.stdout.pipe(outLog, { end: false });
    child.stderr.pipe(errLog, { end: false });
    child.once('exit', (code, signal) => {
        const wasCurrent = backendProcess === child;
        if (wasCurrent) backendProcess = null;
        outLog.end();
        errLog.end();
        if (wasCurrent) sendNativeHostCommand('restore_cast').catch(() => {});
        if (wasCurrent && !isQuitting && !collectorInstallInProgress && !backendRestartInProgress) {
            scheduleBackendRestart(writable, port, `代码 ${code ?? 'null'}，信号 ${signal || 'none'}`);
        }
    });
    return child;
}

function clearBackendRestartTimer() {
    if (backendRestartTimer) { clearTimeout(backendRestartTimer); backendRestartTimer = null; }
}

function scheduleBackendRestart(writable, port, reason) {
    if (isQuitting || collectorInstallInProgress || backendRestartInProgress || deployment.mode === 'client') return;
    clearBackendRestartTimer();
    const backoffMs = Math.min(30000, 2000 * Math.pow(2, Math.min(backendRestartAttempt, 4)));
    backendRestartAttempt += 1;
    emitHost({ type: 'tray_state', dashboard_ready: false, mode: `恢复中(${backendRestartAttempt})` });
    backendRestartTimer = setTimeout(async () => {
        backendRestartTimer = null;
        if (isQuitting || collectorInstallInProgress || deployment.mode === 'client') return;
        backendRestartInProgress = true;
        try {
            const restarted = await startBackend(port, writable);
            await waitForHealth(`http://127.0.0.1:${port}/api/health`, 45000, restarted);
            if (displayGateway?.setBackendOrigin) displayGateway.setBackendOrigin(`http://127.0.0.1:${port}`);
            backendRestartAttempt = 0;
            emitHost({ type: 'tray_state', dashboard_ready: true, mode: '展示模式' });
        } catch (err) {
            backendRestartInProgress = false;
            scheduleBackendRestart(writable, port, err?.message || reason);
            return;
        }
        backendRestartInProgress = false;
    }, backoffMs);
}

async function syncAutoStartOnce() {
    if (!isPackaged || isQuitting || !backendPort || !backendAdminToken) return;
    try {
        const res = await new Promise((resolve, reject) => {
            const req = http.get({
                hostname: '127.0.0.1',
                port: backendPort,
                path: '/api/system/runtime',
                timeout: 3000,
                headers: { 'x-admin-token': backendAdminToken }
            }, response => {
                let body = '';
                response.setEncoding('utf8');
                response.on('data', chunk => { body += chunk; });
                response.on('end', () => {
                    try { resolve(JSON.parse(body)); } catch { resolve(null); }
                });
            });
            req.on('error', reject);
            req.on('timeout', () => req.destroy(new Error('timeout')));
        });
        const enabled = res?.auto_start_enabled;
        if (typeof enabled === 'boolean' && enabled !== appliedAutoStart) {
            appliedAutoStart = enabled;
            emitHost({ type: 'set_auto_start', enabled });
        }
    } catch { /* ignore transient backend errors */ }
}

function startBackgroundMaintenance(logsDir) {
    if (logCleanupTimer) clearInterval(logCleanupTimer);
    void cleanupLogArchives(logsDir).catch(() => {});
    logCleanupTimer = setInterval(() => void cleanupLogArchives(logsDir).catch(() => {}), 6 * 60 * 60 * 1000);
    logCleanupTimer.unref?.();
    if (isPackaged) {
        if (autoStartSyncTimer) clearInterval(autoStartSyncTimer);
        void syncAutoStartOnce();
        autoStartSyncTimer = setInterval(() => void syncAutoStartOnce(), 30000);
        autoStartSyncTimer.unref?.();
    }
}

async function stopBackend() {
    const child = backendProcess;
    const port = backendPort;
    const token = backendShutdownToken;
    backendProcess = null;
    if (!child || hasProcessExited(child)) return;
    if (port && token) {
        await new Promise(resolve => {
            const req = http.request({
                hostname: '127.0.0.1', port, path: '/api/internal/shutdown', method: 'POST', timeout: 2500,
                headers: { 'x-desktop-shutdown-token': token }
            }, () => resolve());
            req.on('error', () => resolve());
            req.on('timeout', () => { req.destroy(); resolve(); });
            req.end();
        });
    }
    await terminateProcessTree(child, { timeoutMs: 3500 }).catch(() => {});
}

async function restartNativeClient() {
    if (isQuitting || !applicationOrigin || !writablePaths) throw new Error('当前桌面尚未就绪，不能重启大屏');
    const prev = nativeProcess;
    nativeProcess = null;
    if (prev && !hasProcessExited(prev)) {
        await terminateProcessTree(prev, { timeoutMs: 3000 }).catch(() => {});
    }
    if (!isQuitting) {
        await startNativeClient(applicationOrigin, writablePaths);
    }
}

function desktopAssetsDir() {
    const packagedAssets = resourcePath('desktop', 'assets');
    if (isPackaged && fs.existsSync(packagedAssets)) return packagedAssets;
    return path.join(__dirname, 'assets');
}

async function showCollectorCenter({ strict = false, view } = {}) {
    const args = collectorCenterArguments(view);
    let executable;
    try {
        executable = collectorCenterExecutable({ projectRoot: isPackaged ? null : projectRoot });
    } catch (error) {
        if (strict) throw error;
        emitHost({ type: 'show_message', title: '采集运行中心', message: error.message, kind: 'info' });
        return { opened: false };
    }
    return await new Promise((resolve, reject) => {
        const child = spawn(executable, args, {
            windowsHide: !!view,
            stdio: view ? ['ignore', 'pipe', 'ignore'] : 'ignore',
            detached: true,
            env: { ...process.env }
        });
        if (!view) {
            child.once('error', err => {
                if (strict) reject(err);
                else {
                    emitHost({ type: 'show_message', title: '采集运行中心', message: err.message, kind: 'error' });
                    resolve({ opened: false });
                }
            });
            child.once('spawn', () => { child.unref(); resolve({ opened: true }); });
            return;
        }
        let output = '', settled = false;
        const finish = error => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            child.unref();
            error ? reject(error) : resolve({ opened: true, view });
        };
        const timer = setTimeout(() => {
            try { child.kill(); } catch {}
            finish(new Error('运行中心选页超时，请同步界面版本后重试'));
        }, 12000);
        child.stdout.on('data', chunk => { if (output.length < 4096) output += chunk.toString().slice(0, 4096 - output.length); });
        child.once('error', finish);
        child.once('close', code => finish(code === 0 && output.trim() === `COLLECTOR_CENTER_VIEW:${view}` ? null : new Error('运行中心未确认所选视角，请同步界面版本后重试')));
    });
}

async function showDeploymentWindow({ exitOnClose = false } = {}) {
    if (isQuitting) return;
    await startDesktopControlServer();
    const executable = nativeAdminHostExecutable();
    if (!fs.existsSync(executable)) {
        emitHost({ type: 'show_message', title: '部署与连接', message: `未找到界面宿主程序：${executable}`, kind: 'error' });
        return;
    }
    const fixedRuntime = path.join(path.dirname(executable), 'WebView2Runtime');
    const url = `${desktopControlOrigin}/deployment/index.html?token=${encodeURIComponent(deploymentUiToken)}`;
    const args = [
        '--standalone-window',
        '--window-key', 'deployment',
        '--title', '部署与连接',
        '--width', '760',
        '--height', '850',
        '--url', url,
        '--user-data', path.join(userDataDir, 'webview2-dialog')
    ];
    if (fs.existsSync(fixedRuntime)) args.push('--fixed-runtime', fixedRuntime);
    const child = spawn(executable, args, {
        cwd: path.dirname(executable),
        windowsHide: false,
        detached: false,
        env: { ...process.env, HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '' },
        stdio: 'ignore'
    });
    deploymentDialogProcess = child;
    child.once('exit', () => {
        if (deploymentDialogProcess === child) deploymentDialogProcess = null;
        if (exitOnClose && !isQuitting) void shutdownAll('deployment_window_closed');
    });
    if (!exitOnClose) child.unref();
}

function readJsonBody(request, maxBytes = 64 * 1024) {
    return new Promise((resolve, reject) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', chunk => {
            body += chunk;
            if (body.length > maxBytes) {
                reject(new Error('请求体过大'));
                request.destroy();
            }
        });
        request.on('end', () => {
            try { resolve(body ? JSON.parse(body) : {}); }
            catch { reject(new Error('请求 JSON 格式无效')); }
        });
        request.on('error', reject);
    });
}

function handleDeploymentUiRequest(request, response, parsedUrl) {
    const pathname = parsedUrl.pathname;
    if (!pathname.startsWith('/deployment/')) return false;
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
        response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ success: false, error: '拒绝访问' }));
        return true;
    }
    const supplied = parsedUrl.searchParams.get('token') || String(request.headers['x-deployment-token'] || '');
    if (supplied !== deploymentUiToken) {
        response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ success: false, error: '无效的窗口令牌' }));
        return true;
    }
    if (request.method === 'GET' && pathname === '/deployment/index.html') {
        const htmlFile = path.join(desktopAssetsDir(), 'deployment.html');
        let html = fs.readFileSync(htmlFile, 'utf8');
        html = html.replace(
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'",
            "default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'"
        );
        const tokenParam = encodeURIComponent(deploymentUiToken);
        html = html.replace(
            '<script src="./deployment.js"></script>',
            `<script src="./bridge.js?token=${tokenParam}"></script>\n  <script src="./deployment.js?token=${tokenParam}"></script>`
        );
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        response.end(html);
        return true;
    }
    if (request.method === 'GET' && pathname === '/deployment/deployment.js') {
        const jsFile = path.join(desktopAssetsDir(), 'deployment.js');
        response.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
        response.end(fs.readFileSync(jsFile, 'utf8'));
        return true;
    }
    if (request.method === 'GET' && pathname === '/deployment/bridge.js') {
        const bridge = `'use strict';
(function () {
  const token = new URLSearchParams(window.location.search).get('token') || '';
  const postJson = async (url, payload) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-deployment-token': token },
      body: JSON.stringify(payload || {})
    });
    return await res.json();
  };
  window.deployment = {
    load: async () => {
      const res = await fetch('/deployment/api/load', { headers: { 'x-deployment-token': token } });
      return await res.json();
    },
    probe: value => postJson('/deployment/api/probe', value),
    save: value => postJson('/deployment/api/save', value)
  };
})();
`;
        response.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
        response.end(bridge);
        return true;
    }
    if (request.method === 'GET' && pathname === '/deployment/api/load') {
        try {
            const config = resolveDeployment(userDataDir, { packaged: isPackaged });
            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            response.end(JSON.stringify({ config }));
        } catch (error) {
            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            response.end(JSON.stringify({ config: { mode: 'client', backendOrigin: 'http://127.0.0.1:3001' }, error: error.message }));
        }
        return true;
    }
    if (request.method === 'POST' && pathname === '/deployment/api/probe') {
        readJsonBody(request).then(raw => probeCollectorConnection(raw)).then(result => {
            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            response.end(JSON.stringify(result));
        }).catch(() => {
            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            response.end(JSON.stringify({
                state: 'invalid',
                checkedAt: Date.now(),
                transport: '地址格式无效',
                collection: '未检测',
                display: null,
                message: '请填写完整的 http:// 或 https:// 服务地址和端口，不含账号、路径或查询参数。'
            }));
        });
        return true;
    }
    if (request.method === 'POST' && pathname === '/deployment/api/save') {
        readJsonBody(request).then(async raw => {
            await saveDeployment(deploymentFile(userDataDir), raw);
            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            response.end(JSON.stringify({ success: true }));
            setTimeout(() => emitHost({ type: 'relaunch' }), 150);
        }).catch(error => {
            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            response.end(JSON.stringify({ success: false, error: error.message }));
        });
        return true;
    }
    return false;
}

async function startDesktopControlServer() {
    if (desktopControlServer) return desktopControlOrigin;
    desktopControlToken = crypto.randomBytes(32).toString('hex');
    deploymentUiToken = crypto.randomBytes(24).toString('hex');
    const serviceControl = createServiceControl({
        restart: restartNativeClient,
        openCenter: options => showCollectorCenter({ strict: true, ...options })
    });

    const restoreDisplayMode = async () => {
        deployment = { mode: 'display' };
        if (!writablePaths) writablePaths = await initializeWritableData();
        const nextPort = displayInternalPort || await findAvailablePort(3101);
        displayInternalPort = nextPort;
        const resumed = await startBackend(nextPort, writablePaths);
        await waitForHealth(`http://127.0.0.1:${nextPort}/api/health`, 45000, resumed);
        if (displayGateway?.setBackendOrigin) displayGateway.setBackendOrigin(`http://127.0.0.1:${nextPort}`);
    };

    const ensureCollectorInstallManager = () => {
        if (!collectorInstallManager) {
            collectorInstallManager = createCollectorInstallManager({
                resolveContext: () => ({
                    isPackaged,
                    execPath: process.env.DT_LAUNCHER_EXE || process.execPath,
                    projectRoot,
                    userDataDir,
                    logsDir: writablePaths?.logsDir || path.join(userDataDir, 'logs')
                }),
                pauseDisplayBackend: async () => {
                    collectorInstallInProgress = true;
                    await stopBackend();
                    if (mysqlRuntime) { await mysqlRuntime.stop(); mysqlRuntime = null; }
                },
                resumeDisplayBackend: async () => {
                    try { if (deployment.mode !== 'client') await restoreDisplayMode(); }
                    finally { collectorInstallInProgress = false; }
                },
                switchGatewayToCollector: async collectorOrigin => {
                    if (displayGateway?.setBackendOrigin) displayGateway.setBackendOrigin(collectorOrigin);
                    deployment = { mode: 'client', backendOrigin: collectorOrigin };
                    await saveDeployment(deploymentFile(userDataDir), deployment);
                    collectorInstallInProgress = false;
                },
                switchGatewayToDisplay: async () => {
                    collectorInstallInProgress = true;
                    try {
                        deployment = { mode: 'display' };
                        await saveDeployment(deploymentFile(userDataDir), deployment);
                        await restoreDisplayMode();
                    } finally { collectorInstallInProgress = false; }
                }
            });
        }
        return collectorInstallManager;
    };

    const ensureScreenCastPluginManager = () => {
        if (!screenCastPluginManager) {
            screenCastPluginManager = createScreenCastPluginManager({
                resolveContext: () => ({
                    isPackaged,
                    execPath: process.env.DT_LAUNCHER_EXE || process.execPath,
                    projectRoot,
                    resourcesPath: resourcesDir,
                    userDataDir
                })
            });
        }
        return screenCastPluginManager;
    };

    const ensureExtensionPluginsController = () => {
        if (!extensionPluginsController) {
            extensionPluginsController = createExtensionPluginsController({
                resolveContext: () => ({
                    isPackaged,
                    execPath: process.env.DT_LAUNCHER_EXE || process.execPath,
                    projectRoot,
                    resourcesPath: resourcesDir,
                    userDataDir
                }),
                getDeploymentMode: () => deployment.mode,
                ensureCollectorManager: ensureCollectorInstallManager,
                ensureScreenCastManager: ensureScreenCastPluginManager,
                openPluginsFolder: dirPath => emitHost({ type: 'open_path', path: dirPath }),
                isQuitting: () => isQuitting
            });
        }
        return extensionPluginsController;
    };

    desktopControlServer = http.createServer((request, response) => {
        const parsedUrl = new URL(request.url || '/', 'http://127.0.0.1');
        const pathname = parsedUrl.pathname;
        if (handleDeploymentUiRequest(request, response, parsedUrl)) return;
        if (request.method === 'GET' && pathname === '/health') {
            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ success: true, launcher: 'rust' }));
            return;
        }
        const suppliedToken = String(request.headers['x-desktop-control-token'] || '');
        if (!isLoopbackAddress(request.socket.remoteAddress) || suppliedToken !== desktopControlToken) {
            response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ success: false, error: '拒绝访问' }));
            return;
        }
        if (serviceControl(request, response, pathname)) return;
        if (pathname.startsWith('/extension-plugins/')) {
            if (ensureExtensionPluginsController().handleRequest(request, response, pathname)) return;
        }
        if (request.method === 'POST' && pathname === '/open-admin') {
            response.writeHead(202, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ success: true }));
            setImmediate(() => launchNativeAdminHost(true));
            return;
        }
        if (request.method === 'POST' && pathname === '/show-dashboard') {
            response.writeHead(202, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ success: true }));
            setImmediate(() => launchNativeAdminHost(false));
            return;
        }
        if (request.method === 'POST' && (pathname === '/prepare-cast' || pathname === '/restore-cast')) {
            const command = pathname === '/prepare-cast' ? 'prepare_cast' : 'restore_cast';
            sendNativeHostCommand(command).then(success => {
                response.writeHead(success ? 202 : 503, { 'content-type': 'application/json; charset=utf-8' });
                response.end(JSON.stringify({ success, command }));
            });
            return;
        }
        if (request.method === 'POST' && pathname === '/minimize-to-tray') {
            response.writeHead(202, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ success: true }));
            if (!hasShownTrayBalloon) {
                hasShownTrayBalloon = true;
                emitHost({ type: 'balloon', title: '热处理数字孪生大屏', message: '程序已最小化到右下角系统托盘，双击图标可随时恢复大屏。' });
            }
            return;
        }
        if (request.method === 'POST' && pathname === '/quit') {
            response.writeHead(202, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ success: true }));
            setImmediate(() => void shutdownAll('control_quit'));
            return;
        }
        response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ success: false, error: '未找到桌面控制命令' }));
    });

    await new Promise((resolve, reject) => {
        desktopControlServer.once('error', reject);
        desktopControlServer.listen(0, '127.0.0.1', () => {
            desktopControlOrigin = `http://127.0.0.1:${desktopControlServer.address().port}`;
            resolve(desktopControlOrigin);
        });
    });
    return desktopControlOrigin;
}

async function startNativeClient(origin, writable) {
    if (isQuitting) return null;
    const clientDir = nativeClientDirectory();
    const executable = path.join(clientDir, 'HeatTreatmentDigitalTwin.exe');
    if (!fs.existsSync(executable)) throw new Error(`原生大屏程序不存在：${executable}`);
    validateNativeClientFiles(clientDir, { io: fs });

    const [outLog, errLog] = await Promise.all([
        createRotatingLogWriter(writable.logsDir, 'native-client.log'),
        createRotatingLogWriter(writable.logsDir, 'native-client-error.log')
    ]);
    nativeLogStream = outLog;
    nativeErrorLogStream = errLog;

    const wsOrigin = origin.replace(/^http/i, 'ws');
    const child = spawn(executable, [
        '-screen-fullscreen', '0',
        '-screen-width', '1600',
        '-screen-height', '900',
        '-logFile', '-'
    ], {
        cwd: clientDir,
        windowsHide: false,
        env: {
            ...process.env,
            HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '',
            NO_PROXY: [process.env.NO_PROXY, 'localhost', '127.0.0.1'].filter(Boolean).join(','),
            DIGITAL_TWIN_BACKEND_HTTP_URL: origin,
            DIGITAL_TWIN_BACKEND_WEBSOCKET_URL: `${wsOrigin}/ws`,
            DIGITAL_TWIN_ADMIN_URL: `${origin}/admin`,
            DIGITAL_TWIN_ADMIN_HOST_PATH: nativeAdminHostExecutable(),
            DIGITAL_TWIN_ADMIN_FIXED_RUNTIME: path.join(path.dirname(nativeAdminHostExecutable()), 'WebView2Runtime'),
            DIGITAL_TWIN_DESKTOP_CONTROL_URL: desktopControlOrigin || '',
            DIGITAL_TWIN_DESKTOP_CONTROL_TOKEN: desktopControlToken || '',
            DIGITAL_TWIN_MAXIMIZE_WINDOW: 'true',
            DIGITAL_TWIN_WINDOW_THEME: 'light'
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    nativeProcess = child;
    child.stdout?.pipe(outLog, { end: false });
    child.stderr?.pipe(errLog, { end: false });
    child.once('exit', () => {
        if (nativeProcess === child) nativeProcess = null;
        outLog.end();
        errLog.end();
        if (!isQuitting) void shutdownAll('unity_closed');
    });
    return child;
}

async function shutdownAll(reason = 'quit') {
    if (isQuitting) return;
    isQuitting = true;
    clearBackendRestartTimer();
    if (autoStartSyncTimer) { clearInterval(autoStartSyncTimer); autoStartSyncTimer = null; }
    if (logCleanupTimer) { clearInterval(logCleanupTimer); logCleanupTimer = null; }
    try {
        if (nativeProcess && !hasProcessExited(nativeProcess)) {
            await terminateProcessTree(nativeProcess, { timeoutMs: 3000 }).catch(() => {});
            nativeProcess = null;
        }
        await stopBackend();
        if (displayGateway?.close) await displayGateway.close().catch(() => {});
        if (mysqlRuntime) { await mysqlRuntime.stop().catch(() => {}); mysqlRuntime = null; }
        if (desktopControlServer) { desktopControlServer.close(); desktopControlServer = null; }
    } finally {
        emitHost({ type: 'quit_ack', reason });
        setTimeout(() => process.exit(0), 150);
    }
}

function attachHostCommandReader() {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', line => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.type === 'shutdown') {
            void shutdownAll(msg.reason || 'host_shutdown');
        } else if (msg.type === 'action') {
            if (msg.action === 'show_dashboard') launchNativeAdminHost(false);
            else if (msg.action === 'show_admin') launchNativeAdminHost(true);
            else if (msg.action === 'open_collector_center') void showCollectorCenter();
            else if (msg.action === 'open_deployment') void showDeploymentWindow();
            else if (msg.action === 'open_logs') emitHost({ type: 'open_path', path: writablePaths?.logsDir || path.join(userDataDir, 'logs') });
            else if (msg.action === 'retry_startup') void bootstrapApplication();
            else if (msg.action === 'restart_unity' && applicationOrigin && writablePaths) {
                void restartNativeClient().catch(() => {});
            }
        }
    });
    process.stdin.on('end', () => void shutdownAll('stdin_closed'));
}

async function bootstrapApplication() {
    try {
        if (process.argv.includes('--collector-center')) {
            await showCollectorCenter();
            await shutdownAll('collector_center_shortcut');
            return;
        }
        if (process.argv.includes('--configure-deployment')) {
            emitHost({ type: 'ready', origin: '' });
            await showDeploymentWindow({ exitOnClose: true });
            return;
        }
        emitProgress('init', 12, '正在准备运行环境', '读取本机部署配置与插件状态');
        const loadedDeployment = resolveDeployment(userDataDir, { packaged: isPackaged });
        const startupPolicy = resolveCollectorStartupPolicy(loadedDeployment, { packaged: isPackaged, platform: process.platform });
        const serviceState = queryWindowsCollectorServiceState();
        const reconciled = reconcileUninstalledCollectorDeployment(loadedDeployment, { startupPolicy, serviceState });
        deployment = reconciled.deployment;
        if (reconciled.switchedToDisplay) {
            await saveDeployment(deploymentFile(userDataDir), deployment).catch(() => {});
        }

        await startDesktopControlServer();
        writablePaths = await initializeWritableData();
        startBackgroundMaintenance(writablePaths.logsDir);

        let upstreamOrigin = '';
        if (deployment.mode === 'client' && deployment.backendOrigin) {
            emitProgress('collector', 48, '正在连接现场采集服务', deployment.backendOrigin);
            upstreamOrigin = deployment.backendOrigin;
            await waitForHealth(`${upstreamOrigin}/api/health`, 60000);
        } else {
            emitProgress('backend', 45, '正在启动本地数据服务', '加载业务接口与前端静态资源');
            displayInternalPort = await findAvailablePort(3101);
            const proc = await startBackend(displayInternalPort, writablePaths);
            upstreamOrigin = `http://127.0.0.1:${displayInternalPort}`;
            await waitForHealth(`${upstreamOrigin}/api/health`, 45000, proc);
        }

        emitProgress('gateway', 70, '正在启动本机网关', `绑定固定访问地址 127.0.0.1:${FIXED_GATEWAY_PORT}`);
        displayGateway = await startDisplayGateway({
            backendOrigin: upstreamOrigin,
            portFile: path.join(userDataDir, 'ui-gateway.json'),
            frontendDir: isPackaged ? resourcePath('frontend') : path.resolve(__dirname, '..', 'frontend', 'dist')
        });
        applicationOrigin = displayGateway.origin || `http://127.0.0.1:${FIXED_GATEWAY_PORT}`;

        emitProgress('unity', 88, '正在启动三维实时大屏', '加载 Unity 场景与内嵌后台窗口');
        await startNativeClient(applicationOrigin, writablePaths);

        await new Promise(r => setTimeout(r, 1500));
        emitHost({ type: 'tray_state', dashboard_ready: true, mode: deployment.mode === 'client' ? '现场采集' : '展示模式' });
        emitHost({ type: 'ready', origin: applicationOrigin });
    } catch (error) {
        emitHost({
            type: 'error',
            title: '启动未完成',
            message: error?.message || String(error),
            detail: writablePaths?.logsDir ? `日志目录：${writablePaths.logsDir}` : ''
        });
    }
}

async function main() {
    attachHostCommandReader();
    await bootstrapApplication();
}

void main();
