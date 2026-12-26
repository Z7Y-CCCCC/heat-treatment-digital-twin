'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SCREEN_CAST_PLUGIN_ID = 'screen-cast';
const SCREEN_CAST_STATE_FILE = 'plugin-state.json';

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

function ffmpegExecutableName(platform = process.platform) {
    return platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}

function resolveScreenCastPluginDir({ env = process.env, userDataDir = '' } = {}) {
    const explicit = String(env.SCREEN_CAST_PLUGIN_DIR || '').trim();
    if (explicit) return path.resolve(explicit);
    const resolvedUserData = String(userDataDir || env.APP_USER_DATA_DIR || '').trim();
    if (resolvedUserData) return path.join(path.resolve(resolvedUserData), 'plugins', SCREEN_CAST_PLUGIN_ID);
    const appData = String(env.APPDATA || '').trim();
    if (appData) return path.join(path.resolve(appData), 'heat-treatment-digital-twin-desktop', 'plugins', SCREEN_CAST_PLUGIN_ID);
    return '';
}

function isScreenCastPluginMode({ env = process.env } = {}) {
    return String(env.SCREEN_CAST_PLUGIN_MODE || '').trim() === '1'
        || Boolean(String(env.SCREEN_CAST_PLUGIN_DIR || '').trim());
}

function readInstalledScreenCastPlugin(pluginDir, { platform = process.platform } = {}) {
    const empty = {
        installed: false,
        ffmpegPath: '',
        version: '',
        sizeBytes: 0,
        installedAt: '',
        pluginDir: pluginDir ? path.resolve(pluginDir) : ''
    };
    if (!pluginDir) return empty;
    const root = path.resolve(pluginDir);
    if (!isRealDirectory(root)) return empty;
    const ffmpegPath = path.join(root, ffmpegExecutableName(platform));
    const statePath = path.join(root, SCREEN_CAST_STATE_FILE);
    if (!isRealFile(ffmpegPath) || !isRealFile(statePath)) return empty;
    try {
        const state = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''));
        if (state?.pluginId !== SCREEN_CAST_PLUGIN_ID) return empty;
        const sizeBytes = Number.isFinite(Number(state.sizeBytes)) && Number(state.sizeBytes) > 0
            ? Number(state.sizeBytes)
            : fs.statSync(ffmpegPath).size;
        return {
            installed: true,
            ffmpegPath,
            version: String(state.version || ''),
            sizeBytes,
            installedAt: String(state.installedAt || ''),
            pluginDir: root
        };
    } catch {
        return empty;
    }
}

module.exports = {
    SCREEN_CAST_PLUGIN_ID,
    SCREEN_CAST_STATE_FILE,
    ffmpegExecutableName,
    resolveScreenCastPluginDir,
    isScreenCastPluginMode,
    readInstalledScreenCastPlugin
};
