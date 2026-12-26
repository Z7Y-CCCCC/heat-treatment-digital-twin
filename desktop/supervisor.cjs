'use strict';
/**
 * Pure Node.js desktop supervisor for the lightweight Rust native launcher
 * (`desktop-launcher-rs/target/release/HeatTreatmentDigitalTwinLauncher.exe`).
 *
 * Zero Electron / Chromium dependency. Reuses the verified desktop modules
 * (`mysqlRuntime`, `displayGateway`, `displayStartup`, `deployment`,
 * `directoryPublish`, `templateData`, `prerequisites`, `activation`,
 * `collectorStartupPolicy`, `collectorPluginPresence`, `collectorLocation`,
 * `collectorInstallFlow`, `screenCastPluginFlow`, `extensionPluginsControl`,
 * `serviceControl`, `standaloneWindows`, `logManager`, `processLifecycle`,
 * `nativeClientPath`) with 100% production parity to `desktop/main.cjs`.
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
const { assertDisplayStartupSupported } = require('./displayStartup.cjs');
const { seedTemplateConfiguration } = require('./templateData.cjs');
const { createRotatingLogWriter, cleanupLogArchives } = require('./logManager.cjs');
const { hasProcessExited, terminateProcessTree } = require('./processLifecycle.cjs');
const { deploymentFile, desktopMachineIdentityFile, resolveDeployment, saveDeployment } = require('./deployment.cjs');
const { resolveCollectorStartupPolicy } = require('./collectorStartupPolicy.cjs');
const { queryWindowsCollectorServiceState, reconcileUninstalledCollectorDeployment } = require('./collectorPluginPresence.cjs');
const { resolveNativeClientPath, validateNativeClientFiles } = require('./nativeClientPath.cjs');
const { createCollectorInstallManager } = require('./collectorInstallFlow.cjs');
const { createScreenCastPluginManager } = require('./screenCastPluginFlow.cjs');
const { createExtensionPluginsController } = require('./extensionPluginsControl.cjs');
const { createServiceControl, collectorCenterArguments } = require('./serviceControl.cjs');
const { collectorCenterExecutable } = require('./collectorLocation.cjs');
const { ensurePrerequisites } = require('./prerequisites.cjs');
const { createStandaloneWindowsController } = require('./standaloneWindows.cjs');
const {
    findAvailablePort,
    waitForHealth,
    normalizeStartupAppearance,
    readStartupAppearance,
    ensureBackendDependencies,
    copyMissingDirectoryContents,
    monitorNativeStartup
} = require('./supervisorHelpers.cjs');

const APP_DATA_FOLDER = 'heat-treatment-digital-twin-desktop';
const FIXED_GATEWAY_PORT = 18081;
const BACKEND_RESTART_DELAYS_MS = [1000, 3000, 10000];
const BACKEND_RESTART_RESET_MS = 60 * 1000;

const isPackaged = process.env.DT_LAUNCHER_PACKAGED === '1'
    || fs.existsSync(path.join(path.dirname(process.env.DT_LAUNCHER_EXE || process.execPath), 'resources', 'backend', 'server.js'));
const projectRoot = isPackaged ? '' : path.resolve(__dirname, '..');
const resourcesDir = isPackaged
    ? path.join(path.dirname(process.env.DT_LAUNCHER_EXE || process.execPath), 'resources')
    : path.join(__dirname, 'resources');

function getUserDataDir() {
    if (process.env.DT_USER_DATA_DIR) return path.resolve(process.env.DT_USER_DATA_DIR);
    if (process.env.APP_USER_DATA_DIR) return path.resolve(process.env.APP_USER_DATA_DIR);
    const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || process.cwd(), 'AppData', 'Roaming');
    return path.join(appData, APP_DATA_FOLDER);
}

function resourcePath(...parts) {
    return path.join(resourcesDir, ...parts);
}

function desktopAssetsDir() {
    const packagedAssets = resourcePath('desktop', 'assets');
    if (isPackaged && fs.existsSync(packagedAssets)) return packagedAssets;
    return path.join(__dirname, 'assets');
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

function isLoopbackAddress(address = '') {
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

const userDataDir = ensureDirectory(getUserDataDir());
let isQuitting = false;
let applicationReadyForInteraction = false;
let deployment = { mode: 'display' };
let writablePaths = null;
let mysqlRuntime = null;
let backendProcess = null;
let backendPort = null;
let backendShutdownToken = null;
let backendAdminToken = null;
let backendLogStream = null;
let backendErrorLogStream = null;
let desktopErrorLogStream = null;
let displayInternalPort = null;
let displayGateway = null;
let applicationOrigin = null;
let desktopControlServer = null;
let desktopControlOrigin = null;
let desktopControlToken = null;
let standaloneWindows = null;
let nativeProcess = null;
let nativeLogStream = null;
let nativeErrorLogStream = null;
let nativeHostReady = false;
const nativeHostReadyWaiters = new Set();
let nativeHostMonitor = null;
let nativeHostProbeBusy = false;
let nativeHostMisses = 0;
let nativeHostRecoveryTimes = [];
let startupAppearance = null;
let collectorInstallManager = null;
let screenCastPluginManager = null;
let extensionPluginsController = null;
let collectorInstallInProgress = false;
let hasShownTrayBalloon = false;
let backendRestartTimer = null;
let backendRestartResetTimer = null;
let backendRestartAttempt = 0;
let backendRestartInProgress = false;
let backendHealthFailures = 0;
let desktopSettingsTimer = null;
let desktopSettingsSyncPromise = null;
let appliedAutoStart = null;
let logCleanupTimer = null;

function logDesktopError(context, error) {
    const message = error?.stack || error?.message || String(error || '未知错误');
    desktopErrorLogStream?.write(`[${new Date().toISOString()}] [${context}] ${message}\n`);
}

function readCachedStartupAppearance() {
    try { return JSON.parse(fs.readFileSync(path.join(userDataDir, 'startup-appearance.json'), 'utf8')); }
    catch { return null; }
}

function applyStartupAppearance(raw, persist = false) {
    startupAppearance = normalizeStartupAppearance(raw);
    if (persist) {
        try {
            fs.writeFileSync(path.join(userDataDir, 'startup-appearance.json'), JSON.stringify(startupAppearance), 'utf8');
        } catch (error) { logDesktopError('startup-appearance-cache', error); }
    }
}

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
        let socket;
        try { socket = net.createConnection(pipePath); }
        catch { finish(false); return; }
        const timer = setTimeout(() => { try { socket.destroy(); } catch {} finish(false); }, timeout);
        socket.once('connect', () => {
            socket.end(`${command}\n`, 'utf8', () => { clearTimeout(timer); finish(true); });
        });
        socket.once('error', () => { clearTimeout(timer); finish(false); });
        socket.once('close', () => { clearTimeout(timer); finish(false); });
    });
}

async function sendNativeHostCommandWithRetry(command) {
    for (let attempt = 0; attempt < 12; attempt += 1) {
        if (await sendNativeHostCommand(command)) return true;
        await new Promise(resolve => setTimeout(resolve, 120));
    }
    return false;
}

function signalNativeHostReady() {
    nativeHostReady = true;
    for (const resolve of nativeHostReadyWaiters) resolve();
    nativeHostReadyWaiters.clear();
}

function waitForNativeHostReady(timeoutMs = 45000) {
    if (nativeHostReady) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const finish = () => {
            clearTimeout(timer);
            nativeHostReadyWaiters.delete(finish);
            resolve();
        };
        const timer = setTimeout(() => {
            nativeHostReadyWaiters.delete(finish);
            reject(new Error('顶部栏与数据组件加载超时，请检查 admin-host.log 和 WebView2 运行环境'));
        }, timeoutMs);
        nativeHostReadyWaiters.add(finish);
    });
}

function startNativeHostMonitor() {
    if (nativeHostMonitor) return;
    nativeHostMonitor = setInterval(async () => {
        if (isQuitting || !applicationReadyForInteraction || nativeHostProbeBusy || !nativeProcess || hasProcessExited(nativeProcess)) return;
        nativeHostProbeBusy = true;
        try {
            if (await sendNativeHostCommand('ping', 800)) { nativeHostMisses = 0; return; }
            if (++nativeHostMisses < 2) return;
            nativeHostRecoveryTimes = nativeHostRecoveryTimes.filter(time => Date.now() - time < 60000);
            if (nativeHostRecoveryTimes.length >= 3) {
                clearInterval(nativeHostMonitor);
                nativeHostMonitor = null;
                logDesktopError('native-host-recover-exhausted', new Error('后台界面连续恢复失败，大屏画面保留'));
                emitHost({
                    type: 'show_message',
                    title: '后台界面恢复提示',
                    message: '后台界面连续恢复失败，大屏画面已保留。请检查 WebView2 与 admin-host.log 后重试。',
                    kind: 'error'
                });
                return;
            }
            nativeHostRecoveryTimes.push(Date.now());
            nativeHostMisses = 0;
            logDesktopError('native-host-recover', new Error('后台界面进程未响应，正在恢复界面；不重启 Unity 或数据服务'));
            launchNativeAdminHost(false);
        } catch (error) {
            logDesktopError('native-host-monitor', error);
        } finally {
            nativeHostProbeBusy = false;
        }
    }, 3000);
    nativeHostMonitor.unref?.();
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
        env: {
            ...process.env,
            HTTP_PROXY: '',
            HTTPS_PROXY: '',
            ALL_PROXY: '',
            NO_PROXY: [process.env.NO_PROXY, 'localhost', '127.0.0.1'].filter(Boolean).join(',')
        },
        stdio: 'ignore'
    });
    child.unref();
}

function launchStandaloneWindow({ windowKey, title, width = 760, height = 850, url, onExit }) {
    const executable = nativeAdminHostExecutable();
    if (!fs.existsSync(executable)) {
        emitHost({ type: 'show_message', title, message: `未找到界面宿主程序：${executable}`, kind: 'error' });
        return null;
    }
    const fixedRuntime = path.join(path.dirname(executable), 'WebView2Runtime');
    const args = [
        '--standalone-window',
        '--window-key', windowKey,
        '--title', title,
        '--width', String(width),
        '--height', String(height),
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
    if (onExit) child.once('exit', onExit);
    else child.unref();
    return child;
}

async function initializeWritableData() {
    const logsDir = ensureDirectory(path.join(userDataDir, 'logs'));
    // A display PC connecting to an external/local collector service never seeds
    // a local database or spawns a second private MySQL instance.
    if (deployment.mode === 'client') {
        return { logsDir, managedMysql: false };
    }
    const dataDir = ensureDirectory(path.join(userDataDir, 'data'));
    const uploadsDir = path.join(userDataDir, 'uploads');
    const databaseFile = path.join(dataDir, 'factory.db');
    const templateRoot = resourcePath('templates');

    await seedTemplateConfiguration(templateRoot, dataDir);
    const dependenciesDir = await ensureBackendDependencies({
        isPackaged,
        userDataDir,
        resourcePath,
        adminHostExecutable: nativeAdminHostExecutable(),
        onProgress: emitProgress
    });
    if (isQuitting) throw new Error('程序正在退出，已取消初始化');

    const templateDb = path.join(templateRoot, 'factory-template.db');
    if (!fs.existsSync(databaseFile) && fs.existsSync(templateDb)) {
        await fs.promises.copyFile(templateDb, databaseFile);
    }
    if (process.env.DESKTOP_SMOKE_ISOLATED !== 'true') {
        await copyMissingDirectoryContents(path.join(templateRoot, 'uploads'), uploadsDir);
    }
    ensureDirectory(path.join(uploadsDir, 'models'));
    ensureDirectory(path.join(uploadsDir, 'audio'));

    const nodeBinary = fs.existsSync(resourcePath('runtime', 'node.exe'))
        ? resourcePath('runtime', 'node.exe')
        : process.execPath;
    const hostScript = isPackaged
        ? resourcePath('backend', 'services', 'privateMysqlHost.js')
        : path.resolve(__dirname, '..', 'backend', 'services', 'privateMysqlHost.js');
    let managedMysql = false;

    const mysqlRuntimeDir = resourcePath('mysql');
    if (fs.existsSync(path.join(mysqlRuntimeDir, 'bin', 'mysqld.exe'))) {
        emitProgress('database', 24, '正在准备本机 MySQL', '初始化本地数据库服务');
        mysqlRuntime = new MysqlRuntime({
            root: userDataDir,
            ...(process.env.DESKTOP_SMOKE_STANDALONE === 'true' && process.env.RELEASE_TEST_MYSQL_PORT
                ? { preferredPort: Number(process.env.RELEASE_TEST_MYSQL_PORT) } : {}),
            ...(isPackaged ? { linkDirectory: path.join(process.env.ProgramData || 'C:\\ProgramData', 'HeatTreatmentDigitalTwinDisplayLinks') } : {}),
            runtimeDir: mysqlRuntimeDir,
            nodeBinary,
            hostScript,
            dependenciesDir,
            templateFile: templateDb,
            onProgress: detail => emitProgress('database', 28, '正在准备本机 MySQL', detail),
            onUnexpectedExit: error => {
                if (isQuitting) return;
                logDesktopError('mysql-runtime', error);
                emitHost({
                    type: 'error',
                    title: applicationReadyForInteraction ? '运行服务暂不可用' : '本机 MySQL 启动失败',
                    message: error?.message || '本机数据库意外退出',
                    detail: `日志目录：${logsDir}`
                });
            }
        });
        const started = await mysqlRuntime.start();
        managedMysql = Boolean(started);
        if (isQuitting) { await mysqlRuntime.stop(); throw new Error('程序正在退出，已取消初始化'); }
    }

    return { dataDir, uploadsDir, logsDir, managedMysql, dependenciesDir };
}

async function startBackend(port, writable) {
    if (isQuitting) throw new Error('程序正在退出');
    if (backendProcess && !hasProcessExited(backendProcess)) return backendProcess;

    const backendEnvironment = { ...process.env };
    if (isPackaged) {
        for (const key of Object.keys(backendEnvironment)) {
            if (/^(APP_DATA_DIR|UPLOADS_DIR|DB_BACKUP_DIR|DB_RECOVERY_DIR|SITE_BACKUP_DIR|SITE_IMPORT_DIR|SITE_BACKUP_MIRROR_DIR|DATA_SOURCE_BACKUP_DIR|LICENSE_FILE)$/i.test(key)) {
                delete backendEnvironment[key];
            }
        }
    }
    if (writable.managedMysql) {
        for (const key of Object.keys(backendEnvironment)) {
            if (/^(MYSQL_(HOST|PORT|USER|PASSWORD|DATABASE)|DB_(TYPE|HOST|PORT|USER|PASSWORD|NAME)|SQLITE_FILE)$/i.test(key)) {
                delete backendEnvironment[key];
            }
        }
    }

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
            ...backendEnvironment,
            NODE_ENV: 'production',
            HOST: '127.0.0.1',
            PORT: String(port),
            APP_DATA_DIR: writable.dataDir,
            UPLOADS_DIR: writable.uploadsDir,
            ...(isPackaged ? {
                DB_BACKUP_DIR: path.join(writable.dataDir, 'backups'),
                DB_RECOVERY_DIR: path.join(writable.dataDir, 'recovery'),
                SITE_BACKUP_DIR: path.join(writable.dataDir, 'site-backups'),
                SITE_IMPORT_DIR: path.join(writable.dataDir, 'site-imports'),
                SITE_BACKUP_MIRROR_DIR: '',
                DATA_SOURCE_BACKUP_DIR: path.join(writable.dataDir, 'data-source-backups'),
                LICENSE_FILE: path.join(writable.dataDir, 'license.json')
            } : {}),
            FRONTEND_DIST: frontendDir,
            APP_RUNTIME_ROLE: 'display',
            APP_RUNTIME_OWNER: 'display',
            ENABLE_CORS: 'false',
            REMOTE_ACCESS_ENABLED: 'false',
            PUBLIC_ORIGIN: '',
            DESKTOP_PACKAGED: isPackaged ? 'true' : 'false',
            LICENSE_ENFORCE: isPackaged ? 'true' : (process.env.LICENSE_ENFORCE ?? 'false'),
            LICENSE_REQUIRE_MACHINE_BOUND: isPackaged ? 'true' : (process.env.LICENSE_REQUIRE_MACHINE_BOUND ?? 'false'),
            LICENSE_PUBLIC_KEY_FILE: isPackaged
                ? resourcePath('licensing', 'license-public-key.pem')
                : (process.env.LICENSE_PUBLIC_KEY_FILE ?? path.join(writable.dataDir, 'license-public-key.pem')),
            LICENSE_MACHINE_ID: isPackaged ? '' : (process.env.LICENSE_MACHINE_ID ?? ''),
            LICENSE_MACHINE_STATE_FILE: isPackaged
                ? desktopMachineIdentityFile(userDataDir)
                : (process.env.LICENSE_MACHINE_STATE_FILE ?? ''),
            DESKTOP_AUTO_START_SUPPORTED: isPackaged && process.platform === 'win32' && process.env.DISABLE_AUTO_START !== 'true' ? 'true' : 'false',
            SQLITE_RECOVERY_TEMPLATE: process.env.SQLITE_RECOVERY_TEMPLATE ?? resourcePath('templates', 'factory-template.db'),
            SQLITE_UPGRADE_TEMPLATE: process.env.SQLITE_UPGRADE_TEMPLATE ?? resourcePath('templates', 'factory-template.db'),
            DESKTOP_SHUTDOWN_TOKEN: backendShutdownToken,
            ADMIN_API_TOKEN: backendAdminToken,
            DESKTOP_CONTROL_URL: desktopControlOrigin || '',
            DESKTOP_CONTROL_TOKEN: desktopControlToken || '',
            SCREEN_CAST_PLUGIN_MODE: '1',
            SCREEN_CAST_PLUGIN_DIR: path.join(userDataDir, 'plugins', 'screen-cast'),
            CAST_WINDOW_TITLE: process.env.CAST_WINDOW_TITLE || 'Heat Treatment Digital Twin',
            NODE_PATH: writable.dependenciesDir || resourcePath('backend-dependencies'),
            ...(writable.managedMysql ? {
                MYSQLDUMP_PATH: resourcePath('mysql', 'bin', 'mysqldump.exe'),
                MYSQL_CLIENT_PATH: resourcePath('mysql', 'bin', 'mysql.exe')
            } : {})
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
        if (wasCurrent) sendNativeHostCommandWithRetry('restore_cast').catch(() => {});
        if (wasCurrent && !isQuitting && !collectorInstallInProgress && !backendRestartInProgress) {
            const err = new Error(`本地数据服务异常退出（代码 ${code ?? 'null'}，信号 ${signal || 'none'}）`);
            logDesktopError('backend-exit', err);
            scheduleBackendRestart(writable, port, err.message);
        }
    });
    return child;
}

function clearBackendRestartTimer() {
    if (backendRestartTimer) { clearTimeout(backendRestartTimer); backendRestartTimer = null; }
    if (backendRestartResetTimer) { clearTimeout(backendRestartResetTimer); backendRestartResetTimer = null; }
}

function scheduleBackendRestart(writable, port, reason) {
    if (isQuitting || collectorInstallInProgress || backendRestartInProgress || deployment.mode === 'client') return;
    if (backendRestartTimer) return;
    if (backendRestartAttempt >= BACKEND_RESTART_DELAYS_MS.length) {
        const message = `本地数据服务连续 ${backendRestartAttempt} 次自动恢复失败`;
        logDesktopError('backend-restart-exhausted', new Error(`${message}：${reason || '未知原因'}`));
        emitHost({
            type: 'error',
            title: '运行服务暂不可用',
            message: `${message}。大屏画面已保留，请查看 logs/backend-error.log 后重试。`,
            detail: writable?.logsDir ? `日志目录：${writable.logsDir}` : ''
        });
        return;
    }
    const delayMs = BACKEND_RESTART_DELAYS_MS[backendRestartAttempt];
    backendRestartAttempt += 1;
    emitHost({ type: 'tray_state', dashboard_ready: false, mode: `恢复中(${backendRestartAttempt})` });
    backendRestartTimer = setTimeout(async () => {
        backendRestartTimer = null;
        if (isQuitting || collectorInstallInProgress || deployment.mode === 'client') return;
        backendRestartInProgress = true;
        backendHealthFailures = 0;
        let restarted = null;
        try {
            restarted = await startBackend(port, writable);
            await waitForHealth(`http://127.0.0.1:${port}/api/health`, { timeoutMs: 60000, watchedProcess: restarted, deploymentMode: deployment.mode });
            if (displayGateway?.setBackendOrigin) displayGateway.setBackendOrigin(`http://127.0.0.1:${port}`);
            emitHost({ type: 'tray_state', dashboard_ready: true, mode: '展示模式' });
            if (backendRestartResetTimer) clearTimeout(backendRestartResetTimer);
            backendRestartResetTimer = setTimeout(() => {
                backendRestartAttempt = 0;
                backendRestartResetTimer = null;
            }, BACKEND_RESTART_RESET_MS);
            backendRestartResetTimer.unref?.();
        } catch (err) {
            logDesktopError('backend-restart-failed', err);
            if (restarted && !hasProcessExited(restarted)) {
                await terminateProcessTree(restarted, { timeoutMs: 3000 }).catch(() => {});
            }
            backendRestartInProgress = false;
            scheduleBackendRestart(writable, port, err?.message || reason);
            return;
        }
        backendRestartInProgress = false;
    }, delayMs);
    backendRestartTimer.unref?.();
}

function readRuntimeSettings(port) {
    return new Promise((resolve, reject) => {
        const req = http.get({
            hostname: '127.0.0.1',
            port,
            path: '/api/system/runtime',
            timeout: 2500,
            headers: { Accept: 'application/json', 'X-Admin-Token': backendAdminToken || '' }
        }, response => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', chunk => { body += chunk; });
            response.on('end', () => {
                if (response.statusCode !== 200) return reject(new Error(`读取运行配置 HTTP ${response.statusCode}`));
                try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('读取运行配置超时')));
    });
}

function probeBackendHealth(port) {
    return new Promise((resolve, reject) => {
        const req = http.get({
            hostname: '127.0.0.1',
            port,
            path: '/api/health',
            timeout: 2500,
            headers: { Accept: 'application/json' }
        }, response => {
            response.resume();
            if (response.statusCode === 200) resolve();
            else reject(new Error(`后端健康探测 HTTP ${response.statusCode}`));
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('后端健康探测超时')));
    });
}

async function syncAutoStartOnce() {
    if (isQuitting || !backendPort || !backendAdminToken || collectorInstallInProgress) return;
    try {
        const runtime = await readRuntimeSettings(backendPort);
        backendHealthFailures = 0;
        if (isPackaged && runtime?.auto_start_supported) {
            const enabled = runtime.auto_start_enabled === true;
            if (enabled !== appliedAutoStart) {
                appliedAutoStart = enabled;
                emitHost({ type: 'set_auto_start', enabled });
            }
        }
    } catch (error) {
        logDesktopError('runtime-settings-sync', error);
        if (backendRestartInProgress) return;
        try {
            await probeBackendHealth(backendPort);
            backendHealthFailures = 0;
            return;
        } catch (healthError) {
            logDesktopError('backend-health-probe', healthError);
        }
        backendHealthFailures += 1;
        if (backendHealthFailures >= 3 && backendProcess && !isQuitting) {
            backendHealthFailures = 0;
            logDesktopError('backend-watchdog', new Error('后端健康探测连续失败，准备自动重启'));
            try { backendProcess.kill(); } catch {}
        }
    }
}

function syncDesktopSettings() {
    if (!backendPort) return Promise.resolve();
    if (desktopSettingsSyncPromise) return desktopSettingsSyncPromise;
    const pending = syncAutoStartOnce();
    desktopSettingsSyncPromise = pending;
    const clear = () => { if (desktopSettingsSyncPromise === pending) desktopSettingsSyncPromise = null; };
    pending.then(clear, clear);
    return pending;
}

function startDesktopSettingsSync() {
    if (desktopSettingsTimer) clearInterval(desktopSettingsTimer);
    desktopSettingsTimer = setInterval(() => {
        void syncDesktopSettings().catch(err => logDesktopError('runtime-settings-sync', err));
    }, 4000);
    desktopSettingsTimer.unref?.();
    return syncDesktopSettings();
}

function startBackgroundMaintenance(logsDir) {
    if (logCleanupTimer) clearInterval(logCleanupTimer);
    void cleanupLogArchives(logsDir).catch(() => {});
    logCleanupTimer = setInterval(() => void cleanupLogArchives(logsDir).catch(() => {}), 6 * 60 * 60 * 1000);
    logCleanupTimer.unref?.();
}

async function stopBackend() {
    clearBackendRestartTimer();
    backendRestartAttempt = 0;
    backendHealthFailures = 0;
    backendRestartInProgress = false;
    const child = backendProcess;
    const port = backendPort;
    const token = backendShutdownToken;
    backendProcess = null;
    backendPort = null;
    backendShutdownToken = null;
    backendAdminToken = null;
    if (!child || hasProcessExited(child)) return;
    if (port && token) {
        await new Promise(resolve => {
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                path: '/api/internal/shutdown',
                method: 'POST',
                timeout: 2500,
                headers: {
                    'x-shutdown-token': token,
                    'content-length': '0'
                }
            }, res => { res.resume(); resolve(); });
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
    nativeHostReady = false;
    if (prev && !hasProcessExited(prev)) {
        await terminateProcessTree(prev, { timeoutMs: 3000 }).catch(() => {});
    }
    if (!isQuitting) {
        await startNativeClient(applicationOrigin, writablePaths);
        await waitForNativeHostReady(45000);
    }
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
    const url = `${desktopControlOrigin}/deployment/index.html?token=${encodeURIComponent(standaloneWindows.deploymentUiToken)}`;
    launchStandaloneWindow({
        windowKey: 'deployment',
        title: '部署与连接',
        width: 760,
        height: 850,
        url,
        onExit: exitOnClose ? () => { if (!isQuitting) void shutdownAll('deployment_window_closed'); } : null
    });
}

async function startDesktopControlServer() {
    if (desktopControlServer) return desktopControlOrigin;
    desktopControlToken = crypto.randomBytes(32).toString('hex');
    standaloneWindows = createStandaloneWindowsController({
        userDataDir,
        isPackaged,
        desktopAssetsDir,
        emitHost,
        launchStandaloneWindow
    });
    const serviceControl = createServiceControl({
        restart: restartNativeClient,
        openCenter: options => showCollectorCenter({ strict: true, ...options })
    });

    const restoreDisplayMode = async () => {
        deployment = { mode: 'display' };
        if (!writablePaths || !writablePaths.dataDir || !mysqlRuntime) writablePaths = await initializeWritableData();
        const nextPort = displayInternalPort || await findAvailablePort(3101);
        displayInternalPort = nextPort;
        const resumed = await startBackend(nextPort, writablePaths);
        await waitForHealth(`http://127.0.0.1:${nextPort}/api/health`, { timeoutMs: 45000, watchedProcess: resumed, deploymentMode: deployment.mode });
        if (displayGateway?.setBackendOrigin) displayGateway.setBackendOrigin(`http://127.0.0.1:${nextPort}`);
        void startDesktopSettingsSync().catch(() => {});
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
                    if (desktopSettingsTimer) { clearInterval(desktopSettingsTimer); desktopSettingsTimer = null; }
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
                    if (isPackaged) emitHost({ type: 'set_auto_start', enabled: true });
                    collectorInstallInProgress = false;
                },
                switchGatewayToDisplay: async () => {
                    collectorInstallInProgress = true;
                    try {
                        deployment = { mode: 'display' };
                        await saveDeployment(deploymentFile(userDataDir), deployment);
                        await restoreDisplayMode();
                    } finally { collectorInstallInProgress = false; }
                },
                logError: error => logDesktopError('collector-plugin-install', error)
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
                }),
                logError: error => logDesktopError('screen-cast-plugin', error)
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
                isQuitting: () => isQuitting,
                logError: error => logDesktopError('extension-plugins', error)
            });
        }
        return extensionPluginsController;
    };

    desktopControlServer = http.createServer((request, response) => {
        const parsedUrl = new URL(request.url || '/', 'http://127.0.0.1');
        const pathname = parsedUrl.pathname;
        if (standaloneWindows.handleRequest(request, response, parsedUrl)) return;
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
        if (request.method === 'GET' && /^\/collector-plugin\/install\/[a-f0-9]{32}$/.test(pathname)) {
            const status = collectorInstallManager?.getStatus(pathname.split('/').pop());
            response.writeHead(status ? 200 : 404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            response.end(JSON.stringify(status ? { success: true, ...status } : { success: false, code: 'COLLECTOR_INSTALL_NOT_FOUND' }));
            return;
        }
        if (request.method === 'POST' && /^\/collector-plugin\/install\/[a-f0-9]{32}\/(pause|resume|cancel)$/.test(pathname)) {
            const parts = pathname.split('/');
            const action = parts.pop();
            const opId = parts.pop();
            const mgr = collectorInstallManager;
            const next = mgr && action === 'pause' ? mgr.pause(opId)
                : mgr && action === 'resume' ? mgr.resume(opId)
                : mgr && action === 'cancel' ? mgr.cancel(opId) : null;
            response.writeHead(next ? 200 : 409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            response.end(JSON.stringify(next ? { success: true, ...next } : { success: false, code: 'COLLECTOR_INSTALL_NOT_FOUND' }));
            return;
        }
        if (request.method === 'POST' && (pathname === '/collector-plugin/install' || pathname === '/collector-plugin/uninstall')) {
            if (isQuitting) {
                response.writeHead(409, { 'content-type': 'application/json; charset=utf-8' });
                response.end(JSON.stringify({ success: false, code: 'BUSY' }));
                return;
            }
            try {
                const mgr = ensureCollectorInstallManager();
                const result = pathname === '/collector-plugin/uninstall' ? mgr.startUninstall() : mgr.start();
                response.writeHead(202, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                response.end(JSON.stringify({ success: true, accepted: Boolean(result?.accepted), operationId: result?.operationId }));
            } catch (error) {
                logDesktopError('collector-plugin-install', error);
                const code = ['COLLECTOR_PACKAGE_NOT_FOUND', 'COLLECTOR_INSTALL_INVALID_SOURCE', 'COLLECTOR_INSTALL_FAILED', 'COLLECTOR_UNINSTALL_FAILED', 'COLLECTOR_NOT_INSTALLED', 'BUSY'].includes(error?.code)
                    ? error.code : 'COLLECTOR_INSTALL_FAILED';
                response.writeHead(code === 'BUSY' ? 409 : code === 'COLLECTOR_PACKAGE_NOT_FOUND' ? 404 : 400, { 'content-type': 'application/json; charset=utf-8' });
                response.end(JSON.stringify({ success: false, code }));
            }
            return;
        }
        if (request.method === 'POST' && pathname === '/startup-ready') {
            response.writeHead(202, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ success: true }));
            setImmediate(signalNativeHostReady);
            return;
        }
        if (request.method === 'POST' && ['/appearance/light', '/appearance/dark'].includes(pathname)) {
            applyStartupAppearance({ ...(startupAppearance || {}), theme: pathname.endsWith('/dark') ? 'dark' : 'light' }, true);
            response.writeHead(202, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ success: true }));
            return;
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
            sendNativeHostCommandWithRetry(command).then(success => {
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
                emitHost({ type: 'balloon', title: '热处理数字孪生大屏', message: '程序仍在后台运行。双击右下角托盘图标可打开软件。' });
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

async function startNativeClient(origin, writable, startupProgressCallback = null) {
    if (isQuitting) throw new Error('程序正在退出，已取消三维大屏启动');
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
    const noProxy = [process.env.NO_PROXY, 'localhost', '127.0.0.1'].filter(Boolean).join(',');
    const nativeArgs = process.env.NATIVE_CLIENT_SMOKE_MODE === 'true'
        ? ['-batchmode', '-force-d3d11', '-screen-fullscreen', '0', '-screen-width', '960', '-screen-height', '540', '-logFile', '-']
        : ['-screen-fullscreen', '0', '-screen-width', '1600', '-screen-height', '900', '-logFile', '-'];

    nativeHostReady = false;
    const child = spawn(executable, nativeArgs, {
        cwd: clientDir,
        windowsHide: false,
        env: {
            ...process.env,
            HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '',
            NO_PROXY: noProxy,
            no_proxy: noProxy,
            DIGITAL_TWIN_BACKEND_HTTP_URL: origin,
            DIGITAL_TWIN_BACKEND_WEBSOCKET_URL: `${wsOrigin}/ws`,
            DIGITAL_TWIN_ADMIN_URL: `${origin}/admin`,
            DIGITAL_TWIN_ADMIN_HOST_PATH: nativeAdminHostExecutable(),
            DIGITAL_TWIN_ADMIN_FIXED_RUNTIME: path.join(path.dirname(nativeAdminHostExecutable()), 'WebView2Runtime'),
            DIGITAL_TWIN_DESKTOP_CONTROL_URL: desktopControlOrigin || '',
            DIGITAL_TWIN_DESKTOP_CONTROL_TOKEN: desktopControlToken || '',
            DIGITAL_TWIN_MAXIMIZE_WINDOW: 'true',
            DIGITAL_TWIN_WINDOW_THEME: startupAppearance?.theme || 'light'
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    nativeProcess = child;
    child.stdout?.pipe(outLog, { end: false });
    child.stderr?.pipe(errLog, { end: false });
    child.once('exit', (code, signal) => {
        const wasCurrent = nativeProcess === child;
        if (wasCurrent) {
            nativeProcess = null;
            nativeHostReady = false;
        }
        outLog.end();
        errLog.end();
        if (!isQuitting && wasCurrent && applicationReadyForInteraction) {
            if (code !== 0) {
                logDesktopError('native-client-exit', new Error(`Unity 原生大屏异常退出（代码 ${code ?? signal ?? '未知'}）`));
            }
            void shutdownAll('unity_closed');
        }
    });
    const timeoutMs = Math.max(30000, Number(process.env.DESKTOP_NATIVE_STARTUP_TIMEOUT_MS || 300000));
    return {
        process: child,
        ready: startupProgressCallback ? monitorNativeStartup(child, startupProgressCallback, timeoutMs) : Promise.resolve()
    };
}

async function shutdownAll(reason = 'quit') {
    if (isQuitting) return;
    isQuitting = true;
    clearBackendRestartTimer();
    if (desktopSettingsTimer) { clearInterval(desktopSettingsTimer); desktopSettingsTimer = null; }
    if (logCleanupTimer) { clearInterval(logCleanupTimer); logCleanupTimer = null; }
    if (nativeHostMonitor) { clearInterval(nativeHostMonitor); nativeHostMonitor = null; }
    try {
        await Promise.allSettled([
            nativeProcess && !hasProcessExited(nativeProcess)
                ? terminateProcessTree(nativeProcess, { timeoutMs: 3000 })
                : Promise.resolve(),
            stopBackend().finally(() => (mysqlRuntime ? mysqlRuntime.stop() : Promise.resolve())),
            displayGateway?.close ? displayGateway.close() : Promise.resolve()
        ]);
        nativeProcess = null;
        mysqlRuntime = null;
        if (desktopControlServer) {
            try { desktopControlServer.closeIdleConnections?.(); } catch {}
            try { desktopControlServer.closeAllConnections?.(); } catch {}
            desktopControlServer.close();
            desktopControlServer = null;
        }
    } finally {
        desktopErrorLogStream?.end();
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

async function runPackagedPrerequisitesCheck() {
    if (!isPackaged) return;
    const script = resourcePath('prerequisites', 'RuntimePrerequisites.ps1');
    if (!fs.existsSync(script)) return;
    emitProgress('environment', 5, '正在检查运行环境', '检查 Windows、WebView2 与 Microsoft 运行库');
    await ensurePrerequisites({
        script,
        runtimeRoot: resourcePath('prerequisites'),
        dialog: {
            // In packaged unattended/silent installs, proceed directly to offline install
            // when a bundled runtime prerequisite is missing; errors still surface clearly.
            showMessageBox: async () => ({ response: 0 })
        },
        shell: { openExternal: target => emitHost({ type: 'open_path', path: target }) },
        reportFile: path.join(userDataDir, 'logs', 'prerequisites-last.json'),
        onProgress: (title, detail) => emitProgress('environment', 8, title, detail)
    });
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
        startupAppearance = normalizeStartupAppearance(readCachedStartupAppearance() || {});
        await runPackagedPrerequisitesCheck();

        emitProgress('init', 12, '正在准备运行环境', '读取本机部署配置与插件状态');
        const loadedDeployment = resolveDeployment(userDataDir, { packaged: isPackaged });
        const startupPolicy = resolveCollectorStartupPolicy(loadedDeployment, { packaged: isPackaged, platform: process.platform });
        const serviceState = queryWindowsCollectorServiceState();
        const reconciled = reconcileUninstalledCollectorDeployment(loadedDeployment, { startupPolicy, serviceState });
        deployment = reconciled.deployment;
        if (reconciled.switchedToDisplay) {
            await saveDeployment(deploymentFile(userDataDir), deployment).catch(() => {});
        }

        writablePaths = await initializeWritableData();
        desktopErrorLogStream = await createRotatingLogWriter(writablePaths.logsDir, 'desktop-error.log');
        startBackgroundMaintenance(writablePaths.logsDir);

        await startDesktopControlServer();

        let upstreamOrigin = '';
        let initialBackendProcess = null;
        if (deployment.mode === 'client' && deployment.backendOrigin) {
            upstreamOrigin = deployment.backendOrigin;
        } else {
            emitProgress('backend', 41, '正在启动本地数据服务', '连接配置数据库并载入现场配置');
            displayInternalPort = await findAvailablePort(3101);
            initialBackendProcess = await startBackend(displayInternalPort, writablePaths);
            upstreamOrigin = `http://127.0.0.1:${displayInternalPort}`;
        }

        emitProgress('gateway', 46, '正在启动本机网关', `绑定固定访问地址 127.0.0.1:${FIXED_GATEWAY_PORT}`);
        displayGateway = await startDisplayGateway({
            backendOrigin: upstreamOrigin,
            portFile: path.join(userDataDir, 'ui-gateway.json'),
            frontendDir: isPackaged ? resourcePath('frontend') : path.resolve(__dirname, '..', 'frontend', 'dist')
        });
        applicationOrigin = displayGateway.origin || `http://127.0.0.1:${FIXED_GATEWAY_PORT}`;

        const finalPolicy = resolveCollectorStartupPolicy(deployment, { packaged: isPackaged, platform: process.platform });
        emitProgress(
            'backend-health',
            50,
            finalPolicy.installedLocalCollector ? '正在等待本机采集服务就绪' : '正在检查数据服务',
            finalPolicy.installedLocalCollector
                ? `等待 ${deployment.backendOrigin} 完成就绪（最多 5 分钟）；仅等待，不自动重启服务`
                : `等待 ${applicationOrigin} 响应`
        );
        const startupHealth = await waitForHealth(`${applicationOrigin}/api/health`, {
            timeoutMs: finalPolicy.timeoutMs,
            watchedProcess: initialBackendProcess,
            hardBudget: finalPolicy.hardBudget,
            deploymentMode: deployment.mode
        });
        assertDisplayStartupSupported(startupHealth);

        await standaloneWindows.runStandaloneActivation({
            origin: applicationOrigin,
            controlOrigin: desktopControlOrigin,
            onWaiting: () => emitProgress('activation', 54, '等待激活', '复制本机指纹给厂商，粘贴返回的激活码')
        });

        emitProgress('settings', 59, '正在读取系统设置', '同步开机自启、主题与运行参数');
        try {
            const appearancePort = displayInternalPort || (displayGateway?.origin ? new URL(displayGateway.origin).port : null);
            applyStartupAppearance(await readStartupAppearance(appearancePort, backendAdminToken || ''), true);
        } catch (error) {
            logDesktopError('startup-appearance-initial', error);
        }
        let initialSettingsSync = Promise.resolve();
        if (deployment.mode !== 'client') {
            initialSettingsSync = startDesktopSettingsSync();
            initialSettingsSync.catch(() => {});
        } else if (isPackaged) {
            emitHost({ type: 'set_auto_start', enabled: true });
        }

        emitProgress('unity', 69, '正在启动三维大屏', '创建 Unity 渲染进程');
        const nativeStartup = await startNativeClient(applicationOrigin, writablePaths, state => {
            const overall = 70 + Math.round(Math.min(100, Math.max(0, state.progress)) * 0.22);
            emitProgress(
                'unity-scene',
                overall,
                state.step || '正在加载三维场景',
                state.warning ? `最近一次加载异常：${state.warning}` : '正在加载现场层级、设备模型与实时数据'
            );
        });
        await nativeStartup.ready;
        emitHost({ type: 'tray_state', dashboard_ready: true, mode: deployment.mode === 'client' ? '现场采集' : '展示模式' });
        emitHost({ type: 'ready', origin: applicationOrigin });

        const hostReady = waitForNativeHostReady(45000).catch(hostError => {
            logDesktopError('admin-host-ready', hostError);
        });
        await Promise.all([initialSettingsSync, hostReady]);
        if (isQuitting) throw new Error('程序正在退出，已取消启动完成确认');
        if (nativeStartup.process && (nativeProcess !== nativeStartup.process || hasProcessExited(nativeStartup.process))) {
            throw new Error('三维大屏在启动完成前退出，请查看 native-client-error.log');
        }
        applicationReadyForInteraction = true;
        startNativeHostMonitor();
    } catch (error) {
        logDesktopError('application-start', error);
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
