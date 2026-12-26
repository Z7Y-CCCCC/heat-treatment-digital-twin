'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { findLocalCollectorSource } = require('./collectorInstallFlow.cjs');
const { SCREEN_CAST_ERROR_CODES } = require('./screenCastPluginFlow.cjs');
const { formatCleanVersion, resolveDropInPluginsDir } = require('./pluginPackageSpec.cjs');

const COLLECTOR_KNOWN_CODES = new Set([
    'COLLECTOR_PACKAGE_NOT_FOUND',
    'COLLECTOR_INSTALL_INVALID_SOURCE',
    'COLLECTOR_INSTALL_FAILED',
    'COLLECTOR_UNINSTALL_FAILED',
    'COLLECTOR_NOT_INSTALLED',
    'BUSY'
]);

const SCREEN_CAST_KNOWN_CODES = new Set(Object.values(SCREEN_CAST_ERROR_CODES));

function readDirectoryBytes(rootDir, maxDepth = 4) {
    let total = 0;
    const walk = (dir, depth) => {
        if (depth > maxDepth) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            try {
                if (entry.isSymbolicLink()) continue;
                if (entry.isFile()) total += fs.statSync(full).size;
                else if (entry.isDirectory()) walk(full, depth + 1);
            } catch { /* ignore unreadable entry */ }
        }
    };
    walk(rootDir, 0);
    return total;
}

function queryCollectorInstalledState({ programFiles = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files', deploymentMode = '' } = {}) {
    const installRoot = path.join(programFiles, 'HeatTreatmentCollectorPlugin');
    const manifestPath = path.join(installRoot, 'plugin-manifest.json');
    let installed = deploymentMode === 'client';
    let version = '';
    let sizeBytes = 0;
    let serviceRunning = deploymentMode === 'client';

    try {
        if (fs.existsSync(manifestPath)) {
            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
            if (manifest?.product === 'collector-plugin') {
                installed = true;
                version = String(manifest.version || '');
                if (Array.isArray(manifest.files)) {
                    sizeBytes = manifest.files.reduce((sum, item) => sum + (Number(item?.size) || 0), 0);
                }
            }
        }
    } catch { /* ignore */ }

    if (process.platform === 'win32') {
        try {
            const sc = spawnSync('sc.exe', ['query', 'HeatTreatmentCollector'], {
                windowsHide: true,
                encoding: 'utf8',
                timeout: 3000
            });
            const output = `${sc.stdout || ''}\n${sc.stderr || ''}`;
            if (/STATE\s*:\s*4\s+RUNNING/i.test(output)) {
                installed = true;
                serviceRunning = true;
            } else if (/STATE\s*:\s*\d+/i.test(output)) {
                installed = true;
                serviceRunning = false;
            } else if (sc.status === 1060) {
                installed = false;
                serviceRunning = false;
            }
        } catch { /* ignore */ }
    }

    return { installed, serviceRunning, version, sizeBytes };
}

function createExtensionPluginsController({
    resolveContext,
    getDeploymentMode = () => 'display',
    ensureCollectorManager,
    ensureScreenCastManager,
    openPluginsFolder = null,
    isQuitting = () => false,
    logError = () => {}
}) {
    function replyJson(response, status, body) {
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end(JSON.stringify(body));
    }

    function buildCollectorSummary() {
        const ctx = resolveContext() || {};
        const state = queryCollectorInstalledState({ deploymentMode: getDeploymentMode() });
        let source = null;
        let sourceSizeBytes = 0;
        let sourceVersion = '';
        let fileCount = 0;
        let packageError = '';
        try {
            source = findLocalCollectorSource({
                isPackaged: Boolean(ctx.isPackaged),
                execPath: ctx.execPath || process.execPath,
                projectRoot: ctx.projectRoot || ''
            });
            if (source?.kind === 'directory') {
                sourceVersion = formatCleanVersion(source.version || '');
                fileCount = Number(source.fileCount) || 0;
                const manifestPath = path.join(source.pluginDir, 'plugin-manifest.json');
                try {
                    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
                    if (Array.isArray(manifest?.files)) {
                        fileCount = manifest.files.length;
                        sourceSizeBytes = manifest.files.reduce((sum, item) => sum + (Number(item?.size) || 0), 0);
                    }
                } catch { /* fallback below */ }
                if (!sourceSizeBytes) sourceSizeBytes = readDirectoryBytes(source.pluginDir, 4);
            } else if (source?.kind === 'zip') {
                sourceVersion = formatCleanVersion(source.version || '');
                fileCount = Number(source.fileCount) || 0;
                sourceSizeBytes = Number(source.sizeBytes) || fs.statSync(source.zipPath).size;
            }
        } catch (error) {
            source = null;
            packageError = error?.message || '离线包格式校验未通过';
        }
        const packageState = source ? 'verified' : packageError ? 'invalid' : 'missing';
        return {
            id: 'collector',
            installed: state.installed,
            running: state.serviceRunning,
            version: formatCleanVersion(state.version || sourceVersion),
            sizeBytes: state.installed && state.sizeBytes ? state.sizeBytes : sourceSizeBytes,
            installedAt: '',
            sourceAvailable: Boolean(source),
            sourceSizeBytes,
            sourceVersion,
            packageState,
            packageKind: source?.kind || '',
            packageFileName: source?.fileName || (source?.kind === 'zip' ? path.basename(source.zipPath) : source?.kind === 'directory' ? path.basename(source.pluginDir) : ''),
            packageFileCount: fileCount,
            packageError,
            requiresAdmin: true
        };
    }

    function buildCatalog() {
        const ctx = resolveContext() || {};
        const dropInDir = resolveDropInPluginsDir(ctx);
        if (dropInDir) {
            try { fs.mkdirSync(dropInDir, { recursive: true }); } catch { /* read-only install dir is ok */ }
        }
        const screenCastMgr = ensureScreenCastManager();
        const screenCast = screenCastMgr.getSummary();
        return [
            buildCollectorSummary(),
            {
                ...screenCast,
                running: screenCast.installed
            }
        ];
    }

    function handleRequest(request, response, pathname) {
        if (request.method === 'GET' && pathname === '/extension-plugins/catalog') {
            try {
                replyJson(response, 200, { success: true, plugins: buildCatalog() });
            } catch (error) {
                logError(error);
                replyJson(response, 500, { success: false, code: 'PLUGIN_CATALOG_FAILED' });
            }
            return true;
        }

        if (request.method === 'POST' && pathname === '/extension-plugins/open-folder') {
            try {
                const ctx = resolveContext() || {};
                const dropInDir = resolveDropInPluginsDir(ctx);
                if (!dropInDir) {
                    replyJson(response, 404, { success: false, code: 'PLUGIN_FOLDER_UNAVAILABLE' });
                    return true;
                }
                try { fs.mkdirSync(dropInDir, { recursive: true }); } catch { /* ignore if Program Files requires admin */ }
                const target = fs.existsSync(dropInDir) ? dropInDir : path.dirname(dropInDir);
                Promise.resolve(openPluginsFolder?.(target))
                    .then(() => replyJson(response, 200, { success: true }))
                    .catch(error => {
                        logError(error);
                        replyJson(response, 500, { success: false, code: 'PLUGIN_FOLDER_UNAVAILABLE' });
                    });
            } catch (error) {
                logError(error);
                replyJson(response, 500, { success: false, code: 'PLUGIN_FOLDER_UNAVAILABLE' });
            }
            return true;
        }

        const actionMatch = /^\/extension-plugins\/(collector|screen-cast)\/(install|uninstall)$/.exec(pathname);
        if (request.method === 'POST' && actionMatch) {
            if (isQuitting()) {
                replyJson(response, 409, { success: false, code: 'BUSY' });
                return true;
            }
            const [, pluginId, action] = actionMatch;
            const chunks = [];
            let size = 0;
            request.on('data', chunk => {
                size += chunk.length;
                if (size <= 4096) chunks.push(chunk);
            });
            request.on('end', () => {
                let parsedBody = {};
                if (chunks.length) {
                    try {
                        const raw = Buffer.concat(chunks).toString('utf8').trim();
                        if (raw) parsedBody = JSON.parse(raw);
                    } catch { parsedBody = {}; }
                }
                const uninstallOptions = { removeLocalConfig: parsedBody?.removeLocalConfig === true };
                try {
                    const mgr = pluginId === 'collector' ? ensureCollectorManager() : ensureScreenCastManager();
                    const result = action === 'uninstall' ? mgr.startUninstall(uninstallOptions) : mgr.start();
                    replyJson(response, 202, { success: true, accepted: Boolean(result?.accepted), operationId: result?.operationId });
                } catch (error) {
                    logError(error);
                    const known = pluginId === 'collector' ? COLLECTOR_KNOWN_CODES : SCREEN_CAST_KNOWN_CODES;
                    const fallback = pluginId === 'collector' ? 'COLLECTOR_INSTALL_FAILED' : SCREEN_CAST_ERROR_CODES.FAILED;
                    const code = known.has(error?.code) ? error.code : fallback;
                    const status = code === 'BUSY' ? 409 : code.endsWith('NOT_FOUND') ? 404 : 400;
                    replyJson(response, status, { success: false, code });
                }
            });
            return true;
        }

        const statusMatch = /^\/extension-plugins\/(collector|screen-cast)\/operations\/([a-f0-9]{32})$/.exec(pathname);
        if (request.method === 'GET' && statusMatch) {
            const [, pluginId, operationId] = statusMatch;
            const mgr = pluginId === 'collector' ? ensureCollectorManager() : ensureScreenCastManager();
            const status = mgr?.getStatus(operationId);
            if (!status) {
                replyJson(response, 404, {
                    success: false,
                    code: pluginId === 'collector' ? 'COLLECTOR_INSTALL_NOT_FOUND' : 'PLUGIN_OPERATION_NOT_FOUND'
                });
            } else {
                replyJson(response, 200, { success: true, ...status });
            }
            return true;
        }

        const controlMatch = /^\/extension-plugins\/(collector|screen-cast)\/operations\/([a-f0-9]{32})\/(pause|resume|cancel)$/.exec(pathname);
        if (request.method === 'POST' && controlMatch) {
            const [, pluginId, operationId, controlAction] = controlMatch;
            const mgr = pluginId === 'collector' ? ensureCollectorManager() : ensureScreenCastManager();
            const next = mgr && controlAction === 'pause' ? mgr.pause(operationId)
                : mgr && controlAction === 'resume' ? mgr.resume(operationId)
                : mgr && controlAction === 'cancel' ? mgr.cancel(operationId) : null;
            if (!next) {
                replyJson(response, 409, {
                    success: false,
                    code: pluginId === 'collector' ? 'COLLECTOR_INSTALL_NOT_FOUND' : 'PLUGIN_OPERATION_NOT_FOUND'
                });
            } else {
                replyJson(response, 200, { success: true, ...next });
            }
            return true;
        }

        return false;
    }

    return { buildCatalog, handleRequest };
}

module.exports = {
    queryCollectorInstalledState,
    createExtensionPluginsController
};
