'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
    SCREEN_CAST_ERROR_CODES,
    findLocalScreenCastSource,
    createScreenCastPluginManager
} = require('../screenCastPluginFlow.cjs');
const {
    resolveScreenCastPluginDir,
    readInstalledScreenCastPlugin
} = require('../../shared/screenCastPluginPaths.cjs');
const ScreenCastService = require('../../backend/services/screenCast');

function makeTempDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function createFakeFfmpegSource(root) {
    const dir = path.join(root, 'desktop', 'resources', 'ffmpeg');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ffmpeg.exe'), Buffer.alloc(1024 * 64, 0x41));
    fs.writeFileSync(path.join(dir, 'avcodec-61.dll'), Buffer.alloc(1024 * 32, 0x42));
    fs.writeFileSync(path.join(dir, 'FFMPEG_METADATA.json'), JSON.stringify({ version: '8.1-test' }), 'utf8');
    fs.writeFileSync(path.join(dir, 'LICENSE.txt'), 'LGPL fixture', 'utf8');
    return dir;
}

async function waitForTerminal(manager, operationId, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const status = manager.getStatus(operationId);
        if (status && ['completed', 'failed'].includes(status.state)) return status;
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('operation timed out');
}

test('screen-cast plugin manager discovers local offline source, installs atomically, reports summary, and uninstalls cleanly', async t => {
    const projectRoot = makeTempDir(t, 'sc-plugin-src-');
    const userDataDir = makeTempDir(t, 'sc-plugin-user-');
    createFakeFfmpegSource(projectRoot);

    const found = findLocalScreenCastSource({ isPackaged: false, projectRoot, platform: 'win32' });
    assert.equal(found?.kind, 'directory');
    assert.equal(found?.version, '8.1-test');
    assert.equal(found?.files.length, 4);

    const events = [];
    const manager = createScreenCastPluginManager({
        resolveContext: () => ({ isPackaged: false, projectRoot, userDataDir }),
        onChanged: event => events.push(event),
        platform: 'win32'
    });

    const before = manager.getSummary();
    assert.equal(before.installed, false);
    assert.equal(before.sourceAvailable, true);
    assert.equal(before.sourceVersion, '8.1-test');
    assert.equal(before.requiresAdmin, false);

    const installStart = manager.start();
    assert.equal(installStart.accepted, true);
    assert.match(installStart.operationId, /^[a-f0-9]{32}$/);
    const installDone = await waitForTerminal(manager, installStart.operationId);
    assert.equal(installDone.state, 'completed');
    assert.equal(installDone.progress, 100);
    assert.deepEqual(events, ['installed']);

    const pluginDir = resolveScreenCastPluginDir({ userDataDir });
    const installed = readInstalledScreenCastPlugin(pluginDir, { platform: 'win32' });
    assert.equal(installed.installed, true);
    assert.equal(installed.version, '8.1-test');
    assert.ok(fs.existsSync(installed.ffmpegPath));
    assert.ok(fs.existsSync(path.join(pluginDir, 'avcodec-61.dll')));

    const afterInstall = manager.getSummary();
    assert.equal(afterInstall.installed, true);
    assert.ok(afterInstall.sizeBytes >= 1024 * 96);

    const uninstallStart = manager.startUninstall();
    const uninstallDone = await waitForTerminal(manager, uninstallStart.operationId);
    assert.equal(uninstallDone.state, 'completed');
    assert.deepEqual(events, ['installed', 'uninstalled']);
    assert.equal(fs.existsSync(pluginDir), false);
    assert.equal(manager.getSummary().installed, false);
});

test('screen-cast plugin install rejects missing local package and uninstall rejects when not installed', t => {
    const emptyProject = makeTempDir(t, 'sc-plugin-empty-');
    const userDataDir = makeTempDir(t, 'sc-plugin-user-empty-');
    const manager = createScreenCastPluginManager({
        resolveContext: () => ({ isPackaged: false, projectRoot: emptyProject, userDataDir }),
        platform: 'win32'
    });

    assert.throws(() => manager.start(), err => err.code === SCREEN_CAST_ERROR_CODES.NOT_FOUND);
    assert.throws(() => manager.startUninstall(), err => err.code === SCREEN_CAST_ERROR_CODES.NOT_INSTALLED);
});

test('ScreenCastService in plugin mode ignores un-installed repo ffmpeg and clears state immediately after uninstall', async t => {
    const userDataDir = makeTempDir(t, 'sc-service-plugin-');
    const pluginDir = resolveScreenCastPluginDir({ userDataDir });
    const prevMode = process.env.SCREEN_CAST_PLUGIN_MODE;
    const prevDir = process.env.SCREEN_CAST_PLUGIN_DIR;
    t.after(() => {
        if (prevMode === undefined) delete process.env.SCREEN_CAST_PLUGIN_MODE; else process.env.SCREEN_CAST_PLUGIN_MODE = prevMode;
        if (prevDir === undefined) delete process.env.SCREEN_CAST_PLUGIN_DIR; else process.env.SCREEN_CAST_PLUGIN_DIR = prevDir;
    });
    process.env.SCREEN_CAST_PLUGIN_MODE = '1';
    process.env.SCREEN_CAST_PLUGIN_DIR = pluginDir;

    const service = new ScreenCastService({ port: 0 });
    const missingPath = await service.resolveFfmpeg({ force: true });
    assert.equal(missingPath, '');
    assert.equal(service.status().pluginMode, true);
    assert.equal(service.status().pluginInstalled, false);
    assert.equal(service.status().ffmpegAvailable, false);
    assert.match(service.status().ffmpegError, /投屏插件未安装.*FFmpeg/);

    // Simulate a previously probed path that gets deleted upon uninstall
    service.ffmpegPath = path.join(pluginDir, 'ffmpeg.exe');
    service.ffmpegChecked = true;
    service.ffmpegCheckedAt = Date.now();
    const afterRemove = await service.resolveFfmpeg();
    assert.equal(afterRemove, '');
    assert.equal(service.status().ffmpegAvailable, false);
});
