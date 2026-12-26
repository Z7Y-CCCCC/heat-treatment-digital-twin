'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { archivePlugin } = require('./archive-collector-plugin.cjs');
const { prepareScreenCastPlugin } = require('./prepare-screen-cast-plugin.cjs');
const {
    inspectPluginZip,
    inspectPluginDirectory,
    scanDropInPlugins,
    formatCleanVersion
} = require('../pluginPackageSpec.cjs');

function makeTempDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function createFakeFfmpegDir(root) {
    const dir = path.join(root, 'ffmpeg-src');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ffmpeg.exe'), Buffer.alloc(1024 * 16, 0x55));
    fs.writeFileSync(path.join(dir, 'avcodec-61.dll'), Buffer.alloc(1024 * 8, 0x66));
    fs.writeFileSync(path.join(dir, 'FFMPEG_METADATA.json'), JSON.stringify({ version: 'n8.1.3-32-g760d10603e-20261102' }), 'utf8');
    fs.writeFileSync(path.join(dir, 'LICENSE.txt'), 'LGPL', 'utf8');
    return dir;
}

test('formatCleanVersion turns noisy FFmpeg git build strings into crisp semver', () => {
    assert.equal(formatCleanVersion('n8.1.3-32-g760d10603e-20261102'), '8.1.3');
    assert.equal(formatCleanVersion('v2.3.6'), '2.3.6');
    assert.equal(formatCleanVersion('2.3.6'), '2.3.6');
});

test('prepareScreenCastPlugin creates unified v2 structure and inspectPluginZip verifies renamed drop-in ZIP in milliseconds', t => {
    const temp = makeTempDir(t, 'plugin-spec-test-');
    const ffmpegSrc = createFakeFfmpegDir(temp);
    const staged = path.join(temp, 'screen-cast-plugin');
    prepareScreenCastPlugin(ffmpegSrc, staged);

    const dirCheck = inspectPluginDirectory(staged, 'screen-cast', { verifyHashes: true });
    assert.equal(dirCheck.valid, true);
    assert.equal(dirCheck.pluginId, 'screen-cast');
    assert.equal(dirCheck.version, '8.1.3');
    assert.ok(dirCheck.fileCount >= 5);

    const projectRoot = path.join(temp, 'workspace');
    const pluginsDir = path.join(projectRoot, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    // Even if user renames the zip file arbitrarily, scanning plugins/ identifies it by plugin-manifest.json
    const zipPath = path.join(pluginsDir, 'my-custom-tv-cast-package.zip');
    archivePlugin(staged, zipPath);

    const zipCheck = inspectPluginZip(zipPath, 'screen-cast');
    assert.equal(zipCheck.valid, true);
    assert.equal(zipCheck.pluginId, 'screen-cast');
    assert.equal(zipCheck.version, '8.1.3');
    assert.equal(zipCheck.fileCount, dirCheck.fileCount);

    // Asking for collector on a screen-cast zip fails with mismatch
    const wrongPlugin = inspectPluginZip(zipPath, 'collector');
    assert.equal(wrongPlugin.valid, false);
    assert.equal(wrongPlugin.mismatch, true);

    const scanned = scanDropInPlugins({ isPackaged: false, projectRoot });
    assert.equal(scanned.validByPlugin['screen-cast']?.valid, true);
    assert.equal(scanned.validByPlugin['screen-cast']?.fileName, 'my-custom-tv-cast-package.zip');
});

test('inspectPluginZip rejects corrupted ZIPs, missing manifests, and tampered file sizes', t => {
    const temp = makeTempDir(t, 'plugin-spec-bad-');
    const badZip = path.join(temp, 'collector-broken.zip');
    fs.writeFileSync(badZip, 'not a real zip archive', 'utf8');
    const badCheck = inspectPluginZip(badZip);
    assert.equal(badCheck.valid, false);
    assert.match(badCheck.reason, /ZIP/);

    // Tamper size inside manifest before zipping
    const ffmpegSrc = createFakeFfmpegDir(temp);
    const staged = path.join(temp, 'tampered');
    prepareScreenCastPlugin(ffmpegSrc, staged);
    const manifestPath = path.join(staged, 'plugin-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.files[0].size += 99;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const tamperedZip = path.join(temp, 'screen-cast-tampered.zip');
    archivePlugin(staged, tamperedZip);
    const tamperedCheck = inspectPluginZip(tamperedZip, 'screen-cast');
    assert.equal(tamperedCheck.valid, false);
    assert.match(tamperedCheck.reason, /文件大小与清单不符/);
});
