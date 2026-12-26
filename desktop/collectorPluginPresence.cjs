'use strict';

const { spawnSync } = require('node:child_process');

const COLLECTOR_SERVICE_NAME = 'HeatTreatmentCollector';

function queryWindowsCollectorServiceState({
    serviceName = COLLECTOR_SERVICE_NAME,
    platform = process.platform,
    runCommand = spawnSync
} = {}) {
    if (platform !== 'win32') return 'unknown';
    try {
        const result = runCommand('sc.exe', ['query', serviceName], {
            windowsHide: true,
            encoding: 'utf8',
            timeout: 3000
        });
        if (result?.error) return 'unknown';
        const output = `${result?.stdout || ''}\n${result?.stderr || ''}`;
        if (result?.status === 1060 || /FAILED\s+1060\b|does not exist as an installed service|指定的服务未安装/i.test(output)) {
            return 'absent';
        }
        if (/STATE\s*:\s*4\s+RUNNING/i.test(output)) return 'running';
        if (/STATE\s*:\s*2\s+START_PENDING/i.test(output)) return 'starting';
        if (/STATE\s*:\s*(?:1\s+STOPPED|3\s+STOP_PENDING)/i.test(output)) return 'stopped';
        return 'unknown';
    } catch {
        return 'unknown';
    }
}

// The collector is an optional plugin: if a local loopback client record points
// at this machine's collector service, and Windows explicitly confirms the
// service is NOT installed (1060), launch directly in standalone display mode
// instead of blocking startup for 5 minutes waiting for an uninstalled plugin.
// Never fail over a remote collector or an installed-but-stopped local service.
function reconcileUninstalledCollectorDeployment(deployment, { startupPolicy = null, serviceState = 'unknown' } = {}) {
    if (deployment?.mode === 'client'
        && startupPolicy?.installedLocalCollector === true
        && serviceState === 'absent') {
        return {
            deployment: { mode: 'display' },
            switchedToDisplay: true,
            reason: 'collector_plugin_not_installed'
        };
    }
    return {
        deployment,
        switchedToDisplay: false,
        reason: ''
    };
}

module.exports = {
    COLLECTOR_SERVICE_NAME,
    queryWindowsCollectorServiceState,
    reconcileUninstalledCollectorDeployment
};
