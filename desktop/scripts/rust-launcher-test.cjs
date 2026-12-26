'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const desktopDir = path.resolve(__dirname, '..');
const rootDir = path.resolve(desktopDir, '..');

test('desktop/supervisor.cjs has zero Electron dependency and references only existing desktop modules', () => {
    const supervisorPath = path.join(desktopDir, 'supervisor.cjs');
    const source = fs.readFileSync(supervisorPath, 'utf8');
    assert.doesNotMatch(source, /require\(['"]electron['"]\)/, 'Rust launcher supervisor must never depend on Electron');
    const localRequires = [...source.matchAll(/require\(['"](\.\/[^'"]+)['"]\)/g)].map(m => m[1]);
    assert.ok(localRequires.length >= 8);
    for (const rel of localRequires) {
        const resolved = path.join(desktopDir, rel);
        assert.ok(fs.existsSync(resolved), `missing supervisor module: ${rel}`);
    }
    assert.match(source, /scheduleBackendRestart/);
    assert.match(source, /syncAutoStartOnce/);
    assert.match(source, /ensureExtensionPluginsController\(\)\.handleRequest/);
    assert.match(source, /showCollectorCenter/);
    assert.match(source, /showDeploymentWindow/);
    assert.match(source, /handleDeploymentUiRequest/);
    assert.match(source, /createServiceControl/);
});

test('desktop-launcher-rs preserves exact original tray menu items and standalone deployment host', () => {
    const rsDir = path.join(rootDir, 'desktop-launcher-rs');
    const cargo = fs.readFileSync(path.join(rsDir, 'Cargo.toml'), 'utf8');
    assert.match(cargo, /HeatTreatmentDigitalTwinLauncher/);
    const job = fs.readFileSync(path.join(rsDir, 'src', 'job_object.rs'), 'utf8');
    assert.match(job, /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/);
    const win32 = fs.readFileSync(path.join(rsDir, 'src', 'win32_util.rs'), 'utf8');
    assert.match(win32, /CreateMutexW/);
    assert.match(win32, /SetThreadExecutionState/);
    assert.match(win32, /MessageBoxW/);
    const tray = fs.readFileSync(path.join(rsDir, 'src', 'tray.rs'), 'utf8');
    assert.match(tray, /Shell_NotifyIconW/);
    assert.match(tray, /"打开软件"/);
    assert.match(tray, /"采集运行中心…"/);
    assert.match(tray, /"部署与连接…"/);
    assert.match(tray, /"退出"/);
    const startup = fs.readFileSync(path.join(rsDir, 'src', 'startup_window.rs'), 'utf8');
    assert.match(startup, /ErrorButtonHit/);
    assert.match(startup, /重试启动/);
    const standaloneForm = path.join(rootDir, 'native-admin-host', 'StandaloneWebViewForm.cs');
    assert.ok(fs.existsSync(standaloneForm), 'StandaloneWebViewForm.cs must exist for deployment window');
});
