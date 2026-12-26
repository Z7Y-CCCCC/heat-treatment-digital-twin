'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
    SCREEN_CAST_PLUGIN_ID,
    SCREEN_CAST_STATE_FILE,
    ffmpegExecutableName,
    resolveScreenCastPluginDir,
    readInstalledScreenCastPlugin
} = require('../shared/screenCastPluginPaths.cjs');
const {
    formatCleanVersion,
    inspectPluginDirectory,
    scanDropInPlugins
} = require('./pluginPackageSpec.cjs');

const SCREEN_CAST_ERROR_CODES = Object.freeze({
    NOT_FOUND: 'SCREEN_CAST_PACKAGE_NOT_FOUND',
    INVALID_SOURCE: 'SCREEN_CAST_INSTALL_INVALID_SOURCE',
    CANCELLED: 'SCREEN_CAST_INSTALL_CANCELLED',
    NOT_INSTALLED: 'SCREEN_CAST_NOT_INSTALLED',
    FAILED: 'SCREEN_CAST_INSTALL_FAILED',
    UNINSTALL_FAILED: 'SCREEN_CAST_UNINSTALL_FAILED',
    BUSY: 'BUSY'
});

function createPluginError(code, message) {
    return Object.assign(new Error(message), { code });
}

function isRealDirectory(dirPath) {
    try {
        const stat = fs.lstatSync(dirPath);
        return stat.isDirectory() && !stat.isSymbolicLink();
    } catch {
        return false;
    }
}

function isRealFile(filePath) {
    try {
        const stat = fs.lstatSync(filePath);
        return stat.isFile() && !stat.isSymbolicLink();
    } catch {
        return false;
    }
}

function isAllowedPayloadFile(name, platform = process.platform) {
    const lower = String(name || '').toLowerCase();
    if (!lower) return false;
    if (lower === ffmpegExecutableName(platform).toLowerCase()) return true;
    if (lower.endsWith('.dll') || lower.endsWith('.so') || lower.endsWith('.dylib')) return true;
    return [
        'ffmpeg_metadata.json',
        'license.txt',
        'source.txt',
        'plugin-manifest.json',
        'readme.txt',
        'readme.md'
    ].includes(lower);
}

function validateScreenCastSourceDir(dirPath, { platform = process.platform, verifyHashes = false } = {}) {
    const root = path.resolve(String(dirPath || ''));
    if (!isRealDirectory(root)) {
        throw createPluginError(SCREEN_CAST_ERROR_CODES.INVALID_SOURCE, '投屏插件目录不存在或包含符号链接');
    }
    const exeName = ffmpegExecutableName(platform);

    // 1. 优先支持统一规范目录结构（含 plugin-manifest.json + resources/ffmpeg/）
    if (isRealFile(path.join(root, 'plugin-manifest.json'))) {
        const inspected = inspectPluginDirectory(root, SCREEN_CAST_PLUGIN_ID, { verifyHashes });
        if (!inspected.valid) {
            throw createPluginError(SCREEN_CAST_ERROR_CODES.INVALID_SOURCE, inspected.reason || '投屏插件清单校验失败');
        }
        const payloadDir = isRealFile(path.join(root, 'resources', 'ffmpeg', exeName))
            ? path.join(root, 'resources', 'ffmpeg')
            : root;
        const files = [];
        let totalBytes = 0;
        for (const item of inspected.files) {
            const fullPath = path.resolve(root, item.path);
            if (path.dirname(fullPath).toLowerCase() !== payloadDir.toLowerCase()) continue;
            const name = path.basename(fullPath);
            if (!isAllowedPayloadFile(name, platform)) continue;
            files.push({ name, fullPath, size: Number(item.size), sha256: String(item.sha256 || '').toLowerCase() });
            totalBytes += Number(item.size);
        }
        if (!files.some(file => file.name.toLowerCase() === exeName.toLowerCase())) {
            throw createPluginError(SCREEN_CAST_ERROR_CODES.INVALID_SOURCE, `投屏插件缺少 ${exeName}`);
        }
        return {
            kind: 'directory',
            sourceDir: root,
            files,
            sizeBytes: totalBytes,
            version: formatCleanVersion(inspected.version),
            fileName: path.basename(root),
            fileCount: inspected.fileCount,
            verifiedSpec: true
        };
    }

    // 2. 兼容开发目录直接读取 desktop/resources/ffmpeg 散装目录
    const payloadDir = isRealFile(path.join(root, 'resources', 'ffmpeg', exeName))
        ? path.join(root, 'resources', 'ffmpeg')
        : root;
    const exePath = path.join(payloadDir, exeName);
    if (!isRealFile(exePath)) {
        throw createPluginError(SCREEN_CAST_ERROR_CODES.INVALID_SOURCE, `投屏插件目录缺少 ${exeName}`);
    }
    const entries = fs.readdirSync(payloadDir, { withFileTypes: true });
    const files = [];
    let totalBytes = 0;
    for (const entry of entries) {
        if (!entry.isFile() || !isAllowedPayloadFile(entry.name, platform)) continue;
        const fullPath = path.join(payloadDir, entry.name);
        if (!isRealFile(fullPath)) continue;
        const stat = fs.statSync(fullPath);
        files.push({ name: entry.name, fullPath, size: stat.size });
        totalBytes += stat.size;
    }
    if (!files.some(file => file.name.toLowerCase() === exeName.toLowerCase())) {
        throw createPluginError(SCREEN_CAST_ERROR_CODES.INVALID_SOURCE, '投屏插件缺少编码器可执行文件');
    }
    let version = '';
    const metadataPath = path.join(payloadDir, 'FFMPEG_METADATA.json');
    if (isRealFile(metadataPath)) {
        try {
            const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8').replace(/^\uFEFF/, ''));
            version = formatCleanVersion(metadata?.version);
        } catch { /* ignore malformed optional metadata */ }
    }
    return {
        kind: 'directory',
        sourceDir: root,
        files,
        sizeBytes: totalBytes,
        version,
        fileName: path.basename(root),
        fileCount: files.length,
        verifiedSpec: false
    };
}

function listCandidateScreenCastSources({
    isPackaged = false,
    execPath = process.execPath,
    projectRoot = '',
    resourcesPath = ''
} = {}) {
    const candidates = [];
    const pushUnique = (kind, targetPath) => {
        if (!targetPath) return;
        const resolved = path.resolve(targetPath);
        if (!candidates.some(item => item.kind === kind && item.path.toLowerCase() === resolved.toLowerCase())) {
            candidates.push({ kind, path: resolved });
        }
    };

    if (isPackaged) {
        const installDir = path.dirname(path.resolve(execPath));
        const parentDir = path.dirname(installDir);
        const resDir = resourcesPath ? path.resolve(resourcesPath) : path.join(installDir, 'resources');
        pushUnique('directory', path.join(installDir, 'screen-cast-plugin'));
        pushUnique('directory', path.join(parentDir, 'screen-cast-plugin'));
        pushUnique('zip', path.join(installDir, 'screen-cast-plugin.zip'));
        pushUnique('zip', path.join(parentDir, 'screen-cast-plugin.zip'));
        try {
            if (isRealDirectory(installDir)) {
                const entries = fs.readdirSync(installDir, { withFileTypes: true })
                    .filter(entry => entry.isFile() && /\.zip$/i.test(entry.name) && /(screen-cast|投屏插件)/i.test(entry.name))
                    .map(entry => entry.name)
                    .sort((a, b) => a.localeCompare(b));
                for (const name of entries) pushUnique('zip', path.join(installDir, name));
            }
        } catch { /* ignore */ }
        // Fallback to existing bundled ffmpeg folder if present in the installation.
        pushUnique('directory', path.join(resDir, 'ffmpeg'));
    } else if (projectRoot) {
        const root = path.resolve(projectRoot);
        pushUnique('directory', path.join(root, 'screen-cast-plugin'));
        pushUnique('directory', path.join(root, 'desktop', 'resources', 'ffmpeg'));
        pushUnique('zip', path.join(root, 'screen-cast-plugin.zip'));
        const packagesDir = path.join(root, '安装包');
        try {
            if (isRealDirectory(packagesDir)) {
                const entries = fs.readdirSync(packagesDir, { withFileTypes: true })
                    .filter(entry => entry.isFile() && /\.zip$/i.test(entry.name) && /(screen-cast|投屏插件)/i.test(entry.name))
                    .map(entry => entry.name)
                    .sort((a, b) => b.localeCompare(a));
                for (const name of entries) pushUnique('zip', path.join(packagesDir, name));
            }
        } catch { /* ignore */ }
    }
    return candidates;
}

function findLocalScreenCastSource(options = {}) {
    // 优先检查统一 plugins 目录（自动校验任意名称 .zip 与标准目录清单）
    const scanned = scanDropInPlugins(options);
    const dropInValid = scanned.validByPlugin?.[SCREEN_CAST_PLUGIN_ID];
    if (dropInValid) {
        if (dropInValid.kind === 'zip') {
            return {
                kind: 'zip',
                zipPath: dropInValid.path,
                sizeBytes: dropInValid.sizeBytes,
                archiveBytes: dropInValid.archiveBytes,
                version: dropInValid.version,
                fileName: dropInValid.fileName,
                fileCount: dropInValid.fileCount,
                verifiedSpec: true
            };
        }
        return validateScreenCastSourceDir(dropInValid.path, options);
    }

    const candidates = listCandidateScreenCastSources(options);
    let sawInvalidCandidate = scanned.errorByPlugin?.[SCREEN_CAST_PLUGIN_ID]
        ? createPluginError(SCREEN_CAST_ERROR_CODES.INVALID_SOURCE, scanned.errorByPlugin[SCREEN_CAST_PLUGIN_ID].reason)
        : null;
    for (const candidate of candidates) {
        if (candidate.kind === 'directory') {
            if (!isRealDirectory(candidate.path)) continue;
            try {
                return validateScreenCastSourceDir(candidate.path, options);
            } catch (error) {
                sawInvalidCandidate = error;
            }
        } else if (candidate.kind === 'zip') {
            if (!isRealFile(candidate.path)) continue;
            const sizeBytes = fs.statSync(candidate.path).size;
            return { kind: 'zip', zipPath: candidate.path, sizeBytes, version: '', fileName: path.basename(candidate.path), verifiedSpec: false };
        }
    }
    if (sawInvalidCandidate) throw sawInvalidCandidate;
    return null;
}

function extractScreenCastZip(zipPath, stagingDir, { runCommand = spawnSync, platform = process.platform } = {}) {
    fs.mkdirSync(stagingDir, { recursive: true });
    const psScript = `
$ErrorActionPreference = 'Stop'
$env:PSModulePath = Join-Path $PSHOME 'Modules'
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::ExtractToDirectory($env:SC_PLUGIN_ZIP, $env:SC_PLUGIN_STAGE)
`;
    const powershellExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const result = runCommand(powershellExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 120000,
        env: { ...process.env, SC_PLUGIN_ZIP: zipPath, SC_PLUGIN_STAGE: stagingDir }
    });
    if (result.error || result.status !== 0) {
        throw createPluginError(SCREEN_CAST_ERROR_CODES.INVALID_SOURCE, '解压本地投屏插件包失败');
    }
    const exeName = ffmpegExecutableName(platform);
    if (isRealFile(path.join(stagingDir, 'plugin-manifest.json'))
        || isRealFile(path.join(stagingDir, 'resources', 'ffmpeg', exeName))
        || isRealFile(path.join(stagingDir, exeName))) {
        return validateScreenCastSourceDir(stagingDir, { platform, verifyHashes: true });
    }
    const subdirs = fs.readdirSync(stagingDir, { withFileTypes: true }).filter(entry => entry.isDirectory());
    for (const subdir of subdirs) {
        const nested = path.join(stagingDir, subdir.name);
        if (isRealFile(path.join(nested, 'plugin-manifest.json'))
            || isRealFile(path.join(nested, 'resources', 'ffmpeg', exeName))
            || isRealFile(path.join(nested, exeName))) {
            return validateScreenCastSourceDir(nested, { platform, verifyHashes: true });
        }
    }
    throw createPluginError(SCREEN_CAST_ERROR_CODES.INVALID_SOURCE, '投屏插件压缩包结构无效，缺少清单或编码器文件');
}

function assertSafeTargetPluginDir(pluginDir, userDataDir) {
    const resolvedTarget = path.resolve(String(pluginDir || ''));
    const expectedRoot = path.join(path.resolve(String(userDataDir || '')), 'plugins');
    const expectedPrefix = expectedRoot.endsWith(path.sep) ? expectedRoot : expectedRoot + path.sep;
    if (!resolvedTarget.toLowerCase().startsWith(expectedPrefix.toLowerCase())
        || path.basename(resolvedTarget).toLowerCase() !== SCREEN_CAST_PLUGIN_ID) {
        throw createPluginError(SCREEN_CAST_ERROR_CODES.FAILED, '投屏插件目标目录越界');
    }
    return { resolvedTarget, pluginsRoot: expectedRoot };
}

async function copyFileWithCancellation(src, dest, isCancelled) {
    await new Promise((resolve, reject) => {
        const readStream = fs.createReadStream(src, { highWaterMark: 1024 * 1024 });
        const writeStream = fs.createWriteStream(dest);
        let settled = false;
        const fail = err => {
            if (settled) return;
            settled = true;
            readStream.destroy();
            writeStream.destroy();
            reject(err);
        };
        readStream.on('data', () => {
            if (isCancelled()) {
                fail(createPluginError(SCREEN_CAST_ERROR_CODES.CANCELLED, '已取消安装投屏插件'));
            }
        });
        readStream.on('error', fail);
        writeStream.on('error', fail);
        writeStream.on('finish', () => {
            if (!settled) {
                settled = true;
                resolve();
            }
        });
        readStream.pipe(writeStream);
    });
}

async function removeDirWithRetry(dirPath, retries = 5) {
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            fs.rmSync(dirPath, { recursive: true, force: true });
            return;
        } catch (error) {
            if (attempt >= retries) throw error;
            await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)));
        }
    }
}

function createScreenCastPluginManager({
    resolveContext = () => ({}),
    extractZip = extractScreenCastZip,
    onChanged = null,
    logError = () => {},
    platform = process.platform
} = {}) {
    const operations = new Map();
    let activeId = null;

    function prune() {
        const now = Date.now();
        for (const [id, op] of operations.entries()) {
            if (id !== activeId && ['completed', 'failed'].includes(op.state) && now - op.updatedAt > 10 * 60 * 1000) {
                operations.delete(id);
            }
        }
    }

    function snapshot(op) {
        return {
            action: op.action,
            state: op.state,
            progress: op.progress,
            stage: op.stage,
            canPause: op.canPause,
            canCancel: op.canCancel,
            code: op.code || null
        };
    }

    function update(op, patch) {
        Object.assign(op, patch, { updatedAt: Date.now() });
    }

    function wakeWaiters(op) {
        const list = op.waiters.splice(0, op.waiters.length);
        for (const fn of list) fn();
    }

    async function checkpoint(op) {
        if (op.cancelled) throw createPluginError(SCREEN_CAST_ERROR_CODES.CANCELLED, '已取消操作');
        while (op.paused && !op.cancelled) {
            await new Promise(resolve => op.waiters.push(resolve));
        }
        if (op.cancelled) throw createPluginError(SCREEN_CAST_ERROR_CODES.CANCELLED, '已取消操作');
    }

    function resolveTargetInfo() {
        const ctx = resolveContext() || {};
        const pluginDir = resolveScreenCastPluginDir({
            env: ctx.env || process.env,
            userDataDir: ctx.userDataDir || ''
        });
        return { ctx, pluginDir };
    }

    function getSummary() {
        const { ctx, pluginDir } = resolveTargetInfo();
        const installed = readInstalledScreenCastPlugin(pluginDir, { platform });
        let source = null;
        let packageError = '';
        try {
            source = findLocalScreenCastSource({
                isPackaged: Boolean(ctx.isPackaged),
                execPath: ctx.execPath || process.execPath,
                projectRoot: ctx.projectRoot || '',
                resourcesPath: ctx.resourcesPath || '',
                platform
            });
        } catch (error) {
            source = null;
            packageError = error?.message || '离线包格式校验未通过';
        }
        const packageState = source ? 'verified' : packageError ? 'invalid' : 'missing';
        return {
            id: SCREEN_CAST_PLUGIN_ID,
            installed: installed.installed,
            version: formatCleanVersion(installed.version || source?.version || ''),
            sizeBytes: installed.installed ? installed.sizeBytes : (source?.sizeBytes || 0),
            installedAt: installed.installedAt || '',
            sourceAvailable: Boolean(source),
            sourceSizeBytes: source?.sizeBytes || 0,
            sourceVersion: formatCleanVersion(source?.version || ''),
            packageState,
            packageKind: source?.kind || '',
            packageFileName: source?.fileName || '',
            packageFileCount: Number(source?.fileCount) || 0,
            packageError,
            requiresAdmin: false
        };
    }

    function start() {
        prune();
        if (activeId) throw createPluginError(SCREEN_CAST_ERROR_CODES.BUSY, '已有投屏插件操作正在执行，请稍候');
        const { ctx, pluginDir } = resolveTargetInfo();
        const { resolvedTarget, pluginsRoot } = assertSafeTargetPluginDir(pluginDir, ctx.userDataDir);
        const source = findLocalScreenCastSource({
            isPackaged: Boolean(ctx.isPackaged),
            execPath: ctx.execPath || process.execPath,
            projectRoot: ctx.projectRoot || '',
            resourcesPath: ctx.resourcesPath || '',
            platform
        });
        if (!source) {
            throw createPluginError(SCREEN_CAST_ERROR_CODES.NOT_FOUND, '未找到本地局域网电视投屏插件包（不支持联网下载）');
        }

        const op = {
            id: crypto.randomBytes(16).toString('hex'),
            action: 'install',
            state: 'running',
            progress: 8,
            stage: '正在校验本地投屏插件包…',
            canPause: true,
            canCancel: true,
            paused: false,
            cancelled: false,
            code: null,
            waiters: [],
            updatedAt: Date.now()
        };
        operations.set(op.id, op);
        activeId = op.id;

        (async () => {
            let zipStageDir = '';
            let installStageDir = '';
            let backupDir = '';
            try {
                await checkpoint(op);
                let validatedSource = source;
                if (source.kind === 'zip') {
                    update(op, { progress: 18, stage: '正在解压离线投屏插件包…' });
                    zipStageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-screencast-zip-'));
                    validatedSource = extractZip(source.zipPath, zipStageDir, { platform });
                }

                await checkpoint(op);
                fs.mkdirSync(pluginsRoot, { recursive: true });
                installStageDir = path.join(pluginsRoot, `.screen-cast.installing-${op.id.slice(0, 8)}`);
                fs.mkdirSync(installStageDir, { recursive: true });

                const totalBytes = Math.max(1, validatedSource.sizeBytes || 1);
                let copiedBytes = 0;
                const totalFiles = validatedSource.files.length;
                for (let index = 0; index < totalFiles; index++) {
                    await checkpoint(op);
                    const file = validatedSource.files[index];
                    const pct = Math.min(88, 22 + Math.round((copiedBytes / totalBytes) * 66));
                    update(op, {
                        progress: pct,
                        stage: `正在安装投屏组件（${index + 1}/${totalFiles}）…`
                    });
                    const destFile = path.join(installStageDir, file.name);
                    await copyFileWithCancellation(file.fullPath, destFile, () => op.cancelled);
                    copiedBytes += file.size;
                }

                await checkpoint(op);
                update(op, { progress: 92, stage: '正在核验文件并激活插件…', canPause: false, canCancel: false });
                const statePayload = {
                    pluginId: SCREEN_CAST_PLUGIN_ID,
                    version: validatedSource.version || '',
                    sizeBytes: validatedSource.sizeBytes,
                    fileCount: validatedSource.files.length,
                    installedAt: new Date().toISOString()
                };
                fs.writeFileSync(path.join(installStageDir, SCREEN_CAST_STATE_FILE), JSON.stringify(statePayload, null, 2), 'utf8');

                if (fs.existsSync(resolvedTarget)) {
                    backupDir = path.join(pluginsRoot, `.screen-cast.backup-${op.id.slice(0, 8)}`);
                    fs.renameSync(resolvedTarget, backupDir);
                }
                fs.renameSync(installStageDir, resolvedTarget);
                installStageDir = '';
                if (backupDir) {
                    await removeDirWithRetry(backupDir).catch(() => {});
                    backupDir = '';
                }

                try { await onChanged?.('installed'); } catch { /* ignore notification hook failure */ }
                update(op, {
                    state: 'completed',
                    progress: 100,
                    stage: '局域网电视投屏插件安装完成，可立即使用',
                    canPause: false,
                    canCancel: false,
                    code: null
                });
            } catch (error) {
                logError(error);
                if (backupDir && !fs.existsSync(resolvedTarget)) {
                    try { fs.renameSync(backupDir, resolvedTarget); } catch { /* ignore */ }
                }
                const safeCode = Object.values(SCREEN_CAST_ERROR_CODES).includes(error?.code)
                    ? error.code
                    : SCREEN_CAST_ERROR_CODES.FAILED;
                update(op, {
                    state: 'failed',
                    canPause: false,
                    canCancel: false,
                    stage: safeCode === SCREEN_CAST_ERROR_CODES.CANCELLED ? '已取消安装投屏插件' : (error?.message || '投屏插件安装失败'),
                    code: safeCode
                });
            } finally {
                if (installStageDir) await removeDirWithRetry(installStageDir).catch(() => {});
                if (zipStageDir) await removeDirWithRetry(zipStageDir).catch(() => {});
                if (activeId === op.id) activeId = null;
            }
        })();

        return { accepted: true, operationId: op.id };
    }

    function startUninstall() {
        prune();
        if (activeId) throw createPluginError(SCREEN_CAST_ERROR_CODES.BUSY, '已有投屏插件操作正在执行，请稍候');
        const { ctx, pluginDir } = resolveTargetInfo();
        const { resolvedTarget } = assertSafeTargetPluginDir(pluginDir, ctx.userDataDir);
        const current = readInstalledScreenCastPlugin(resolvedTarget, { platform });
        if (!current.installed && !fs.existsSync(resolvedTarget)) {
            throw createPluginError(SCREEN_CAST_ERROR_CODES.NOT_INSTALLED, '本机当前未安装电视投屏插件');
        }

        const op = {
            id: crypto.randomBytes(16).toString('hex'),
            action: 'uninstall',
            state: 'running',
            progress: 20,
            stage: '正在准备卸载局域网电视投屏插件…',
            canPause: false,
            canCancel: true,
            paused: false,
            cancelled: false,
            code: null,
            waiters: [],
            updatedAt: Date.now()
        };
        operations.set(op.id, op);
        activeId = op.id;

        (async () => {
            try {
                await checkpoint(op);
                update(op, { progress: 60, stage: '正在移除投屏编码器与插件文件…', canCancel: false });
                await removeDirWithRetry(resolvedTarget);
                try { await onChanged?.('uninstalled'); } catch { /* ignore */ }
                update(op, {
                    state: 'completed',
                    progress: 100,
                    stage: '局域网电视投屏插件已卸载',
                    canPause: false,
                    canCancel: false,
                    code: null
                });
            } catch (error) {
                logError(error);
                const safeCode = Object.values(SCREEN_CAST_ERROR_CODES).includes(error?.code)
                    ? error.code
                    : SCREEN_CAST_ERROR_CODES.UNINSTALL_FAILED;
                update(op, {
                    state: 'failed',
                    canPause: false,
                    canCancel: false,
                    stage: safeCode === SCREEN_CAST_ERROR_CODES.CANCELLED ? '已取消卸载投屏插件' : (error?.message || '投屏插件卸载失败'),
                    code: safeCode
                });
            } finally {
                if (activeId === op.id) activeId = null;
            }
        })();

        return { accepted: true, operationId: op.id };
    }

    function pause(operationId) {
        const op = operations.get(operationId);
        if (!op || op.state !== 'running' || !op.canPause) return null;
        op.paused = true;
        update(op, { state: 'paused', stage: '已暂停安装，点击“继续”可恢复' });
        return snapshot(op);
    }

    function resume(operationId) {
        const op = operations.get(operationId);
        if (!op || op.state !== 'paused') return null;
        op.paused = false;
        update(op, { state: 'running', stage: '正在继续安装投屏插件…' });
        wakeWaiters(op);
        return snapshot(op);
    }

    function cancel(operationId) {
        const op = operations.get(operationId);
        if (!op || !op.canCancel || !['running', 'paused'].includes(op.state)) return null;
        op.cancelled = true;
        op.paused = false;
        update(op, { stage: '正在取消并清理临时文件…', canPause: false, canCancel: false });
        wakeWaiters(op);
        return snapshot(op);
    }

    function getStatus(operationId) {
        prune();
        const op = operations.get(operationId);
        return op ? snapshot(op) : null;
    }

    return {
        getSummary,
        start,
        startUninstall,
        pause,
        resume,
        cancel,
        getStatus,
        isActive: () => activeId !== null
    };
}

module.exports = {
    SCREEN_CAST_ERROR_CODES,
    listCandidateScreenCastSources,
    validateScreenCastSourceDir,
    findLocalScreenCastSource,
    extractScreenCastZip,
    createScreenCastPluginManager
};
