'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    queryWindowsCollectorServiceState,
    reconcileUninstalledCollectorDeployment
} = require('../collectorPluginPresence.cjs');

test('queryWindowsCollectorServiceState distinguishes absent (1060), running, starting, stopped, and unknown cleanly', () => {
    assert.equal(queryWindowsCollectorServiceState({
        platform: 'win32',
        runCommand: () => ({ status: 1060, stdout: '[SC] EnumQueryServicesStatus:OpenService FAILED 1060:', stderr: '' })
    }), 'absent');
    assert.equal(queryWindowsCollectorServiceState({
        platform: 'win32',
        runCommand: () => ({ status: 0, stdout: 'STATE : 4 RUNNING', stderr: '' })
    }), 'running');
    assert.equal(queryWindowsCollectorServiceState({
        platform: 'win32',
        runCommand: () => ({ status: 0, stdout: 'STATE : 2 START_PENDING', stderr: '' })
    }), 'starting');
    assert.equal(queryWindowsCollectorServiceState({
        platform: 'win32',
        runCommand: () => ({ status: 0, stdout: 'STATE : 1 STOPPED', stderr: '' })
    }), 'stopped');
    assert.equal(queryWindowsCollectorServiceState({
        platform: 'win32',
        runCommand: () => ({ error: new Error('spawn failed') })
    }), 'unknown');
    assert.equal(queryWindowsCollectorServiceState({ platform: 'linux' }), 'unknown');
});

test('uninstalled local collector plugin falls back to standalone display mode without blocking startup', () => {
    const client = { mode: 'client', backendOrigin: 'http://127.0.0.1:3001' };
    const result = reconcileUninstalledCollectorDeployment(client, {
        startupPolicy: { installedLocalCollector: true, timeoutMs: 300000, hardBudget: true },
        serviceState: 'absent'
    });
    assert.equal(result.switchedToDisplay, true);
    assert.deepEqual(result.deployment, { mode: 'display' });
});

test('installed (running/starting/stopped) local collector or remote client never silently switches to display mode', () => {
    const localClient = { mode: 'client', backendOrigin: 'http://127.0.0.1:3001' };
    for (const serviceState of ['running', 'starting', 'stopped', 'unknown']) {
        const result = reconcileUninstalledCollectorDeployment(localClient, {
            startupPolicy: { installedLocalCollector: true, timeoutMs: 300000, hardBudget: true },
            serviceState
        });
        assert.equal(result.switchedToDisplay, false, serviceState);
        assert.deepEqual(result.deployment, localClient);
    }

    const remoteClient = { mode: 'client', backendOrigin: 'http://192.168.1.50:3001' };
    const remoteResult = reconcileUninstalledCollectorDeployment(remoteClient, {
        startupPolicy: { installedLocalCollector: false, timeoutMs: 15000, hardBudget: false },
        serviceState: 'absent'
    });
    assert.equal(remoteResult.switchedToDisplay, false);
    assert.deepEqual(remoteResult.deployment, remoteClient);
});
