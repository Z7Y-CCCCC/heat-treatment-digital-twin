'use strict';
/**
 * Shared pure-Node helpers for `desktop/supervisor.cjs`:
 * - port discovery & strict health/collector verification (`waitForHealth`)
 * - startup appearance normalization & fetch (`normalizeStartupAppearance`, `readStartupAppearance`)
 * - packaged `backend-dependencies.tar` SHA-256 extraction (`ensureBackendDependencies`)
 * - Unity stdout `[StartupProgress]` monitor (`monitorNativeStartup`)
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { retryFilesystem, publishDirectory } = require('./directoryPublish.cjs');
const { hasProcessExited } = require('./processLifecycle.cjs');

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

function waitForHealth(url, { timeoutMs = 45000, watchedProcess = null, hardBudget = false, deploymentMode = 'display' } = {}) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        let budgetFinished = false;
        let deadlineTimer = null;
        const activeRequests = new Set();
        const retryTimers = new Set();
        const timeoutError = () => new Error(hardBudget
            ? `等待本机采集服务就绪超过 5 分钟（${url}）；未自动重启服务，请查看采集服务日志后重试`
            : (deploymentMode === 'client'
                ? `无法连接采集服务 ${url}，请检查服务端是否运行、地址与防火墙设置`
                : `等待数据服务就绪超时：${url}`));
        const finish = (error = null, health = null) => {
            if (hardBudget) {
                if (budgetFinished) return;
                budgetFinished = true;
                clearTimeout(deadlineTimer);
                for (const timer of retryTimers) clearTimeout(timer);
                for (const request of activeRequests) request.destroy();
            }
            if (error) reject(error);
            else resolve(health);
        };
        if (hardBudget) deadlineTimer = setTimeout(() => finish(timeoutError()), timeoutMs);

        const retry = () => {
            if (hardBudget && budgetFinished) return;
            if (Date.now() >= deadline) { finish(timeoutError()); return; }
            const timer = setTimeout(() => { retryTimers.delete(timer); check(); }, 300);
            if (hardBudget) retryTimers.add(timer);
        };

        const check = () => {
            if (hardBudget && budgetFinished) return;
            let attemptRetried = false;
            const retryAttempt = () => {
                if (hardBudget) {
                    if (budgetFinished || attemptRetried) return;
                    attemptRetried = true;
                }
                retry();
            };
            if (watchedProcess && hasProcessExited(watchedProcess)) {
                finish(new Error(`数据服务已提前退出（退出码 ${watchedProcess.exitCode ?? '未知'}）`));
                return;
            }
            const transport = new URL(url).protocol === 'https:' ? https : http;
            const request = transport.get(url, response => {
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
                        if (response.statusCode === 200 && health.status === 'ok' && health.db?.connected === true) {
                            if (deploymentMode === 'client' && (
                                health.runtime?.role !== 'collector'
                                || health.runtime?.owner !== 'windows-service'
                                || health.runtime?.serviceName !== 'HeatTreatmentCollector'
                            )) {
                                finish(new Error('连接地址不是独立采集服务，拒绝连接旧大屏内的数据进程'));
                                return;
                            }
                            finish(null, health);
                            return;
                        }
                    } catch { /* retry incomplete or non-JSON responses */ }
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
        check();
    });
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

function readStartupAppearance(port, adminToken = '') {
    if (!port) return Promise.reject(new Error('无法确定加载画面配置端口'));
    return new Promise((resolve, reject) => {
        const req = http.get({
            host: '127.0.0.1',
            port,
            path: '/api/settings/loading-experience',
            headers: { Accept: 'application/json', 'X-Admin-Token': adminToken }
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
        req.setTimeout(4000, () => req.destroy(new Error('加载画面配置读取超时')));
        req.on('error', reject);
    });
}

function backendDependenciesReady(directory) {
    return Boolean(directory) && [
        path.join(directory, 'express', 'package.json'),
        path.join(directory, 'better-sqlite3', 'package.json'),
        path.join(directory, 'ws', 'package.json')
    ].every(filename => fs.existsSync(filename));
}

async function ensureBackendDependencies({ isPackaged, userDataDir, resourcePath, adminHostExecutable, onProgress }) {
    if (!isPackaged) {
        const workspaceModules = path.resolve(__dirname, '..', 'backend', 'node_modules');
        if (backendDependenciesReady(workspaceModules)) return workspaceModules;
    }
    const tarFile = resourcePath('backend-dependencies.tar');
    const uncompressedDir = resourcePath('backend-dependencies');
    if (!fs.existsSync(tarFile) && backendDependenciesReady(uncompressedDir)) return uncompressedDir;
    if (!fs.existsSync(tarFile)) throw new Error('安装资源不完整：缺少 backend-dependencies.tar');

    const targetDir = path.join(userDataDir, 'backend-dependencies');
    const stagingDir = path.join(userDataDir, `backend-dependencies.preparing-${process.pid}`);
    const markerFile = path.join(targetDir, '.prepared');
    const archiveHash = await new Promise((resolve, reject) => {
        const digest = crypto.createHash('sha256');
        const stream = fs.createReadStream(tarFile);
        stream.on('data', chunk => digest.update(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolve(digest.digest('hex')));
    });

    let needsExtract = true;
    try {
        needsExtract = fs.readFileSync(markerFile, 'utf8').trim() !== `sha256:${archiveHash}`
            || !backendDependenciesReady(targetDir);
    } catch { /* missing or corrupt marker requires extraction */ }

    if (needsExtract) {
        onProgress?.('resources', 14, '正在准备首次运行环境', '正在解压后端依赖，窗口保持可响应');
        try {
            await retryFilesystem(() => fs.promises.rm(stagingDir, { recursive: true, force: true }));
            await fs.promises.mkdir(stagingDir, { recursive: true });
            await new Promise((resolve, reject) => {
                const extractor = spawn(adminHostExecutable, ['--extract-dependencies', tarFile, stagingDir], {
                    windowsHide: true,
                    stdio: 'ignore'
                });
                extractor.once('error', reject);
                extractor.once('close', (code, signal) => {
                    if (code === 0) resolve();
                    else reject(new Error(`依赖包解压失败（代码 ${code ?? signal ?? '未知'}）`));
                });
            });
            if (!backendDependenciesReady(stagingDir)) throw new Error('依赖包解压完成，但关键模块不完整');
            await fs.promises.writeFile(path.join(stagingDir, '.prepared'), `sha256:${archiveHash}`, 'utf8');
            await publishDirectory(stagingDir, targetDir);
        } catch (error) {
            try { await retryFilesystem(() => fs.promises.rm(stagingDir, { recursive: true, force: true })); } catch {}
            throw new Error(`首次启动资源准备失败：${error.message}`);
        }
    }
    if (!backendDependenciesReady(targetDir)) throw new Error('首次启动资源准备失败：后端依赖目录不完整');
    return targetDir;
}

async function copyMissingDirectoryContents(source, destination) {
    if (!fs.existsSync(source)) return;
    fs.mkdirSync(destination, { recursive: true });
    await fs.promises.cp(source, destination, { recursive: true, force: false, errorOnExist: false });
}

function monitorNativeStartup(child, onUpdate, timeoutMs = 300000) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let stdoutBuffer = '';
        let stderrBuffer = '';
        let lastProgress = 0;
        let lastStep = '正在启动 Unity 渲染进程';
        let lastWarning = '';
        const finish = error => {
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
        const onExit = code => finish(new Error(`Unity 在“${lastStep}”时退出（代码 ${code ?? '未知'}）${lastWarning ? `：${lastWarning}` : ''}`));
        const onError = error => finish(new Error(`Unity 启动失败：${error.message}`));
        const timer = setTimeout(() => finish(new Error(`Unity 在“${lastStep}”步骤加载超时${lastWarning ? `：${lastWarning}` : '，请查看 native-client.log'}`)), timeoutMs);
        child.stdout?.on('data', onStdout);
        child.stderr?.on('data', onStderr);
        child.once('exit', onExit);
        child.once('error', onError);
        onUpdate?.({ progress: lastProgress, step: lastStep, warning: '' });
    });
}

module.exports = {
    findAvailablePort,
    waitForHealth,
    normalizeStartupAppearance,
    readStartupAppearance,
    backendDependenciesReady,
    ensureBackendDependencies,
    copyMissingDirectoryContents,
    monitorNativeStartup
};
