const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, powerSaveBlocker, session, shell, Tray } = require('electron');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const { hasProcessExited, terminateProcess } = require('./processLifecycle.cjs');
const { MysqlRuntime } = require('./mysqlRuntime.cjs');
const { retryFilesystem, publishDirectory } = require('./directoryPublish.cjs');
const { seedTemplateConfiguration } = require('./templateData.cjs');
const { deploymentFile, resolveDeployment, saveDeployment } = require('./deployment.cjs');
const { resolveCollectorStartupPolicy } = require('./collectorStartupPolicy.cjs');
const { runStartupActivation } = require('./activation.cjs');
const { resolveNativeClientPath, validateNativeClientFiles } = require('./nativeClientPath.cjs');
const { createServiceControl, collectorCenterArguments } = require('./serviceControl.cjs');
const {
    cleanupLogArchives,
    createRotatingLogWriter
} = require('./logManager.cjs');

const APP_NAME = '热处理数字孪生大屏';
const backendOnlySmokeMode = !app.isPackaged
    && process.env.NATIVE_CLIENT_SMOKE_MODE === 'true'
    && process.env.DESKTOP_SMOKE_BACKEND_ONLY === 'true';
// 现场大屏需要在无人值守时自动播报，Electron 默认的 Chromium 音频自动播放限制会阻止这一点。
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (process.env.APP_USER_DATA_DIR) {
    app.setPath('userData', path.resolve(process.env.APP_USER_DATA_DIR));
}
let mainWindow = null;
let tray = null;
let backendProcess = null;
let nativeProcess = null;
let mysqlRuntime = null;
let deployment = { mode: 'local' };
let displayPowerRequest = null;
let deploymentWindow = null;
let deploymentHandlersRegistered = false;
const managedProcesses = new Set();
let backendStopPromise = null;
let nativeStopPromise = null;
let backendLogStream = null;
let backendErrorLogStream = null;
let nativeLogStream = null;
let nativeErrorLogStream = null;
let desktopErrorLogStream = null;
let logCleanupTimer = null;
let backendPort = null;
let backendShutdownToken = null;
let backendAdminToken = null;
let applicationOrigin = null;
let displayGateway = null;
let writablePaths = null;
let desktopSettingsTimer = null;
let desktopSettingsSyncPromise = null;
let appliedAutoStartSetting = null;
let desktopControlServer = null;
let desktopControlOrigin = null;
let desktopControlToken = null;
let isQuitting = false;
let collectorInstallInProgress = false;
let collectorInstallManager = null;
let screenCastPluginManager = null;
let extensionPluginsController = null;
let displayInternalPort = null;
let quitReady = false;
let hasShownTrayHint = false;
let mainWindowClosePromptActive = false;
let backendRestartTimer = null;
let backendRestartResetTimer = null;
let backendRestartAttempts = 0;
let backendHealthFailures = 0;
let backendRestartInProgress = false;
let applicationShutdownForceTimer = null;
let applicationReadyForInteraction = false;
let pendingNativeAdminRequest = false;
let startupWindow = null;
let startupWindowClosingForSuccess = false;
let startupAppearance = null;
let startupFailureLogPath = null;
let nativeHostReady = false;
let nativeHostMonitor = null, nativeHostProbeBusy = false, nativeHostMisses = 0;
let nativeHostRecoveryTimes = [];
const nativeHostReadyWaiters = new Set();
const startupState = {
    progress: 0,
    status: 'running',
    title: '正在准备启动环境',
    detail: '正在检查程序组件',
    error: '',
    logPath: '',
    steps: []
};
const BACKEND_RESTART_DELAYS_MS = [1000, 3000, 10000];
const BACKEND_RESTART_RESET_MS = 60 * 1000;

function resourcePath(...parts) {
    const root = app.isPackaged ? process.resourcesPath : path.join(__dirname, 'resources');
    return path.join(root, ...parts);
}

function ensureDirectory(directory) {
    fs.mkdirSync(directory, { recursive: true });
    return directory;
}

function delay(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function trackManagedProcess(child) {
    managedProcesses.add(child);
    child.once('exit', () => managedProcesses.delete(child));
    child.once('error', () => {
        if (!child.pid) managedProcesses.delete(child);
    });
    return child;
}

function sendStartupState() {
    if (!startupWindow || startupWindow.isDestroyed() || startupWindow.webContents.isLoading()) return;
    const serialized = JSON.stringify(startupState).replace(/</g, '\\u003c');
    startupWindow.webContents.executeJavaScript(`window.updateStartup?.(${serialized})`, true).catch(() => {});
}

function normalizeStartupAppearance(raw = {}) {
    const imageUrl = String(raw.imageUrl || '');
    const theme = ['light', 'dark'].includes(raw.theme) ? raw.theme
        : ['#28282b', '#29292c'].includes(String(raw.background).toLowerCase()) ? 'dark' : 'light';
    return {
        preset: raw.preset === 'quiet' ? 'quiet' : 'interactive',
        title: String(raw.title || '正在准备生产现场').slice(0, 48),
        kicker: String(raw.kicker || 'HEAT TREATMENT / DIGITAL TWIN').slice(0, 72),
        theme,
        background: theme === 'dark' ? '#28282b' : '#f5f7fb',
        accent: theme === 'dark' ? '#a8c3b1' : '#2563eb',
        imageUrl: /^\/uploads\/appearance\/[a-f0-9]{32}\.(?:png|jpg|webp)$/.test(imageUrl) ? imageUrl : ''
    };
}

function applyStartupAppearance(raw, persist = false) {
    startupAppearance = normalizeStartupAppearance(raw);
    if (persist) {
        try {
            fs.writeFileSync(path.join(app.getPath('userData'), 'startup-appearance.json'), JSON.stringify(startupAppearance), 'utf8');
        } catch (error) { logDesktopError('startup-appearance-cache', error); }
    }
    if (!startupWindow || startupWindow.isDestroyed() || startupWindow.webContents.isLoading()) return;
    const serialized = JSON.stringify(startupAppearance).replace(/</g, '\\u003c');
    return startupWindow.webContents.executeJavaScript(`window.configureStartup?.(${serialized})`, true).catch(() => {});
}

function readCachedStartupAppearance() {
    try { return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'startup-appearance.json'), 'utf8')); }
    catch { return null; }
}

function updateStartupProgress(id, progress, title, detail = '') {
    const previous = startupState.steps.find(step => step.status === 'running');
    if (previous && previous.id !== id) previous.status = 'done';
    let step = startupState.steps.find(item => item.id === id);
    if (!step) {
        step = { id, title, detail, status: 'running' };
        startupState.steps.push(step);
    } else {
        step.title = title;
        step.detail = detail;
        step.status = 'running';
    }
    startupState.progress = Math.max(startupState.progress, Math.min(100, Math.round(progress)));
    startupState.status = 'running';
    startupState.title = title;
    startupState.detail = detail;
    startupState.error = '';
    sendStartupState();
}

function completeStartupProgress() {
    const current = startupState.steps.find(step => step.status === 'running');
    if (current) current.status = 'done';
    startupState.progress = 100;
    startupState.status = 'success';
    startupState.title = '启动完成';
    startupState.detail = '登录入口与顶部组件已就绪';
    sendStartupState();
}

function startupAction(url) {
    let action = '';
    try { action = new URL(url).hostname; } catch (error) { return; }
    if (action === 'open-log') {
        if (startupFailureLogPath && fs.existsSync(startupFailureLogPath)) {
            shell.showItemInFolder(startupFailureLogPath);
        } else {
            shell.openPath(path.join(app.getPath('userData'), 'logs')).catch(() => {});
        }
        return;
    }
    if (action === 'restart') {
        app.relaunch();
        app.quit();
        return;
    }
    if (action === 'configure') { void showDeploymentWindow(); return; }
    if (action === 'collector-center') { void showCollectorCenter(); return; }
    if (action === 'exit') app.quit();
}

async function showRuntimeFailure(message) {
    // A failed local API is not an instruction to destroy the Unity scene.
    await showStartupFailure(new Error(message));
    startupState.title = '运行服务暂不可用';
    startupState.detail = '大屏画面保留。可查看日志，确认保存情况后再重启程序。';
    sendStartupState();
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
                clearInterval(nativeHostMonitor); nativeHostMonitor = null;
                await showRuntimeFailure('后台界面连续恢复失败，大屏画面保留。请检查 WebView2 和 admin-host.log 后重试。');
                return;
            }
            nativeHostRecoveryTimes.push(Date.now()); nativeHostMisses = 0;
            logDesktopError('native-host-recover', new Error('后台界面进程未响应，正在恢复界面；不重启 Unity 或数据服务'));
            launchNativeAdminHost(false);
        } catch (error) { logDesktopError('native-host-monitor', error); }
        finally { nativeHostProbeBusy = false; }
    }, 3000);
    nativeHostMonitor.unref?.();
}

async function createStartupWindow() {
    if (startupWindow && !startupWindow.isDestroyed()) return startupWindow;
    startupWindowClosingForSuccess = false;
    startupAppearance = normalizeStartupAppearance(startupAppearance || readCachedStartupAppearance() || {});
    startupWindow = new BrowserWindow({
        width: 440,
        height: 200,
        frame: false,
        transparent: false,
        resizable: false,
        movable: true,
        maximizable: false,
        minimizable: false,
        show: false,
        center: true,
        alwaysOnTop: true,
        skipTaskbar: true,
        backgroundColor: startupAppearance.background,
        icon: path.join(__dirname, 'assets', 'icon.png'),
        webPreferences: {
            preload: path.join(__dirname, 'startup-preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
        }
    });
    startupWindow.webContents.on('will-navigate', (event, targetUrl) => {
        if (!targetUrl.startsWith('startup-action://')) return;
        event.preventDefault();
        startupAction(targetUrl);
    });
    startupWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (url.startsWith('startup-action://')) startupAction(url);
        return { action: 'deny' };
    });
    startupWindow.on('closed', () => {
        const shouldQuit = !startupWindowClosingForSuccess && !applicationReadyForInteraction;
        startupWindow = null;
        startupWindowClosingForSuccess = false;
        if (shouldQuit && !isQuitting) setImmediate(() => app.quit());
    });
    await startupWindow.loadFile(path.join(__dirname, 'assets', 'startup.html'));
    if (!startupWindow || startupWindow.isDestroyed()) throw new Error('启动加载页面创建失败');
    await applyStartupAppearance(startupAppearance);
    if (!backendOnlySmokeMode) {
        startupWindow.show();
        startupWindow.focus();
    }
    sendStartupState();
    // loadFile has already completed. Yield for painting without an artificial
    // minimum wait before real startup work can begin.
    await delay(0);
    return startupWindow;
}

function closeStartupWindow() {
    if (!startupWindow || startupWindow.isDestroyed()) return;
    startupWindowClosingForSuccess = true;
    startupWindow.setAlwaysOnTop(false);
    startupWindow.close();
}

function persistStartupFailure(error) {
    const logDirectory = ensureDirectory(path.join(app.getPath('userData'), 'logs'));
    const filename = path.join(logDirectory, 'startup-error.log');
    const message = error?.stack || error?.message || String(error || '未知启动错误');
    try {
        fs.appendFileSync(filename, `[${new Date().toISOString()}] ${message}\n`, 'utf8');
    } catch (writeError) { /* startup UI will still show the original error */ }
    return filename;
}

async function showStartupFailure(error) {
    startupFailureLogPath = persistStartupFailure(error);
    if (backendOnlySmokeMode) {
        app.quit();
        return;
    }
    const current = startupState.steps.find(step => step.status === 'running');
    if (current) current.status = 'error';
    startupState.status = 'error';
    startupState.title = '程序启动失败';
    startupState.detail = '请查看下面的失败原因，修复后可重新启动';
    startupState.error = error?.message || String(error || '未知启动错误');
    startupState.logPath = startupFailureLogPath;
    if (!startupWindow || startupWindow.isDestroyed()) await createStartupWindow();
    startupWindow?.setSize(620, 360);
    startupWindow?.center();
    startupWindow?.setSkipTaskbar(false);
    sendStartupState();
    startupWindow?.show();
    startupWindow?.focus();
}

function signalNativeHostReady() {
    nativeHostReady = true;
    for (const resolve of nativeHostReadyWaiters) resolve();
    nativeHostReadyWaiters.clear();
}

function waitForNativeHostReady(timeoutMs = 30000) {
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

async function copyMissingDirectoryContents(source, destination) {
    if (!fs.existsSync(source)) return;
    ensureDirectory(destination);
    await fs.promises.cp(source, destination, {
        recursive: true,
        force: false,
        errorOnExist: false
    });
}

function backendDependenciesReady(directory) {
    return Boolean(directory) && [
        path.join(directory, 'express', 'package.json'),
        path.join(directory, 'better-sqlite3', 'package.json'),
        path.join(directory, 'ws', 'package.json')
    ].every(filename => fs.existsSync(filename));
}

async function ensureBackendDependencies() {
    // The workspace server already resolves this exact dependency tree itself.
    // Do not unpack a second copy into each developer/test profile. Installed
    // customers still use the verified bundled archive below.
    if (!app.isPackaged) {
        const workspaceModules = path.resolve(__dirname, '..', 'backend', 'node_modules');
        if (backendDependenciesReady(workspaceModules)) return workspaceModules;
    }
    const tarFile = resourcePath('backend-dependencies.tar');
    const uncompressedDir = resourcePath('backend-dependencies');

    if (!fs.existsSync(tarFile) && backendDependenciesReady(uncompressedDir)) {
        return uncompressedDir;
    }
    if (!fs.existsSync(tarFile)) {
        throw new Error('安装资源不完整：缺少 backend-dependencies.tar');
    }

    const root = app.getPath('userData');
    const targetDir = path.join(root, 'backend-dependencies');
    const stagingDir = path.join(root, `backend-dependencies.preparing-${process.pid}`);
    const markerFile = path.join(targetDir, '.prepared');

    // Compare content, not installer/copy mtime. Identical dependency payloads
    // survive later upgrades without expanding thousands of files again.
    const archiveHash = await new Promise((resolve, reject) => {
        const digest = require('node:crypto').createHash('sha256');
        const stream = fs.createReadStream(tarFile);
        stream.on('data', chunk => digest.update(chunk));
        stream.on('error', reject); stream.on('end', () => resolve(digest.digest('hex')));
    });
    let needsExtract = true;
    try { needsExtract = fs.readFileSync(markerFile, 'utf8').trim() !== 'sha256:' + archiveHash || !backendDependenciesReady(targetDir); }
    catch { /* Missing/legacy/corrupt markers must not bypass extraction. */ }

    if (needsExtract) {
        updateStartupProgress('resources', 10, '正在准备首次运行环境', '正在解压后端依赖，窗口保持可响应');
        try {
            await retryFilesystem(() => fs.promises.rm(stagingDir, { recursive: true, force: true }));
            await fs.promises.mkdir(stagingDir, { recursive: true });
            await new Promise((resolve, reject) => {
                const extractor = spawn(resourcePath('native-client', 'AdminHost', 'HeatTreatmentAdminHost.exe'),
                    ['--extract-dependencies', tarFile, stagingDir], {
                    windowsHide: true,
                    stdio: 'ignore'
                });
                extractor.once('error', reject);
                extractor.once('close', (code, signal) => {
                    if (code === 0) resolve();
                    else reject(new Error(`依赖包解压失败（代码 ${code ?? signal ?? '未知'}）`));
                });
            });
            if (!backendDependenciesReady(stagingDir)) {
                throw new Error('依赖包解压完成，但关键模块不完整');
            }
            await fs.promises.writeFile(path.join(stagingDir, '.prepared'), 'sha256:' + archiveHash, 'utf8');
            await publishDirectory(stagingDir, targetDir);
        } catch (error) {
            try { await retryFilesystem(() => fs.promises.rm(stagingDir, { recursive: true, force: true })); }
            catch (cleanupError) { console.warn(`依赖暂存目录清理延后：${cleanupError.message}`); }
            throw new Error(`首次启动资源准备失败：${error.message}`);
        }
    }

    if (!backendDependenciesReady(targetDir)) {
        throw new Error('首次启动资源准备失败：后端依赖目录不完整');
    }
    return targetDir;
}

async function initializeWritableData() {
    const root = app.getPath('userData');
    // A display PC never seeds a database or becomes a second PLC collector.
    if (deployment.mode === 'client') {
        return { logsDir: ensureDirectory(path.join(root, 'logs')) };
    }
    const dataDir = ensureDirectory(path.join(root, 'data'));
    const uploadsDir = path.join(root, 'uploads');
    const logsDir = ensureDirectory(path.join(root, 'logs'));
    const databaseFile = path.join(dataDir, 'factory.db');
    const templateRoot = resourcePath('templates');
    await seedTemplateConfiguration(templateRoot, dataDir);
    const dependenciesDir = await ensureBackendDependencies();
    if (isQuitting) throw new Error('程序正在退出，已取消初始化');

    if (!fs.existsSync(databaseFile)) {
        await fs.promises.copyFile(path.join(templateRoot, 'factory-template.db'), databaseFile);
    }
    if (process.env.DESKTOP_SMOKE_ISOLATED !== 'true') {
        await copyMissingDirectoryContents(path.join(templateRoot, 'uploads'), uploadsDir);
    }
    ensureDirectory(path.join(uploadsDir, 'models'));
    ensureDirectory(path.join(uploadsDir, 'audio'));

    if (isQuitting) throw new Error('程序正在退出，已取消初始化');
    mysqlRuntime = new MysqlRuntime({
        root,
        ...(process.env.DESKTOP_SMOKE_STANDALONE === 'true' && process.env.RELEASE_TEST_MYSQL_PORT
            ? { preferredPort: Number(process.env.RELEASE_TEST_MYSQL_PORT) } : {}),
        ...(app.isPackaged ? { linkDirectory: path.join(process.env.ProgramData || 'C:\\ProgramData', 'HeatTreatmentDigitalTwinDisplayLinks') } : {}),
        runtimeDir: resourcePath('mysql'),
        nodeBinary: resourcePath('runtime', 'node.exe'),
        hostScript: app.isPackaged ? resourcePath('backend', 'services', 'privateMysqlHost.js')
            : path.resolve(__dirname, '..', 'backend', 'services', 'privateMysqlHost.js'),
        dependenciesDir,
        templateFile: path.join(templateRoot, 'factory-template.db'),
        onProgress: detail => updateStartupProgress('database', 16, '正在准备本机 MySQL', detail),
        onUnexpectedExit: error => {
            if (isQuitting) return;
            logDesktopError('mysql-runtime', error);
            const report = applicationReadyForInteraction ? showRuntimeFailure(error.message) : showStartupFailure(error);
            report.catch(displayError => logDesktopError('mysql-error-ui', displayError));
        }
    });
    const managedMysql = await mysqlRuntime.start();
    if (mysqlRuntime.child) trackManagedProcess(mysqlRuntime.child);
    if (isQuitting) { await mysqlRuntime.stop(); throw new Error('程序正在退出，已取消初始化'); }
    return { dataDir, uploadsDir, logsDir, dependenciesDir, managedMysql: Boolean(managedMysql) };
}

function configureAutoStart(enabled) {
    if (!app.isPackaged || process.platform !== 'win32' || process.env.DISABLE_AUTO_START === 'true') return false;
    try {
        app.setLoginItemSettings({
            openAtLogin: Boolean(enabled),
            openAsHidden: false,
            path: process.execPath,
            args: ['--autostart']
        });
        return true;
    } catch (error) {
        logDesktopError('auto-start', error);
        return false;
    }
}

function findAvailablePort(startPort = 3001) {
    return new Promise((resolve, reject) => {
        const tryPort = (port) => {
            const server = net.createServer();
            server.unref();
            server.once('error', (error) => {
                if (error.code === 'EADDRINUSE' && port < startPort + 50) {
                    tryPort(port + 1);
                    return;
                }
                reject(error);
            });
            server.listen(port, '127.0.0.1', () => {
                const selected = server.address().port;
                server.close(() => resolve(selected));
            });
        };
        tryPort(startPort);
    });
}

function waitForHealth(url, timeoutMs = 30000, processToWatch = null, hardBudget = false) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        let budgetFinished = false, deadlineTimer = null;
        const activeRequests = new Set(), retryTimers = new Set();
        const timeoutError = () => new Error(hardBudget
            ? `等待本机采集服务就绪超过 5 分钟（${url}）；未自动重启服务，请查看采集服务日志后重试`
            : (deployment.mode === 'client'
                ? `无法连接采集服务 ${url}，请检查服务端是否运行、地址与防火墙设置`
                : '本地服务启动超时'));
        const finish = (error = null, health = null) => {
            if (hardBudget) {
                if (budgetFinished) return;
                budgetFinished = true;
                clearTimeout(deadlineTimer);
                for (const timer of retryTimers) clearTimeout(timer);
                for (const request of activeRequests) request.destroy();
            }
            if (error) reject(error); else resolve(health);
        };
        // The extended local-service wait must also end if a response keeps
        // trickling bytes; the socket inactivity timer is not a total budget.
        if (hardBudget) deadlineTimer = setTimeout(() => finish(timeoutError()), timeoutMs);
        const check = () => {
            if (hardBudget && budgetFinished) return;
            let attemptRetried = false;
            const retryAttempt = () => {
                // A destroyed/aborted HTTP response may emit errors on both
                // request and response. Do not multiply local-service probes.
                if (hardBudget) {
                    if (budgetFinished || attemptRetried) return;
                    attemptRetried = true;
                }
                retry();
            };
            if (processToWatch && (
                processToWatch.killed
                || processToWatch.exitCode !== null
                || processToWatch.signalCode
            )) {
                finish(new Error('后端进程在健康探测完成前已退出'));
                return;
            }
            const transport = new URL(url).protocol === 'https:' ? https : http;
            const request = transport.get(url, (response) => {
                if (hardBudget && budgetFinished) { response.destroy?.(); return; }
                let body = '';
                response.setEncoding('utf8');
                response.on('data', chunk => {
                    body += chunk;
                    if (body.length > 1024 * 1024) request.destroy(new Error('健康响应超过大小限制'));
                });
                response.on('error', retryAttempt);
                response.on('end', () => {
                    if (hardBudget && budgetFinished) return;
                    if (hardBudget && Date.now() >= deadline) { finish(timeoutError()); return; }
                    try {
                        const health = JSON.parse(body);
                        // HTTP listening is not database readiness: startup
                        // migrations may still be importing large documents.
                        if (response.statusCode === 200 && health.status === 'ok' && health.db?.connected === true) {
                            if (deployment.mode === 'client' && (health.runtime?.role !== 'collector' || health.runtime?.owner !== 'windows-service' || health.runtime?.serviceName !== 'HeatTreatmentCollector')) {
                                finish(new Error('连接地址不是独立采集服务，拒绝连接旧大屏内的数据进程')); return;
                            }
                            finish(null, health); return;
                        }
                    } catch { /* Retry incomplete or invalid responses. */ }
                    retryAttempt();
                });
            });
            if (hardBudget) {
                activeRequests.add(request);
                request.once('close', () => activeRequests.delete(request));
            }
            request.setTimeout(1500, () => request.destroy());
            request.on('error', retryAttempt);
        };
        const retry = () => {
            if (hardBudget && budgetFinished) return;
            if (Date.now() >= deadline) {
                finish(timeoutError());
                return;
            }
            if (hardBudget) {
                const timer = setTimeout(() => { retryTimers.delete(timer); check(); }, 300);
                retryTimers.add(timer);
            } else setTimeout(check, 300);
        };
        check();
    });
}

function isLoopbackAddress(address) {
    return address === '::1' || /^(::ffff:)?127\.0\.0\.1$/.test(String(address || ''));
}

function startDesktopControlServer() {
    if (desktopControlServer) return Promise.resolve(desktopControlOrigin);
    desktopControlToken = crypto.randomBytes(32).toString('hex');
    const serviceControl = createServiceControl({ restart: restartNativeClient, openCenter: options => showCollectorCenter({ strict: true, ...options }) });
    desktopControlServer = http.createServer((request, response) => {
        const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
        if (request.method === 'GET' && pathname === '/health') {
            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ success: true }));
            return;
        }

        const suppliedToken = String(request.headers['x-desktop-control-token'] || '');
        if (!isLoopbackAddress(request.socket.remoteAddress) || suppliedToken !== desktopControlToken) {
            response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ success: false, error: '拒绝访问' }));
            return;
        }

        if (serviceControl(request, response, pathname)) return;

        const ensureCollectorInstallManager = () => {
            if (!collectorInstallManager) {
                const { createCollectorInstallManager } = require('./collectorInstallFlow.cjs');
                const restoreDisplayMode = async () => {
                    deployment = { mode: 'display' };
                    if (!writablePaths || !writablePaths.dataDir || !mysqlRuntime) {
                        writablePaths = await initializeWritableData();
                    }
                    const nextPort = displayInternalPort || await findAvailablePort(3101);
                    displayInternalPort = nextPort;
                    const resumed = await startBackend(nextPort, writablePaths);
                    await waitForHealth(`http://127.0.0.1:${nextPort}/api/health`, 45000, resumed);
                    if (displayGateway?.setBackendOrigin) displayGateway.setBackendOrigin(`http://127.0.0.1:${nextPort}`);
                    void startDesktopSettingsSync().catch(() => {});
                };
                collectorInstallManager = createCollectorInstallManager({
                    resolveContext: () => ({
                        isPackaged: app.isPackaged,
                        execPath: process.execPath,
                        projectRoot: app.isPackaged ? '' : path.resolve(__dirname, '..'),
                        userDataDir: app.getPath('userData'),
                        logsDir: writablePaths?.logsDir || path.join(app.getPath('userData'), 'logs')
                    }),
                    pauseDisplayBackend: async () => {
                        collectorInstallInProgress = true;
                        if (desktopSettingsTimer) { clearInterval(desktopSettingsTimer); desktopSettingsTimer = null; }
                        await stopBackend();
                        if (mysqlRuntime) {
                            await mysqlRuntime.stop();
                            mysqlRuntime = null;
                        }
                    },
                    resumeDisplayBackend: async () => {
                        try {
                            if (deployment.mode !== 'client') await restoreDisplayMode();
                        } finally {
                            collectorInstallInProgress = false;
                        }
                    },
                    switchGatewayToCollector: async collectorOrigin => {
                        if (displayGateway?.setBackendOrigin) displayGateway.setBackendOrigin(collectorOrigin);
                        deployment = { mode: 'client', backendOrigin: collectorOrigin };
                        await saveDeployment(deploymentFile(app.getPath('userData')), deployment);
                        configureAutoStart(true);
                        collectorInstallInProgress = false;
                    },
                    switchGatewayToDisplay: async () => {
                        collectorInstallInProgress = true;
                        try {
                            deployment = { mode: 'display' };
                            await saveDeployment(deploymentFile(app.getPath('userData')), deployment);
                            await restoreDisplayMode();
                        } finally {
                            collectorInstallInProgress = false;
                        }
                    },
                    logError: error => logDesktopError('collector-plugin-install', error)
                });
            }
            return collectorInstallManager;
        };

        const ensureScreenCastPluginManager = () => {
            if (!screenCastPluginManager) {
                const { createScreenCastPluginManager } = require('./screenCastPluginFlow.cjs');
                screenCastPluginManager = createScreenCastPluginManager({
                    resolveContext: () => ({
                        isPackaged: app.isPackaged,
                        execPath: process.execPath,
                        projectRoot: app.isPackaged ? '' : path.resolve(__dirname, '..'),
                        resourcesPath: process.resourcesPath || '',
                        userDataDir: app.getPath('userData')
                    }),
                    logError: error => logDesktopError('screen-cast-plugin', error)
                });
            }
            return screenCastPluginManager;
        };

        const ensureExtensionPluginsController = () => {
            if (!extensionPluginsController) {
                const { createExtensionPluginsController } = require('./extensionPluginsControl.cjs');
                extensionPluginsController = createExtensionPluginsController({
                    resolveContext: () => ({
                        isPackaged: app.isPackaged,
                        execPath: process.execPath,
                        projectRoot: app.isPackaged ? '' : path.resolve(__dirname, '..'),
                        resourcesPath: process.resourcesPath || '',
                        userDataDir: app.getPath('userData')
                    }),
                    getDeploymentMode: () => deployment?.mode || 'display',
                    ensureCollectorManager: ensureCollectorInstallManager,
                    ensureScreenCastManager: ensureScreenCastPluginManager,
                    openPluginsFolder: dir => shell.openPath(dir),
                    isQuitting: () => isQuitting,
                    logError: error => logDesktopError('extension-plugins', error)
                });
            }
            return extensionPluginsController;
        };

        if (pathname.startsWith('/extension-plugins/') && ensureExtensionPluginsController().handleRequest(request, response, pathname)) {
            return;
        }

        if (request.method === 'GET' && /^\/collector-plugin\/install\/[a-f0-9]{32}$/.test(pathname)) {
            const replyJson = (status, body) => {
                response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                response.end(JSON.stringify(body));
            };
            const operationId = pathname.split('/').pop();
            const status = collectorInstallManager?.getStatus(operationId);
            if (!status) replyJson(404, { success: false, code: 'COLLECTOR_INSTALL_NOT_FOUND' });
            else replyJson(200, { success: true, ...status });
            return;
        }

        if (request.method === 'POST' && /^\/collector-plugin\/install\/[a-f0-9]{32}\/(pause|resume|cancel)$/.test(pathname)) {
            const replyJson = (status, body) => {
                response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                response.end(JSON.stringify(body));
            };
            const parts = pathname.split('/');
            const controlAction = parts.pop();
            const operationId = parts.pop();
            const mgr = collectorInstallManager;
            const next = mgr && controlAction === 'pause' ? mgr.pause(operationId)
                : mgr && controlAction === 'resume' ? mgr.resume(operationId)
                : mgr && controlAction === 'cancel' ? mgr.cancel(operationId) : null;
            if (!next) replyJson(409, { success: false, code: 'COLLECTOR_INSTALL_NOT_FOUND' });
            else replyJson(200, { success: true, ...next });
            return;
        }

        if (request.method === 'POST' && (pathname === '/collector-plugin/install' || pathname === '/collector-plugin/uninstall')) {
            const replyJson = (status, body) => {
                response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                response.end(JSON.stringify(body));
            };
            if (isQuitting) {
                replyJson(409, { success: false, code: 'BUSY' });
                return;
            }
            try {
                const mgr = ensureCollectorInstallManager();
                const result = pathname === '/collector-plugin/uninstall' ? mgr.startUninstall() : mgr.start();
                replyJson(202, { success: true, accepted: Boolean(result?.accepted), operationId: result?.operationId });
            } catch (error) {
                logDesktopError('collector-plugin-install', error);
                const code = ['COLLECTOR_PACKAGE_NOT_FOUND', 'COLLECTOR_INSTALL_INVALID_SOURCE', 'COLLECTOR_INSTALL_FAILED', 'COLLECTOR_UNINSTALL_FAILED', 'COLLECTOR_NOT_INSTALLED', 'BUSY'].includes(error?.code)
                    ? error.code : 'COLLECTOR_INSTALL_FAILED';
                replyJson(code === 'BUSY' ? 409 : code === 'COLLECTOR_PACKAGE_NOT_FOUND' ? 404 : 400, { success: false, code });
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
            applyStartupAppearance({ ...startupAppearance, theme: pathname.endsWith('/dark') ? 'dark' : 'light' }, true);
            response.writeHead(202, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ success: true }));
            return;
        }

        if (request.method === 'POST' && pathname === '/open-admin') {
            response.writeHead(202, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ success: true }));
            setImmediate(showNativeAdminPanel);
            return;
        }

        if (request.method === 'POST' && pathname === '/show-dashboard') {
            response.writeHead(202, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ success: true }));
            setImmediate(showNativeDashboard);
            return;
        }

        if (request.method === 'POST' && (pathname === '/prepare-cast' || pathname === '/restore-cast')) {
            const command = pathname === '/prepare-cast' ? 'prepare_cast' : 'restore_cast';
            sendNativeHostCommandWithRetry(command).then(success => {
                response.writeHead(success ? 202 : 503, { 'content-type': 'application/json; charset=utf-8' });
                response.end(JSON.stringify({ success, command }));
            }).catch(error => {
                response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
                response.end(JSON.stringify({ success: false, error: error.message }));
            });
            return;
        }

        if (request.method === 'POST' && pathname === '/minimize-to-tray') {
            response.writeHead(202, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ success: true }));
            setImmediate(minimizeApplicationToTray);
            return;
        }

        if (request.method === 'POST' && pathname === '/quit') {
            response.writeHead(202, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ success: true }));
            setImmediate(() => app.quit());
            return;
        }

        response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ success: false, error: '未找到桌面控制命令' }));
    });

    return new Promise((resolve, reject) => {
        const server = desktopControlServer;
        server.once('error', error => {
            if (desktopControlServer === server) {
                desktopControlServer = null;
                desktopControlOrigin = null;
                desktopControlToken = null;
            }
            reject(error);
        });
        server.listen(0, '127.0.0.1', () => {
            desktopControlOrigin = `http://127.0.0.1:${server.address().port}`;
            resolve(desktopControlOrigin);
        });
    });
}

function nativeHostPipePath() {
    return nativeProcess?.pid
        ? `\\\\.\\pipe\\HeatTreatmentAdminHost_${nativeProcess.pid}`
        : '';
}

function sendNativeHostCommand(command, timeout = 1200) {
    const pipePath = nativeHostPipePath();
    if (!pipePath) return Promise.resolve(false);
    return new Promise(resolve => {
        let settled = false;
        const finish = value => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        let socket;
        try {
            socket = net.createConnection(pipePath);
        } catch (error) {
            finish(false);
            return;
        }
        socket.setTimeout(timeout);
        socket.once('connect', () => {
            // 等待命令真正写入管道后再向后端确认，避免只连上管道但宿主尚未
            // 收到换行结尾的命令时就误报成功。
            socket.end(`${command}\n`, 'utf8', () => finish(true));
        });
        socket.once('timeout', () => {
            try { socket.destroy(); } catch (error) { /* ignore */ }
            finish(false);
        });
        socket.once('error', () => finish(false));
        socket.once('close', () => finish(false));
    });
}

async function sendNativeHostCommandWithRetry(command) {
    for (let attempt = 0; attempt < 12; attempt += 1) {
        if (await sendNativeHostCommand(command)) return true;
        await new Promise(resolve => setTimeout(resolve, 120));
    }
    return false;
}

function stopDesktopControlServer() {
    const server = desktopControlServer;
    desktopControlServer = null;
    desktopControlOrigin = null;
    desktopControlToken = null;
    if (!server) return Promise.resolve();
    return new Promise(resolve => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(forceTimer);
            resolve();
        };
        const forceTimer = setTimeout(() => {
            // A WebView may leave a keep-alive request open while the desktop app
            // is quitting.  Do not let that connection block a production shutdown.
            try { server.closeIdleConnections?.(); } catch (error) { /* ignore */ }
            try { server.closeAllConnections?.(); } catch (error) { /* ignore */ }
            finish();
        }, 3000);
        try {
            server.close(finish);
            server.closeIdleConnections?.();
        } catch (error) {
            finish();
        }
    });
}

function readRuntimeSettings(port) {
    return new Promise((resolve, reject) => {
        const request = http.get({
            host: '127.0.0.1',
            port,
            path: '/api/system/runtime',
            headers: { Accept: 'application/json', 'X-Admin-Token': backendAdminToken || '' }
        }, response => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', chunk => { body += chunk; });
            response.on('end', () => {
                if (response.statusCode !== 200) {
                    reject(new Error(`读取运行配置失败: HTTP ${response.statusCode}`));
                    return;
                }
                try {
                    resolve(JSON.parse(body));
                } catch (error) {
                    reject(new Error(`运行配置响应格式错误: ${error.message}`));
                }
            });
        });
        request.setTimeout(2500, () => request.destroy(new Error('读取运行配置超时')));
        request.on('error', reject);
    });
}

function readStartupAppearance(port) {
    return new Promise((resolve, reject) => {
        const request = http.get({
            host: '127.0.0.1', port: port || (displayGateway ? new URL(displayGateway.origin).port : port), path: '/api/settings/loading-experience',
            headers: { Accept: 'application/json', 'X-Admin-Token': backendAdminToken || '' }
        }, response => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', chunk => { if (body.length < 128 * 1024) body += chunk; });
            response.on('end', () => {
                if (response.statusCode !== 200) return reject(new Error(`加载画面配置 HTTP ${response.statusCode}`));
                try {
                    const raw = JSON.parse(body).config || {};
                    resolve(normalizeStartupAppearance(raw));
                } catch (error) { reject(error); }
            });
        });
        request.setTimeout(4000, () => request.destroy(new Error('加载画面配置读取超时')));
        request.on('error', reject);
    });
}

async function refreshStartupAppearanceWhenReady(port) {
    let lastError;
    for (let attempt = 0; attempt < 5 && !isQuitting; attempt += 1) {
        try {
            applyStartupAppearance(await readStartupAppearance(port), true);
            return;
        } catch (error) {
            lastError = error;
            await delay(1500 * (attempt + 1));
        }
    }
    if (lastError && !isQuitting) logDesktopError('startup-appearance', lastError);
}

function probeBackendHealth(port) {
    return new Promise((resolve, reject) => {
        const request = http.get({
            host: '127.0.0.1',
            port,
            path: '/api/health',
            headers: { Accept: 'application/json' }
        }, response => {
            response.resume();
            if (response.statusCode === 200) resolve();
            else reject(new Error(`后端健康探测失败: HTTP ${response.statusCode}`));
        });
        request.setTimeout(2500, () => request.destroy(new Error('后端健康探测超时')));
        request.on('error', reject);
    });
}

function syncDesktopSettings() {
    if (!backendPort) return Promise.resolve();
    if (desktopSettingsSyncPromise) return desktopSettingsSyncPromise;
    const pending = syncDesktopSettingsOnce();
    desktopSettingsSyncPromise = pending;
    const clear = () => { if (desktopSettingsSyncPromise === pending) desktopSettingsSyncPromise = null; };
    pending.then(clear, clear);
    return pending;
}

async function syncDesktopSettingsOnce() {
    if (!backendPort) return;
    try {
        const runtime = await readRuntimeSettings(backendPort);
        backendHealthFailures = 0;
        if (runtime?.auto_start_supported) {
            const enabled = runtime.auto_start_enabled === true;
            if (appliedAutoStartSetting !== enabled && configureAutoStart(enabled)) {
                appliedAutoStartSetting = enabled;
            }
        }
    } catch (error) {
        // 后端刚启动、正在重启或开发版不支持时，不打断桌面程序。
        logDesktopError('runtime-settings-sync', error);
        if (backendRestartInProgress) return;
        try {
            // Runtime settings may be delayed by a MySQL backup or PLC refresh.
            // Only restart the process when the lightweight health endpoint also
            // fails, otherwise a busy but healthy backend would be killed.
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
            try { backendProcess.kill(); } catch (killError) { /* exit handler will retry */ }
        }
    }
}

async function startDesktopSettingsSync() {
    if (desktopSettingsTimer) clearInterval(desktopSettingsTimer);
    desktopSettingsTimer = setInterval(() => {
        syncDesktopSettings().catch(error => logDesktopError('runtime-settings-sync', error));
    }, 4000);
    desktopSettingsTimer.unref?.();
    await syncDesktopSettings();
}

function logDesktopError(context, error) {
    const message = error?.stack || error?.message || String(error || '未知错误');
    desktopErrorLogStream?.write(`[${new Date().toISOString()}] [${context}] ${message}\n`);
}

function startLogMaintenance(logsDir) {
    cleanupLogArchives(logsDir);
    if (logCleanupTimer) clearInterval(logCleanupTimer);
    logCleanupTimer = setInterval(() => cleanupLogArchives(logsDir), 6 * 60 * 60 * 1000);
    logCleanupTimer.unref?.();
}

function closeBackendLogStreams() {
    backendLogStream?.end();
    backendErrorLogStream?.end();
    backendLogStream = null;
    backendErrorLogStream = null;
}

function guardLogStream(stream, label) {
    stream.on('error', error => {
        try {
            dialog.showErrorBox(APP_NAME, `${label}写入失败：${error.message}`);
        } catch (dialogError) { /* application may already be shutting down */ }
    });
    return stream;
}

function clearBackendRestartTimers() {
    if (backendRestartTimer) clearTimeout(backendRestartTimer);
    if (backendRestartResetTimer) clearTimeout(backendRestartResetTimer);
    backendRestartTimer = null;
    backendRestartResetTimer = null;
}

function scheduleBackendRestart(writable, port, reason) {
    if (isQuitting || backendRestartTimer) return;
    if (backendRestartResetTimer) clearTimeout(backendRestartResetTimer);
    backendRestartResetTimer = null;
    if (backendRestartAttempts >= BACKEND_RESTART_DELAYS_MS.length) {
        const message = `本地数据服务连续 ${backendRestartAttempts} 次自动恢复失败`;
        logDesktopError('backend-restart-exhausted', new Error(`${message}：${reason || '未知原因'}`));
        void showRuntimeFailure(`${message}。请查看 logs/backend-error.log。`).catch(error => logDesktopError('runtime-failure-ui', error));
        return;
    }

    const attempt = backendRestartAttempts;
    const delay = BACKEND_RESTART_DELAYS_MS[attempt];
    backendRestartAttempts += 1;
    logDesktopError('backend-restart-scheduled', new Error(`第 ${backendRestartAttempts} 次自动恢复将在 ${delay}ms 后执行：${reason || '进程退出'}`));
    backendRestartTimer = setTimeout(async () => {
        backendRestartTimer = null;
        if (isQuitting) return;
        backendRestartInProgress = true;
        backendHealthFailures = 0;
        let restartedProcess;
        try {
            restartedProcess = await startBackend(port, writable);
            await waitForHealth(`${applicationOrigin}/api/health`, 60000, restartedProcess);
            if (backendProcess !== restartedProcess || restartedProcess.exitCode !== null) {
                throw new Error('后端进程在健康探测完成前已退出');
            }
            backendHealthFailures = 0;
            logDesktopError('backend-restart-success', new Error(`后端已自动恢复（第 ${attempt + 1} 次尝试）`));
            if (backendRestartResetTimer) clearTimeout(backendRestartResetTimer);
            backendRestartResetTimer = setTimeout(() => {
                backendRestartAttempts = 0;
                backendRestartResetTimer = null;
            }, BACKEND_RESTART_RESET_MS);
            backendRestartResetTimer.unref?.();
        } catch (error) {
            logDesktopError('backend-restart-failed', error);
            // Health can time out while the process is still alive and holding
            // the port. Reap that exact attempt before spawning a replacement.
            try {
                await terminateProcess(restartedProcess);
            } catch (stopError) {
                logDesktopError('backend-restart-cleanup-failed', stopError);
                backendRestartInProgress = false;
                void showRuntimeFailure('数据服务未能安全结束，已停止自动重启；请查看日志后手动恢复。').catch(error => logDesktopError('runtime-failure-ui', error));
                return;
            }
            backendRestartInProgress = false;
            scheduleBackendRestart(writable, port, error.message);
            return;
        }
        backendRestartInProgress = false;
    }, delay);
    backendRestartTimer.unref?.();
}

function nativeClientDirectory() {
    const directory = app.isPackaged
        ? resourcePath('native-client')
        : path.resolve(__dirname, '..', 'unity-client', 'Builds', 'Windows');
    return resolveNativeClientPath(directory, { io: fs, platform: process.platform });
}

function nativeAdminHostExecutable() {
    return path.join(nativeClientDirectory(), 'AdminHost', 'HeatTreatmentAdminHost.exe');
}

function launchNativeAdminHost(showAdmin) {
    if (isQuitting) return;
    const executable = nativeAdminHostExecutable();
    const nativeRunning = nativeProcess
        && nativeProcess.exitCode === null
        && nativeProcess.signalCode === null
        && !nativeProcess.killed;
    if (!applicationOrigin || !nativeRunning) {
        if (!applicationReadyForInteraction) {
            if (showAdmin) pendingNativeAdminRequest = true;
            return;
        }
        showAdminWindow();
        return;
    }
    if (!fs.existsSync(executable)) {
        showAdminWindow();
        return;
    }

    const fixedRuntime = path.join(path.dirname(executable), 'WebView2Runtime');
    const args = [
        '--url', `${applicationOrigin}/admin?embedded=unity`,
        '--parent-pid', String(nativeProcess.pid),
        '--user-data', path.join(app.getPath('userData'), 'webview2')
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
    child.once('error', error => {
        logDesktopError(showAdmin ? 'native-admin-panel' : 'native-dashboard-restore', error);
        showAdminWindow();
    });
    child.unref();
}

function showNativeAdminPanel() {
    launchNativeAdminHost(true);
}

function showNativeDashboard() {
    launchNativeAdminHost(false);
}

function closeNativeLogStreams() {
    nativeLogStream?.end();
    nativeErrorLogStream?.end();
    nativeLogStream = null;
    nativeErrorLogStream = null;
}

function monitorNativeStartup(child, onUpdate, timeoutMs = 300000) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let stdoutBuffer = '';
        let stderrBuffer = '';
        let lastProgress = 0;
        let lastStep = '正在启动 Unity 渲染进程';
        let lastWarning = '';
        const finish = (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            child.stdout?.off('data', onStdout);
            child.stderr?.off('data', onStderr);
            child.off('exit', onExit);
            child.off('error', onError);
            if (error) reject(error);
            else resolve();
        };
        const parseLine = line => {
            // Login is owned by the embedded admin WebView. The Unity scene
            // cannot reach 100% until that account signs in, so waiting for a
            // fully built factory here traps the user behind the startup window.
            // The next startup gate waits for the actual admin WebView to load.
            if (line.includes('[FactoryRuntime] Application tab chrome requested')) {
                lastProgress = Math.max(lastProgress, 80);
                lastStep = '登录入口已就绪';
                onUpdate?.({ progress: lastProgress, step: lastStep, warning: lastWarning });
                finish();
                return;
            }
            const progressMatch = line.match(/\[StartupProgress\]\s*(\d{1,3})\|(.+)/);
            if (progressMatch) {
                lastProgress = Math.max(0, Math.min(100, Number(progressMatch[1])));
                lastStep = progressMatch[2].trim() || lastStep;
                onUpdate?.({ progress: lastProgress, step: lastStep, warning: lastWarning });
                if (lastProgress >= 100) finish();
                return;
            }
            const warningMatch = line.match(/\[StartupWarning\]\s*(\d{1,3})\|(.+)/);
            if (warningMatch) {
                lastProgress = Math.max(lastProgress, Math.min(100, Number(warningMatch[1])));
                lastWarning = warningMatch[2].trim();
                onUpdate?.({ progress: lastProgress, step: lastStep, warning: lastWarning });
                return;
            }
            if (line.includes('[FactoryRuntime] Native factory ready')) {
                lastProgress = 100;
                lastStep = '三维场景已就绪';
                onUpdate?.({ progress: 100, step: lastStep, warning: lastWarning });
                finish();
            }
        };
        const consume = (chunk, isError) => {
            const combined = (isError ? stderrBuffer : stdoutBuffer) + chunk.toString('utf8');
            const lines = combined.split(/\r?\n/);
            const remainder = lines.pop() || '';
            if (isError) stderrBuffer = remainder;
            else stdoutBuffer = remainder;
            lines.forEach(parseLine);
        };
        const onStdout = chunk => consume(chunk, false);
        const onStderr = chunk => consume(chunk, true);
        const onExit = code => finish(new Error(
            `Unity 在“${lastStep}”时退出（代码 ${code ?? '未知'}）${lastWarning ? `：${lastWarning}` : ''}`
        ));
        const onError = error => finish(new Error(`Unity 启动失败：${error.message}`));
        const timer = setTimeout(() => finish(new Error(
            `Unity 在“${lastStep}”步骤加载超时${lastWarning ? `：${lastWarning}` : '，请查看 native-client.log'}`
        )), timeoutMs);
        child.stdout?.on('data', onStdout);
        child.stderr?.on('data', onStderr);
        child.once('exit', onExit);
        child.once('error', onError);
        onUpdate?.({ progress: lastProgress, step: lastStep, warning: '' });
    });
}

async function startNativeClient(origin, writable, startupProgressCallback = null) {
    if (isQuitting) throw new Error('程序正在退出，已取消三维大屏启动');
    if (nativeProcess) return { process: nativeProcess, ready: Promise.resolve() };
    const clientDir = nativeClientDirectory();
    const executable = path.join(clientDir, 'HeatTreatmentDigitalTwin.exe');
    if (!fs.existsSync(executable)) {
        throw new Error(`原生大屏程序不存在：${executable}`);
    }
    validateNativeClientFiles(clientDir, { io: fs });

    const logStreams = await Promise.all([
        createRotatingLogWriter(writable.logsDir, 'native-client.log'),
        createRotatingLogWriter(writable.logsDir, 'native-client-error.log')
    ]);
    if (isQuitting) {
        logStreams.forEach(stream => stream.end());
        throw new Error('程序正在退出，已取消三维大屏启动');
    }
    nativeLogStream = guardLogStream(logStreams[0], '原生客户端日志');
    nativeErrorLogStream = guardLogStream(logStreams[1], '原生客户端错误日志');

    const webSocketOrigin = origin.replace(/^http/i, 'ws');
    const noProxy = [process.env.NO_PROXY, 'localhost', '127.0.0.1']
        .filter(Boolean)
        .join(',');
    const nativeArgs = process.env.NATIVE_CLIENT_SMOKE_MODE === 'true'
        ? [
            '-batchmode',
            '-force-d3d11',
            '-screen-fullscreen', '0',
            '-screen-width', '960',
            '-screen-height', '540',
            '-logFile', '-'
        ]
        : [
            '-screen-fullscreen', '0',
            '-screen-width', '1600',
            '-screen-height', '900',
            '-logFile', '-'
        ];
    const child = trackManagedProcess(spawn(executable, nativeArgs, {
        cwd: clientDir,
        windowsHide: false,
        env: {
            ...process.env,
            NO_PROXY: noProxy,
            no_proxy: noProxy,
            HTTP_PROXY: '',
            HTTPS_PROXY: '',
            ALL_PROXY: '',
            DIGITAL_TWIN_BACKEND_HTTP_URL: origin,
            DIGITAL_TWIN_BACKEND_WEBSOCKET_URL: `${webSocketOrigin}/ws`,
            DIGITAL_TWIN_ADMIN_URL: `${origin}/admin`,
            DIGITAL_TWIN_ADMIN_HOST_PATH: nativeAdminHostExecutable(),
            DIGITAL_TWIN_ADMIN_FIXED_RUNTIME: path.join(path.dirname(nativeAdminHostExecutable()), 'WebView2Runtime'),
            DIGITAL_TWIN_DESKTOP_CONTROL_URL: desktopControlOrigin || '',
            DIGITAL_TWIN_DESKTOP_CONTROL_TOKEN: desktopControlToken || '',
            DIGITAL_TWIN_MAXIMIZE_WINDOW: 'true',
            DIGITAL_TWIN_WINDOW_THEME: startupAppearance?.theme || 'light'
        },
        stdio: ['ignore', 'pipe', 'pipe']
    }));
    nativeHostReady = false;
    nativeProcess = child;
    child.stdout?.pipe(nativeLogStream, { end: false });
    child.stderr?.pipe(nativeErrorLogStream, { end: false });
    child.once('exit', (code, signal) => {
        const wasCurrent = nativeProcess === child;
        if (wasCurrent) nativeProcess = null;
        if (wasCurrent) nativeHostReady = false;
        if (wasCurrent) closeNativeLogStreams();
        updateTrayMenu();
        if (!isQuitting && wasCurrent && applicationReadyForInteraction) {
            const error = code !== 0
                ? new Error(`Unity 原生大屏异常退出（代码 ${code ?? signal ?? '未知'}）`)
                : null;
            if (error) logDesktopError('native-client-exit', error);
            // Unity owns the dashboard. Losing it must close the client, not
            // silently promote the hidden settings window into a standalone app.
            // Start shutdown before the modal error box: before-quit hides any
            // existing admin window and blocks late tray/pipe fallback requests.
            // Controlled restarts clear nativeProcess first and never enter here;
            // startup failures still use the actionable startup error window.
            app.quit();
            if (error) {
                dialog.showErrorBox(
                    APP_NAME,
                    `${error.message}。\n错误日志：${path.join(writable.logsDir, 'native-client-error.log')}`
                );
            }
        }
    });
    try {
        await new Promise((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
        });
    } catch (error) {
        if (nativeProcess === child) nativeProcess = null;
        closeNativeLogStreams();
        throw error;
    }
    updateTrayMenu();
    const timeoutMs = Math.max(30000, Number(process.env.DESKTOP_NATIVE_STARTUP_TIMEOUT_MS || 300000));
    return {
        process: child,
        ready: startupProgressCallback
            ? monitorNativeStartup(child, startupProgressCallback, timeoutMs)
            : Promise.resolve()
    };
}

function stopNativeClient() {
    if (nativeStopPromise) return nativeStopPromise;
    const processToStop = nativeProcess;
    nativeProcess = null;
    updateTrayMenu();
    nativeStopPromise = terminateProcess(processToStop).finally(() => {
        closeNativeLogStreams();
        nativeStopPromise = null;
    });
    return nativeStopPromise;
}

async function restartNativeClient() {
    if (isQuitting || !applicationOrigin || !writablePaths) throw new Error('当前桌面尚未就绪，不能重启大屏');
    try {
        await stopNativeClient();
        await startNativeClient(applicationOrigin, writablePaths);
        await waitForNativeHostReady(45000);
        if (isQuitting || !nativeProcess || hasProcessExited(nativeProcess)) throw new Error('新大屏进程未保持运行');
    } catch (error) {
        logDesktopError('native-client-restart', error);
        dialog.showErrorBox(APP_NAME, `原生大屏启动失败：${error.message}`);
        showAdminWindow();
        throw error;
    }
}

async function startBackend(port, writable) {
    if (isQuitting) throw new Error('程序正在退出，已取消数据服务启动');
    if (backendProcess && !hasProcessExited(backendProcess)) {
        throw new Error('旧数据服务仍在运行，不能启动重复进程');
    }
    const backendEnvironment = { ...process.env };
    if (app.isPackaged) {
        for (const key of Object.keys(backendEnvironment)) {
            if (/^(APP_DATA_DIR|UPLOADS_DIR|DB_BACKUP_DIR|DB_RECOVERY_DIR|SITE_BACKUP_DIR|SITE_IMPORT_DIR|SITE_BACKUP_MIRROR_DIR|DATA_SOURCE_BACKUP_DIR|LICENSE_FILE)$/i.test(key)) delete backendEnvironment[key];
        }
    }
    if (writable.managedMysql) {
        for (const key of Object.keys(backendEnvironment)) {
            if (/^(MYSQL_(HOST|PORT|USER|PASSWORD|DATABASE)|DB_(TYPE|HOST|PORT|USER|PASSWORD|NAME)|SQLITE_FILE)$/i.test(key)) {
                delete backendEnvironment[key];
            }
        }
    }
    const backendDir = app.isPackaged
        ? resourcePath('backend')
        : path.resolve(__dirname, '..', 'backend');
    const nodeBinary = resourcePath('runtime', 'node.exe');
    const frontendDir = app.isPackaged
        ? resourcePath('frontend')
        : path.resolve(__dirname, '..', 'frontend', 'dist');
    backendPort = port;
    backendShutdownToken = crypto.randomBytes(32).toString('hex');
    backendAdminToken = crypto.randomBytes(32).toString('hex');
    const logStreams = await Promise.all([
        createRotatingLogWriter(writable.logsDir, 'backend.log'),
        createRotatingLogWriter(writable.logsDir, 'backend-error.log')
    ]);
    if (isQuitting) {
        logStreams.forEach(stream => stream.end());
        throw new Error('程序正在退出，已取消数据服务启动');
    }
    backendLogStream = guardLogStream(logStreams[0], '运行日志');
    backendErrorLogStream = guardLogStream(logStreams[1], '后端错误日志');

    const child = trackManagedProcess(spawn(nodeBinary, [path.join(backendDir, 'server.js')], {
        cwd: backendDir,
        windowsHide: true,
        env: {
            ...backendEnvironment,
            NODE_ENV: 'production',
            HOST: '127.0.0.1',
            PORT: String(port),
            APP_DATA_DIR: writable.dataDir,
            UPLOADS_DIR: writable.uploadsDir,
            ...(app.isPackaged ? {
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
            DESKTOP_PACKAGED: app.isPackaged ? 'true' : 'false',
            // Missing trust material must never silently turn off activation.
            LICENSE_ENFORCE: app.isPackaged ? 'true' : (process.env.LICENSE_ENFORCE ?? 'false'),
            LICENSE_REQUIRE_MACHINE_BOUND: app.isPackaged ? 'true' : (process.env.LICENSE_REQUIRE_MACHINE_BOUND ?? 'false'),
            LICENSE_PUBLIC_KEY_FILE: app.isPackaged
                ? resourcePath('licensing', 'license-public-key.pem')
                : (process.env.LICENSE_PUBLIC_KEY_FILE ?? path.join(writable.dataDir, 'license-public-key.pem')),
            LICENSE_MACHINE_ID: app.isPackaged ? '' : (process.env.LICENSE_MACHINE_ID ?? ''),
            LICENSE_MACHINE_STATE_FILE: app.isPackaged
                ? require('./deployment.cjs').desktopMachineIdentityFile(app.getPath('userData'))
                : (process.env.LICENSE_MACHINE_STATE_FILE ?? ''),
            DESKTOP_AUTO_START_SUPPORTED: app.isPackaged && process.platform === 'win32' && process.env.DISABLE_AUTO_START !== 'true' ? 'true' : 'false',
            SQLITE_RECOVERY_TEMPLATE: process.env.SQLITE_RECOVERY_TEMPLATE ?? resourcePath('templates', 'factory-template.db'),
            SQLITE_UPGRADE_TEMPLATE: process.env.SQLITE_UPGRADE_TEMPLATE ?? resourcePath('templates', 'factory-template.db'),
            DESKTOP_SHUTDOWN_TOKEN: backendShutdownToken,
            ADMIN_API_TOKEN: backendAdminToken,
            DESKTOP_CONTROL_URL: desktopControlOrigin || '',
            DESKTOP_CONTROL_TOKEN: desktopControlToken || '',
            SCREEN_CAST_PLUGIN_MODE: '1',
            SCREEN_CAST_PLUGIN_DIR: path.join(app.getPath('userData'), 'plugins', 'screen-cast'),
            CAST_WINDOW_TITLE: process.env.CAST_WINDOW_TITLE || 'Heat Treatment Digital Twin',
            NODE_PATH: writable.dependenciesDir || resourcePath('backend-dependencies'),
            ...(writable.managedMysql ? {
                MYSQLDUMP_PATH: resourcePath('mysql', 'bin', 'mysqldump.exe'),
                MYSQL_CLIENT_PATH: resourcePath('mysql', 'bin', 'mysql.exe')
            } : {})
        },
        stdio: ['ignore', 'pipe', 'pipe']
    }));

    backendProcess = child;
    child.stdout.pipe(backendLogStream, { end: false });
    child.stderr.pipe(backendErrorLogStream, { end: false });
    child.once('exit', (code, signal) => {
        const wasCurrent = backendProcess === child;
        if (wasCurrent) backendProcess = null;
        if (wasCurrent) closeBackendLogStreams();
        // 后端在投屏期间崩溃时，Node 守护进程来不及执行 stop()；由桌面
        // 宿主兜底把 AdminHost 从“纯展示态”恢复，避免壳长期保持隐藏。
        if (wasCurrent) sendNativeHostCommandWithRetry('restore_cast').catch(() => {});
        if (!isQuitting && !collectorInstallInProgress && wasCurrent) {
            const error = new Error(`本地数据服务异常退出（代码 ${code ?? 'null'}，信号 ${signal || 'none'}）`);
            logDesktopError('backend-exit', error);
            // During an active recovery attempt the awaiting health probe owns the
            // retry chain.  Let it fail fast and schedule the next backoff once.
            if (!backendRestartInProgress) scheduleBackendRestart(writable, port, error.message);
        }
    });
    try {
        await new Promise((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
        });
    } catch (error) {
        if (backendProcess === child) backendProcess = null;
        try { child.kill(); } catch (killError) { /* ignore */ }
        closeBackendLogStreams();
        throw error;
    }
    return child;
}

function requestBackendShutdown(port, token) {
    return new Promise((resolve, reject) => {
        const request = http.request({
            host: '127.0.0.1',
            port,
            path: '/api/internal/shutdown',
            method: 'POST',
            headers: {
                'x-shutdown-token': token,
                'content-length': '0'
            }
        }, response => {
            response.resume();
            if (response.statusCode === 202) {
                resolve();
                return;
            }
            reject(new Error(`安全退出请求失败: HTTP ${response.statusCode}`));
        });
        request.setTimeout(2000, () => request.destroy(new Error('安全退出请求超时')));
        request.on('error', reject);
        request.end();
    });
}

function stopBackend() {
    if (backendStopPromise) return backendStopPromise;
    clearBackendRestartTimers();
    backendRestartAttempts = 0;
    backendHealthFailures = 0;
    backendRestartInProgress = false;
    const processToStop = backendProcess;
    const port = backendPort;
    const token = backendShutdownToken;
    backendProcess = null;
    backendPort = null;
    backendShutdownToken = null;
    backendAdminToken = null;
    backendStopPromise = terminateProcess(processToStop, {
        gracefulShutdown: () => requestBackendShutdown(port, token)
    }).finally(() => {
        closeBackendLogStreams();
        backendStopPromise = null;
    });
    return backendStopPromise;
}

function showAdminWindow() {
    if (isQuitting) return;
    if (!mainWindow || mainWindow.isDestroyed()) {
        if (applicationOrigin) createMainWindow(applicationOrigin, true);
        return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.maximize();
    // Unity normally occupies the full screen. Lift the bundled settings window above it
    // long enough to transfer focus, then restore normal z-order behavior.
    mainWindow.setAlwaysOnTop(true, 'screen-saver');
    mainWindow.show();
    mainWindow.focus();
    mainWindow.moveTop();
    setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setAlwaysOnTop(false);
    }, 800).unref?.();
}

function minimizeApplicationToTray() {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
    if (!tray || hasShownTrayHint) return;
    hasShownTrayHint = true;
    try {
        tray.displayBalloon({
            title: APP_NAME,
            content: '程序仍在后台运行。双击右下角托盘图标可打开软件。',
            iconType: 'info'
        });
    } catch (error) {
        logDesktopError('tray-hint', error);
    }
}

function updateTrayMenu() {
    if (!tray) return;
    tray.setContextMenu(Menu.buildFromTemplate([
        {
            label: '打开软件',
            click: showNativeDashboard
        },
        { label: '采集运行中心…', click: () => showCollectorCenter().catch(error => dialog.showErrorBox(APP_NAME, error.message)) },
        { label: '部署与连接…', click: () => showDeploymentWindow().catch(error => dialog.showErrorBox(APP_NAME, error.message)) },
        {
            label: '退出',
            click: () => app.quit()
        }
    ]));
}

function createTray() {
    if (tray) return;
    tray = new Tray(path.join(__dirname, 'assets', 'icon.ico'));
    tray.setToolTip(APP_NAME);
    tray.on('double-click', showNativeDashboard);
    updateTrayMenu();
}

async function showCollectorCenter({ strict = false, view } = {}) {
    const args = collectorCenterArguments(view);
    const workspaceUi = !app.isPackaged && process.argv.includes('--workspace-ui');
    let executable;
    try { executable = workspaceUi
        ? require('./scripts/ensure-workspace-collector-center.cjs').ensureWorkspaceCollectorCenter().executable
        : require('./collectorLocation.cjs').collectorCenterExecutable({ projectRoot: app.isPackaged ? null : path.resolve(__dirname, '..') }); }
    catch (error) {
        if (strict) throw error;
        await dialog.showMessageBox({ type: 'info', title: '采集运行中心', message: error.message, buttons: ['确定'] }); return;
    }
    return await new Promise((resolve, reject) => {
        // Independent native process; do not supervise it as a display child.
        const child = spawn(executable, args, { windowsHide: !!view, stdio: view ? ['ignore', 'pipe', 'ignore'] : 'ignore', detached: true,
            env: { ...process.env, DIGITAL_TWIN_WORKSPACE_CENTER: workspaceUi ? '1' : '' } });
        if (!view) { child.once('error', reject); child.once('spawn', () => { child.unref(); resolve({ opened: true }); }); return; }
        let output = '', settled = false;
        const finish = error => { if (settled) return; settled = true; clearTimeout(timer); child.unref(); error ? reject(error) : resolve({ opened: true, view }); };
        const timer = setTimeout(() => { try { child.kill(); } catch { } finish(new Error('运行中心选页超时，请同步界面版本后重试')); }, 12000);
        child.stdout.on('data', chunk => { if (output.length < 4096) output += chunk.toString().slice(0, 4096 - output.length); });
        child.once('error', finish);
        child.once('close', code => finish(code === 0 && output.trim() === `COLLECTOR_CENTER_VIEW:${view}` ? null : new Error('运行中心未确认所选视角，请同步界面版本后重试')));
    });
}

async function showDeploymentWindow() {
    if (deploymentWindow && !deploymentWindow.isDestroyed()) { deploymentWindow.show(); deploymentWindow.focus(); return; }
    if (!deploymentHandlersRegistered) {
        const assertSender = event => {
            if (!deploymentWindow || event.sender !== deploymentWindow.webContents
                || event.senderFrame !== deploymentWindow.webContents.mainFrame) throw new Error('拒绝访问部署配置');
        };
        ipcMain.handle('deployment:load', event => {
            assertSender(event);
            try {
                const config = resolveDeployment(app.getPath('userData'), { packaged: app.isPackaged });
                return { config };
            }
            catch (error) { return { config: { mode: 'client', backendOrigin: 'http://127.0.0.1:3001' }, error: error.message }; }
        });
        ipcMain.handle('deployment:save', async (event, raw) => {
            assertSender(event);
            try {
                await saveDeployment(deploymentFile(app.getPath('userData')), raw);
                app.relaunch({ args: process.argv.slice(1).filter(value => value !== '--configure-deployment') });
                setImmediate(() => app.quit());
                return { success: true };
            } catch (error) { return { success: false, error: error.message }; }
        });
        ipcMain.handle('deployment:probe', async (event, raw) => {
            assertSender(event);
            try { return await require('./connectionHealth.cjs').probeCollectorConnection(raw); }
            catch { return { state: 'invalid', checkedAt:Date.now(), transport: '地址格式无效', collection: '未检测', display: null, message: '请填写完整的 http:// 或 https:// 服务地址和端口，不含账号、路径或查询参数。' }; }
        });
        deploymentHandlersRegistered = true;
    }
    deploymentWindow = new BrowserWindow({
        title: '部署与连接', width: 760, height: 850, resizable: true, minWidth: 700, minHeight: 760,
        autoHideMenuBar: true, backgroundColor: '#f4f4f6',
        icon: path.join(__dirname, 'assets', 'icon.png'),
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true,
            preload: path.join(__dirname, 'deployment-preload.cjs') }
    });
    deploymentWindow.webContents.on('will-navigate', event => event.preventDefault());
    deploymentWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    deploymentWindow.on('closed', () => {
        deploymentWindow = null;
        if (!applicationReadyForInteraction && !startupWindow && !isQuitting) app.quit();
    });
    await deploymentWindow.loadFile(path.join(__dirname, 'assets', 'deployment.html'));
}

function createMainWindow(origin, showInitially = false) {
    if (mainWindow && !mainWindow.isDestroyed()) {
        if (showInitially) showAdminWindow();
        return;
    }
    const adminUrl = `${origin}/admin`;
    mainWindow = new BrowserWindow({
        title: APP_NAME,
        width: 1600,
        height: 960,
        minWidth: 1180,
        minHeight: 720,
        show: false,
        autoHideMenuBar: true,
        backgroundColor: '#111820',
        icon: path.join(__dirname, 'assets', 'icon.png'),
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
        }
    });

    mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
        if (/^https?:\/\//i.test(targetUrl)) shell.openExternal(targetUrl);
        return { action: 'deny' };
    });
    mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
        try {
            if (new URL(targetUrl).origin !== new URL(origin).origin) event.preventDefault();
        } catch (error) { event.preventDefault(); }
    });
    const downloadWindow = mainWindow;
    const downloadSession = downloadWindow.webContents.session;
    const onDownload = async (event, item, webContents) => {
        if (downloadWindow.isDestroyed() || webContents !== downloadWindow.webContents) return;
        item.pause();
        try {
            const result = await dialog.showSaveDialog(downloadWindow, {
                title: '保存备份文件',
                defaultPath: item.getFilename(),
                filters: [
                    { name: '备份文件', extensions: ['zip', 'db'] },
                    { name: '所有文件', extensions: ['*'] }
                ]
            });
            if (downloadWindow.isDestroyed() || result.canceled || !result.filePath) {
                item.cancel();
                return;
            }
            item.setSavePath(result.filePath);
            item.resume();
        } catch (error) {
            item.cancel();
            dialog.showErrorBox(APP_NAME, `备份文件保存失败：${error.message}`);
        }
    };
    downloadSession.on('will-download', onDownload);
    mainWindow.once('ready-to-show', () => {
        if (showInitially) showAdminWindow();
    });
    mainWindow.on('close', async event => {
        if (isQuitting) return;
        event.preventDefault();
        if (mainWindowClosePromptActive) return;
        mainWindowClosePromptActive = true;
        try {
            const result = await dialog.showMessageBox(mainWindow, {
                type: 'question',
                title: APP_NAME,
                message: '请选择关闭方式',
                buttons: ['最小化到系统托盘', '完全退出程序'],
                defaultId: 0,
                cancelId: 0,
                noLink: true
            });
            if (result.response === 1) app.quit();
            else minimizeApplicationToTray();
        } finally {
            mainWindowClosePromptActive = false;
        }
    });
    mainWindow.on('closed', () => {
        downloadSession.off('will-download', onDownload);
        if (mainWindow === downloadWindow) mainWindow = null;
    });
    mainWindow.loadURL(adminUrl);
}

async function launchApplication() {
    // Offline-first local UI: never initialize MySQL, PLC drivers or Unity here.
    if (process.argv.includes('--collector-center')) { await showCollectorCenter(); app.quit(); return; }
    if (process.argv.includes('--configure-deployment')) { await showDeploymentWindow(); return; }
    try { deployment = resolveDeployment(app.getPath('userData'), { packaged: app.isPackaged }); }
    catch (error) {
        if (!app.isPackaged) throw error;
        await showDeploymentWindow(); return;
    }
    // 采集服务是可选扩展插件：若本机记录仍指向本机回环采集服务，但 Windows 明确确认
    // 该服务未安装（1060），则直接切回独立展示模式启动，绝不阻塞等待 5 分钟。
    const preStartupCollectorPolicy = resolveCollectorStartupPolicy(deployment);
    if (preStartupCollectorPolicy.installedLocalCollector) {
        let presence = null;
        try { presence = require('./collectorPluginPresence.cjs'); } catch { /* isolated VM sandbox without host sc.exe */ }
        if (presence) {
            const serviceState = presence.queryWindowsCollectorServiceState();
            const reconciled = presence.reconcileUninstalledCollectorDeployment(deployment, {
                startupPolicy: preStartupCollectorPolicy,
                serviceState
            });
            if (reconciled.switchedToDisplay) {
                deployment = reconciled.deployment;
                if (!process.argv.some(arg => arg.startsWith('--deployment-config='))) {
                    await saveDeployment(deploymentFile(app.getPath('userData')), deployment).catch(() => {});
                }
            }
        }
    }
    // Temporary runtime request, not a permanent modification of power plans.
    if (!backendOnlySmokeMode && powerSaveBlocker)
        displayPowerRequest = powerSaveBlocker.start('prevent-display-sleep');
    // Show immediate, static startup status while the backend is unavailable.
    // Unity owns the sole animated loading screen after its window appears.
    if (!backendOnlySmokeMode) await createStartupWindow();
    if (app.isPackaged) {
        updateStartupProgress('environment', 5, '正在检查运行环境', '检查 Windows、WebView2 与 Microsoft 运行库');
        await require('./prerequisites.cjs').ensurePrerequisites({
            script: resourcePath('prerequisites', 'RuntimePrerequisites.ps1'),
            runtimeRoot: resourcePath('prerequisites'), dialog, shell,
            reportFile: path.join(app.getPath('userData'), 'logs', 'prerequisites-last.json'),
            onProgress: (title, detail) => updateStartupProgress('environment', 5, title, detail)
        });
    }
    updateStartupProgress('resources', 6, '正在准备程序资源', '检查运行目录、数据目录和模型资源');
    if (process.env.DESKTOP_SMOKE_FORCE_STARTUP_ERROR) {
        throw new Error(String(process.env.DESKTOP_SMOKE_FORCE_STARTUP_ERROR));
    }
    const writable = await initializeWritableData();
    writablePaths = writable;
    updateStartupProgress('logs', 18, '正在初始化日志系统', '准备启动与运行诊断信息');
    desktopErrorLogStream = guardLogStream(
        await createRotatingLogWriter(writable.logsDir, 'desktop-error.log'),
        '桌面错误日志'
    );
    startLogMaintenance(writable.logsDir);
    updateStartupProgress('network', 25, deployment.mode === 'client' ? '正在连接采集服务' : '正在准备服务端口',
        deployment.mode === 'client' ? deployment.backendOrigin : '检测端口占用和通信环境');
    const useDisplayGateway = deployment.mode === 'client' || deployment.mode === 'display';
    const port = deployment.mode === 'client' ? null : await findAvailablePort(deployment.mode === 'display' ? 3101 : 3001);
    displayInternalPort = port;
    if (useDisplayGateway) {
        const gatewayBackendOrigin = deployment.mode === 'client' ? deployment.backendOrigin : `http://127.0.0.1:${port}`;
        displayGateway = await require('./displayGateway.cjs').startDisplayGateway({ backendOrigin: gatewayBackendOrigin,
            portFile: path.join(app.getPath('userData'),'ui-gateway.json'),
            workspaceAssetRoot: !app.isPackaged && process.argv.includes('--workspace-ui')
                ? path.resolve(__dirname, '..', 'backend', 'assets') : undefined,
            frontendDir: app.isPackaged ? resourcePath('frontend') : path.resolve(__dirname, '..', 'frontend', 'dist') });
        if (displayGateway.originMigration) {
            updateStartupProgress('ui-origin-recovery', 28, '正在自动更换界面端口', '保留并校验本地草稿和界面设置');
            await require('./uiOriginRecovery.cjs').recoverUiOrigin({ BrowserWindow, browserSession: session.defaultSession,
                profileRoot: app.getPath('userData'), migration: displayGateway.originMigration,
                nativeHostExecutable: nativeAdminHostExecutable() });
            await displayGateway.completeOriginMigration();
        }
    }
    const origin = useDisplayGateway ? displayGateway.origin : `http://127.0.0.1:${port}`;
    applicationOrigin = origin;
    // The backend needs this loopback channel in its environment so a DLNA
    // cast can switch the embedded host back to the Unity dashboard before
    // the desktop region is captured.
    updateStartupProgress('control', 32, '正在启动桌面控制服务', '准备 Unity、后台管理与系统托盘之间的通信');
    await startDesktopControlServer();
    updateStartupProgress('backend', 41, '正在启动数据服务', '连接配置数据库并载入现场配置');
    const initialBackendProcess = deployment.mode === 'client' ? null : await startBackend(port, writable);
    const startupHealthPolicy = resolveCollectorStartupPolicy(deployment);
    updateStartupProgress('backend-health', 50,
        startupHealthPolicy.installedLocalCollector ? '正在等待本机采集服务就绪' : '正在检查数据服务',
        startupHealthPolicy.installedLocalCollector
            ? `等待 ${deployment.backendOrigin} 完成就绪（最多 5 分钟）；仅等待，不自动重启服务`
            : `等待 ${origin} 响应`);
    const startupHealth = await waitForHealth(`${origin}/api/health`, startupHealthPolicy.timeoutMs, initialBackendProcess, startupHealthPolicy.hardBudget);
    require('./displayStartup.cjs').assertDisplayStartupSupported(startupHealth);
    // Licensing precedes Unity, account creation and the original login flow.
    // The local collector owns the fingerprint and license even when the UI is
    // running as a normal user without write access to service data directories.
    await waitForStartupActivation(origin);
    updateStartupProgress('settings', 59, '正在读取系统设置', '同步开机自启、日志、备份和运行参数');
    let initialSettingsSync = Promise.resolve();
    // Read the authoritative cosmetic choice before taking the environment
    // snapshot inherited by Unity and AdminHost. A detached refresh raced their
    // first frame and could seed both loaders with yesterday's theme.
    try { await applyStartupAppearance(await readStartupAppearance(port), true); }
    catch (error) {
        logDesktopError('startup-appearance-initial', error);
        void refreshStartupAppearanceWhenReady(port);
    }
    if (deployment.mode !== 'client') {
        // Once licensing has passed, runtime settings and native rendering are
        // independent. Keep the first settings read required, but overlap it
        // with Unity instead of blocking creation of the login surface.
        initialSettingsSync = startDesktopSettingsSync();
        initialSettingsSync.catch(() => {}); // observed below, even if Unity fails first
    } else {
        // Autostart and supervision belong to this PC, not the remote collector.
        configureAutoStart(true);
    }
    if (backendOnlySmokeMode) {
        await initialSettingsSync;
        applicationReadyForInteraction = true;
        completeStartupProgress();
        closeStartupWindow();
        scheduleSmokeTimers();
        return;
    }
    updateStartupProgress('tray', 65, '正在创建系统托盘', '初始化后台常驻与安全退出功能');
    createTray();
    updateStartupProgress('unity-process', 69, '正在启动三维大屏', '创建 Unity 渲染进程');
    const nativeStartup = await startNativeClient(origin, writable, state => {
        const overallProgress = 70 + Math.round(Math.min(100, Math.max(0, state.progress)) * 0.22);
        updateStartupProgress(
            'unity-scene',
            overallProgress,
            state.step || '正在加载三维场景',
            state.warning ? `最近一次加载异常：${state.warning}` : '正在加载现场层级、设备模型与实时数据'
        );
    });
    await nativeStartup.ready;
    // Hand off as soon as Unity shows its chrome/login surface; do not keep a
    // second startup window over Unity while the embedded WebView becomes ready.
    closeStartupWindow();
    updateStartupProgress('admin-host', 94, '正在加载顶部栏和数据组件', '等待后台管理 WebView2 完成首屏渲染');
    const hostReady = waitForNativeHostReady(45000).catch(hostError => {
        logDesktopError('admin-host-ready', hostError);
        // If WebView2 cannot show the embedded login, expose the same local
        // admin page in Electron instead of leaving a blank Unity surface.
        showAdminWindow();
    });
    await Promise.all([initialSettingsSync, hostReady]);
    if (isQuitting) throw new Error('程序正在退出，已取消启动完成确认');
    if (nativeStartup.process && (nativeProcess !== nativeStartup.process || hasProcessExited(nativeStartup.process))) {
        throw new Error('三维大屏在启动完成前退出，请查看 native-client-error.log');
    }
    applicationReadyForInteraction = true;
    startNativeHostMonitor();
    if (nativeProcess && (process.argv.includes('--admin') || pendingNativeAdminRequest)) {
        pendingNativeAdminRequest = false;
        setTimeout(showNativeAdminPanel, 600).unref?.();
    }
    updateStartupProgress('ready', 99, '正在完成启动', '确认登录入口与顶部组件状态');
    completeStartupProgress();
    closeStartupWindow();
    scheduleSmokeTimers();
}

async function waitForStartupActivation(origin) {
    return runStartupActivation({ origin, ipcMain, clipboard,
        getWindow: () => startupWindow, createWindow: createStartupWindow,
        onWaiting: () => updateStartupProgress('activation', 54, '等待激活', '复制本机指纹给厂商，粘贴返回的激活码') });
}

function scheduleSmokeTimers() {
    const smokeCrashBackendAfterMs = Number(process.env.DESKTOP_SMOKE_CRASH_BACKEND_AFTER_MS || 0);
    if (Number.isFinite(smokeCrashBackendAfterMs) && smokeCrashBackendAfterMs > 0) {
        setTimeout(() => {
            if (backendProcess && !isQuitting) backendProcess.kill();
        }, smokeCrashBackendAfterMs);
    }
    const smokeExitAfterMs = Number(process.env.DESKTOP_SMOKE_EXIT_AFTER_MS || 0);
    if (Number.isFinite(smokeExitAfterMs) && smokeExitAfterMs > 0)
    {
        setTimeout(() => app.quit(), smokeExitAfterMs);
    }
}

if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    app.on('second-instance', (event, argv) => {
        if (argv?.includes('--collector-center')) { void showCollectorCenter(); return; }
        if (argv?.includes('--configure-deployment')) { void showDeploymentWindow(); return; }
        if (startupWindow && !startupWindow.isDestroyed() && !applicationReadyForInteraction) {
            startupWindow.show();
            startupWindow.focus();
            return;
        }
        showNativeAdminPanel();
    });

    app.whenReady().then(() => {
        return launchApplication();
    }).catch(async (error) => {
        logDesktopError('application-start', error);
        try {
            await showStartupFailure(error);
        } catch (displayError) {
            dialog.showErrorBox(APP_NAME, `${error.message}\n启动错误界面也无法显示：${displayError.message}`);
            app.quit();
        }
    });

    // Windows 上关闭后台窗口只隐藏到托盘，Unity 大屏和后端继续运行。
    app.on('window-all-closed', () => {});
    app.on('before-quit', (event) => {
        if (displayPowerRequest !== null) {
            powerSaveBlocker?.stop(displayPowerRequest);
            displayPowerRequest = null;
        }
        if (quitReady) return;
        event.preventDefault();
        if (isQuitting) return;
        isQuitting = true;
        // A quit request may still need to wait for Unity/WebView2 and the
        // backend to release resources. Hide the user-facing window first so
        // slow cleanup is never perceived as a stuck exit button.
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
        if (startupWindow && !startupWindow.isDestroyed()) startupWindow.hide();
        if (!applicationShutdownForceTimer) {
            applicationShutdownForceTimer = setTimeout(() => {
                logDesktopError('forced-shutdown', new Error('安全退出超过 40 秒，强制结束残留进程'));
                for (const child of managedProcesses) {
                    if (child === mysqlRuntime?.child) continue;
                    try { child.kill(); } catch (error) { /* ignore */ }
                }
                try { desktopControlServer?.closeIdleConnections?.(); } catch (error) { /* ignore */ }
                try { desktopControlServer?.closeAllConnections?.(); } catch (error) { /* ignore */ }
                Promise.resolve(mysqlRuntime?.forceStop()).finally(() => app.exit(0));
            }, 40000);
        }
        clearBackendRestartTimers();
        if (desktopSettingsTimer) clearInterval(desktopSettingsTimer);
        desktopSettingsTimer = null;
        // Unity and the backend are independent children. Start both shutdowns
        // together so a slow Unity/WebView teardown cannot postpone the
        // backend's safe database shutdown (or add its timeout to Unity's).
        Promise.allSettled([
            stopNativeClient(),
            stopBackend().finally(() => mysqlRuntime?.stop()),
            stopDesktopControlServer(),
            displayGateway?.close()
        ]).then(results => {
            for (const [index, result] of results.entries()) {
                if (result.status === 'rejected') {
                    logDesktopError(['native-client-shutdown', 'backend-shutdown', 'desktop-control-shutdown'][index], result.reason);
                }
            }
        }).finally(() => {
            if (applicationShutdownForceTimer) clearTimeout(applicationShutdownForceTimer);
            applicationShutdownForceTimer = null;
            if (logCleanupTimer) clearInterval(logCleanupTimer);
            logCleanupTimer = null;
            tray?.destroy();
            tray = null;
            desktopErrorLogStream?.end();
            desktopErrorLogStream = null;
            for (const child of managedProcesses) {
                try { child.kill(); } catch (error) { /* already logged by shutdown */ }
            }
            quitReady = true;
            // All managed children and local servers are already stopped.  Exit
            // directly so stray Chromium/Node handles cannot keep the tray process
            // alive for another minute after the user chose "完全退出".
            app.exit(0);
        });
    });
}
