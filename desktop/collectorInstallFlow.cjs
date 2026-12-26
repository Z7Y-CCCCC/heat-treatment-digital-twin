'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { scanDropInPlugins } = require('./pluginPackageSpec.cjs');

const INSTALL_ERROR_CODES = Object.freeze({
    NOT_FOUND: 'COLLECTOR_PACKAGE_NOT_FOUND',
    INVALID_SOURCE: 'COLLECTOR_INSTALL_INVALID_SOURCE',
    CANCELLED: 'COLLECTOR_INSTALL_CANCELLED',
    NOT_INSTALLED: 'COLLECTOR_NOT_INSTALLED',
    FAILED: 'COLLECTOR_INSTALL_FAILED',
    UNINSTALL_FAILED: 'COLLECTOR_UNINSTALL_FAILED',
    BUSY: 'BUSY'
});

function createInstallError(code, message) {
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

function validateCollectorPluginDir(dirPath) {
    const root = path.resolve(String(dirPath || ''));
    if (!isRealDirectory(root)) {
        throw createInstallError(INSTALL_ERROR_CODES.INVALID_SOURCE, '采集插件目录不存在或包含符号链接');
    }
    const manifestPath = path.join(root, 'plugin-manifest.json');
    const installScriptPath = path.join(root, 'Install-CollectorPlugin.ps1');
    if (!isRealFile(manifestPath) || !isRealFile(installScriptPath)) {
        throw createInstallError(INSTALL_ERROR_CODES.INVALID_SOURCE, '采集插件目录缺少清单或安装脚本');
    }
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
        throw createInstallError(INSTALL_ERROR_CODES.INVALID_SOURCE, '采集插件清单格式无效');
    }
    if (manifest?.product !== 'collector-plugin' || !Array.isArray(manifest.files) || manifest.files.length < 10) {
        throw createInstallError(INSTALL_ERROR_CODES.INVALID_SOURCE, '采集插件清单内容不完整');
    }
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    for (const entry of manifest.files) {
        const rel = String(entry?.path || '');
        if (!rel || rel.includes('..') || /[:\\]/.test(rel)) {
            throw createInstallError(INSTALL_ERROR_CODES.INVALID_SOURCE, '采集插件清单包含非法路径');
        }
        const resolved = path.resolve(root, rel);
        if (!resolved.toLowerCase().startsWith(prefix.toLowerCase())) {
            throw createInstallError(INSTALL_ERROR_CODES.INVALID_SOURCE, '采集插件清单路径越界');
        }
        if (!isRealFile(resolved)) {
            throw createInstallError(INSTALL_ERROR_CODES.INVALID_SOURCE, `采集插件文件缺失：${rel}`);
        }
    }
    return {
        kind: 'directory',
        pluginDir: root,
        installScriptPath,
        version: String(manifest.version || '')
    };
}

function listCandidateLocations({
    isPackaged = false,
    execPath = process.execPath,
    projectRoot = '',
    programFiles = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files'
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
        pushUnique('directory', path.join(installDir, 'collector-plugin'));
        pushUnique('directory', path.join(installDir, 'collector-runtime'));
        pushUnique('directory', path.join(parentDir, 'collector-plugin'));
        pushUnique('zip', path.join(installDir, 'collector-plugin.zip'));
        pushUnique('zip', path.join(parentDir, 'collector-plugin.zip'));
        try {
            if (isRealDirectory(installDir)) {
                const entries = fs.readdirSync(installDir, { withFileTypes: true })
                    .filter(entry => entry.isFile() && /\.zip$/i.test(entry.name) && /(collector|采集插件)/i.test(entry.name))
                    .map(entry => entry.name)
                    .sort((a, b) => a.localeCompare(b));
                for (const name of entries) pushUnique('zip', path.join(installDir, name));
            }
        } catch { /* ignore */ }
    } else if (projectRoot) {
        const root = path.resolve(projectRoot);
        pushUnique('directory', path.join(root, 'collector-runtime'));
        pushUnique('directory', path.join(root, 'collector-plugin'));
        pushUnique('zip', path.join(root, 'collector-plugin.zip'));
        const packagesDir = path.join(root, '安装包');
        try {
            if (isRealDirectory(packagesDir)) {
                const entries = fs.readdirSync(packagesDir, { withFileTypes: true })
                    .filter(entry => entry.isFile() && /\.zip$/i.test(entry.name) && /(collector|采集插件)/i.test(entry.name))
                    .map(entry => entry.name)
                    .sort((a, b) => b.localeCompare(a));
                for (const name of entries) pushUnique('zip', path.join(packagesDir, name));
            }
        } catch { /* ignore */ }
    }
    return candidates;
}

function findLocalCollectorSource(options = {}) {
    // 优先检查统一 plugins 目录（支持任意文件名 .zip 与标准文件夹，毫秒级清单格式校验）
    const scanned = scanDropInPlugins(options);
    const dropInValid = scanned.validByPlugin?.collector;
    if (dropInValid) {
        if (dropInValid.kind === 'zip') {
            return {
                kind: 'zip',
                zipPath: dropInValid.path,
                version: dropInValid.version,
                fileName: dropInValid.fileName,
                fileCount: dropInValid.fileCount,
                sizeBytes: dropInValid.sizeBytes,
                archiveBytes: dropInValid.archiveBytes,
                verifiedSpec: true
            };
        }
        return {
            kind: 'directory',
            pluginDir: dropInValid.path,
            installScriptPath: path.join(dropInValid.path, 'Install-CollectorPlugin.ps1'),
            version: dropInValid.version,
            fileName: dropInValid.fileName,
            fileCount: dropInValid.fileCount,
            sizeBytes: dropInValid.sizeBytes,
            verifiedSpec: true
        };
    }

    const candidates = listCandidateLocations(options);
    let sawInvalidCandidate = scanned.errorByPlugin?.collector
        ? createInstallError(INSTALL_ERROR_CODES.INVALID_SOURCE, scanned.errorByPlugin.collector.reason)
        : null;
    for (const candidate of candidates) {
        if (candidate.kind === 'directory') {
            if (!isRealDirectory(candidate.path)) continue;
            if (!isRealFile(path.join(candidate.path, 'plugin-manifest.json'))
                && !isRealFile(path.join(candidate.path, 'Install-CollectorPlugin.ps1'))) {
                continue;
            }
            try {
                return validateCollectorPluginDir(candidate.path);
            } catch (error) {
                sawInvalidCandidate = error;
            }
        } else if (candidate.kind === 'zip') {
            if (!isRealFile(candidate.path)) continue;
            return { kind: 'zip', zipPath: candidate.path };
        }
    }
    if (sawInvalidCandidate) throw sawInvalidCandidate;
    return null;
}

function extractZipToStage(zipPath, stagingDir, { runCommand = spawnSync } = {}) {
    fs.mkdirSync(stagingDir, { recursive: true });
    const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($env:DT_COLLECTOR_ZIP_PATH)
try {
    $dest = [IO.Path]::GetFullPath($env:DT_COLLECTOR_STAGE_DIR).TrimEnd('\\') + '\\'
    foreach ($entry in $zip.Entries) {
        $rel = $entry.FullName.Replace('/', '\\')
        if ($rel.EndsWith('\\')) { continue }
        if ($rel.Contains('..') -or [IO.Path]::IsPathRooted($rel)) { throw "非法压缩包路径：$rel" }
        $target = [IO.Path]::GetFullPath((Join-Path $dest $rel))
        if (-not $target.StartsWith($dest, [StringComparison]::OrdinalIgnoreCase)) { throw "压缩包路径越界：$rel" }
        $parent = Split-Path -Parent $target
        if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true)
    }
} finally {
    $zip.Dispose()
}
`;
    const result = runCommand(
        path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(psScript, 'utf16le').toString('base64')],
        {
            windowsHide: true,
            encoding: 'utf8',
            timeout: 180000,
            env: {
                ...process.env,
                DT_COLLECTOR_ZIP_PATH: zipPath,
                DT_COLLECTOR_STAGE_DIR: stagingDir
            }
        }
    );
    if (result.error || result.status !== 0) {
        throw createInstallError(INSTALL_ERROR_CODES.INVALID_SOURCE, '采集插件压缩包解压或校验失败');
    }
    if (isRealFile(path.join(stagingDir, 'plugin-manifest.json'))) {
        return validateCollectorPluginDir(stagingDir);
    }
    const children = fs.readdirSync(stagingDir, { withFileTypes: true }).filter(e => e.isDirectory());
    if (children.length === 1) {
        return validateCollectorPluginDir(path.join(stagingDir, children[0].name));
    }
    throw createInstallError(INSTALL_ERROR_CODES.INVALID_SOURCE, '采集插件压缩包中缺少 plugin-manifest.json');
}

function readInstalledCollectorOrigin(programData = process.env.ProgramData || 'C:\\ProgramData') {
    const configPath = path.join(programData, 'HeatTreatmentDigitalTwin', 'collector-service.json');
    try {
        if (fs.existsSync(configPath)) {
            const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
            if (typeof parsed?.backendOrigin === 'string' && /^http:\/\/127\.0\.0\.1:\d+$/i.test(parsed.backendOrigin)) {
                return parsed.backendOrigin;
            }
        }
    } catch { /* fallback below */ }
    return 'http://127.0.0.1:3001';
}

function readInstalledCollectorDataRoot(programData = process.env.ProgramData || 'C:\\ProgramData') {
    const base = path.join(programData, 'HeatTreatmentDigitalTwin');
    const configPath = path.join(base, 'collector-service.json');
    try {
        if (fs.existsSync(configPath)) {
            const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
            if (typeof parsed?.root === 'string' && path.isAbsolute(parsed.root)) {
                return parsed.root;
            }
        }
    } catch { /* fallback below */ }
    return path.join(base, 'collector');
}

function hasExistingMachineCollectorData(programData = process.env.ProgramData || 'C:\\ProgramData') {
    const base = path.join(programData, 'HeatTreatmentDigitalTwin');
    if (fs.existsSync(path.join(base, 'collector-service.json'))) return true;
    const dataDir = path.join(base, 'collector', 'data');
    try {
        return fs.existsSync(dataDir) && fs.readdirSync(dataDir).length > 0;
    } catch {
        return false;
    }
}

function inferLiveInstallPhase({ output = '', serviceHostLogPath = '', startedAt = 0, elapsedSec = 0 }) {
    let hostLogTail = '';
    try {
        if (serviceHostLogPath && fs.existsSync(serviceHostLogPath)) {
            const stat = fs.statSync(serviceHostLogPath);
            if (stat.mtimeMs >= startedAt - 2000) {
                const raw = fs.readFileSync(serviceHostLogPath, 'utf8');
                hostLogTail = raw.slice(-1500);
            }
        }
    } catch { /* ignore */ }

    const elapsedTag = elapsedSec > 0 ? `（已用 ${elapsedSec} 秒）` : '';
    if (/Collector ready/i.test(hostLogTail)) {
        return { progress: 92, stage: `正在完成插件收尾${elapsedTag}` };
    }
    if (/Preparing backend dependencies/i.test(hostLogTail)) {
        const p = Math.min(86, 62 + Math.floor(elapsedSec / 3));
        return { progress: p, stage: `首次安装正在解压运行依赖包，约需 1 分钟${elapsedTag}` };
    }
    if (/StartPending|等待 Running/i.test(output)) {
        const p = Math.min(84, 58 + Math.floor(elapsedSec / 4));
        return { progress: p, stage: `正在初始化采集插件运行环境${elapsedTag}` };
    }
    if (/Windows ACL|已处理的文件|服务注册|New-Service|正在注册并启动采集服务/i.test(output)) {
        return { progress: 52, stage: `正在配置权限与注册插件${elapsedTag}` };
    }
    if (/VCRedist|RuntimePrerequisites/i.test(output)) {
        return { progress: 44, stage: `正在检查运行库环境${elapsedTag}` };
    }
    if (/正在校验并复制采集插件文件|正在核对已准备的采集插件文件/i.test(output) || (elapsedSec >= 6 && output.trim().length > 0)) {
        return { progress: Math.min(40, 28 + Math.floor(elapsedSec / 2)), stage: `正在校验并复制插件文件${elapsedTag}` };
    }
    return { progress: 22, stage: `等待管理员权限确认并准备安装${elapsedTag}` };
}

function defaultRunInstallerProcess({ pluginDir, userDataDir, logPath, programData, onChild, onProgress, startedAt }) {
    return new Promise((resolve, reject) => {
        const powershellExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const installScript = path.join(pluginDir, 'Install-CollectorPlugin.ps1');
        const args = [
            '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
            '-File', installScript,
            '-AllowRunningDisplay'
        ];
        const hasMachineData = hasExistingMachineCollectorData(programData);
        const userDbConfig = userDataDir ? path.join(userDataDir, 'data', 'database-config.json') : '';
        if (!hasMachineData && userDbConfig && fs.existsSync(userDbConfig)) {
            args.push('-ImportDataDirectory', userDataDir);
        } else {
            args.push('-SkipUserDataImport');
        }

        const emitPhase = () => {
            const elapsedSec = Math.max(0, Math.floor((Date.now() - (startedAt || Date.now())) / 1000));
            const serviceHostLogPath = path.join(readInstalledCollectorDataRoot(programData), 'logs', 'service-host.log');
            onProgress?.(inferLiveInstallPhase({ output, serviceHostLogPath, startedAt: startedAt || Date.now(), elapsedSec }));
        };
        const child = spawn(powershellExe, args, {
            cwd: pluginDir,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        onChild?.(child);
        let output = '';
        const phaseTimer = setInterval(emitPhase, 1000);
        phaseTimer.unref?.();

        const append = chunk => {
            const text = chunk.toString('utf8');
            if (output.length < 65536) output += text.slice(0, 65536 - output.length);
            if (logPath) {
                try {
                    fs.mkdirSync(path.dirname(logPath), { recursive: true });
                    fs.appendFileSync(logPath, text, 'utf8');
                } catch { /* ignore */ }
            }
            emitPhase();
        };
        child.stdout?.on('data', append);
        child.stderr?.on('data', append);
        child.once('error', error => {
            clearInterval(phaseTimer);
            reject(createInstallError(INSTALL_ERROR_CODES.FAILED, error.message));
        });
        child.once('exit', (code, signal) => {
            clearInterval(phaseTimer);
            if (code === 0) {
                resolve({ code: 0 });
                return;
            }
            const canceled = Boolean(signal) || /1223|canceled by the user|已被用户取消|操作已取消/i.test(output);
            reject(createInstallError(
                canceled ? INSTALL_ERROR_CODES.CANCELLED : INSTALL_ERROR_CODES.FAILED,
                canceled ? '已取消安装采集插件' : `采集插件安装未完成（退出码 ${code ?? 'unknown'}）`
            ));
        });
    });
}

function defaultRunUninstallerProcess({ programFiles, programData, removeLocalConfig = false, logPath, onChild, onProgress }) {
    return new Promise((resolve, reject) => {
        const powershellExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const installRoot = path.join(programFiles || process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files', 'HeatTreatmentCollectorPlugin');
        const machineDataRoot = path.join(programData || process.env.ProgramData || 'C:\\ProgramData', 'HeatTreatmentDigitalTwin');

        // Run elevated PowerShell to stop/delete the Windows service and remove
        // the plugin program directory. By default (removeLocalConfig=false),
        // BOTH all site data AND collector-service.json are preserved so
        // reinstalling later reconnects to original site data. When the user
        // explicitly opts into cleaning local collector service config/cache,
        // only collector-service.json and ProgramData\HeatTreatmentDigitalTwin\collector
        // are removed after the service stops.
        const removeLocalDataBlock = removeLocalConfig ? `
$machineRoot = '${machineDataRoot.replace(/'/g, "''")}'
$cfgFile = Join-Path $machineRoot 'collector-service.json'
if (Test-Path -LiteralPath $cfgFile) {
    Remove-Item -LiteralPath $cfgFile -Force -ErrorAction SilentlyContinue
}
$collectorDataDir = Join-Path $machineRoot 'collector'
if (Test-Path -LiteralPath $collectorDataDir) {
    $fullData = [IO.Path]::GetFullPath($collectorDataDir).TrimEnd('\\')
    if ($fullData.EndsWith('HeatTreatmentDigitalTwin\\collector', [StringComparison]::OrdinalIgnoreCase)) {
        Remove-Item -LiteralPath $fullData -Recurse -Force -ErrorAction SilentlyContinue
    }
}
` : '';
        const innerScript = `
$ErrorActionPreference = 'Stop'
$installRoot = $env:DT_UNINSTALL_ROOT
$serviceName = 'HeatTreatmentCollector'
$svc = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($svc) {
    if ($svc.Status -ne 'Stopped') {
        Stop-Service -Name $serviceName -Force -ErrorAction SilentlyContinue
        $deadline = (Get-Date).AddSeconds(45)
        while ((Get-Date) -lt $deadline) {
            $svc.Refresh()
            if ($svc.Status -eq 'Stopped') { break }
            Start-Sleep -Milliseconds 150
        }
    }
    & "$env:SystemRoot\\System32\\sc.exe" delete $serviceName | Out-Null
}
if ($installRoot -and (Test-Path -LiteralPath $installRoot)) {
    $full = [IO.Path]::GetFullPath($installRoot).TrimEnd('\\')
    $rootDrive = [IO.Path]::GetPathRoot($full).TrimEnd('\\')
    if ($full -ne $rootDrive -and $full.EndsWith('HeatTreatmentCollectorPlugin', [StringComparison]::OrdinalIgnoreCase)) {
        $removing = $full + '.removing-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
        try {
            Move-Item -LiteralPath $full -Destination $removing -Force
            Start-Process -FilePath "$env:SystemRoot\\System32\\cmd.exe" -WindowStyle Hidden -ArgumentList @('/d','/c','rmdir','/s','/q',('"' + $removing + '"')) | Out-Null
        } catch {
            Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
${removeLocalDataBlock}
Write-Output 'COLLECTOR_UNINSTALLED'
`;
        const elevatedWrapper = `
$ErrorActionPreference = 'Stop'
$encoded = $env:DT_UNINSTALL_INNER
$proc = Start-Process -FilePath "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList @('-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',$encoded)
if (-not $proc -or $proc.ExitCode -ne 0) {
    exit $(if ($proc) { $proc.ExitCode } else { 1 })
}
`;
        // Embed paths directly into the elevated inner script because RunAs does not inherit custom env vars reliably.
        const resolvedInner = innerScript
            .replace('$env:DT_UNINSTALL_ROOT', `'${installRoot.replace(/'/g, "''")}'`);
        const innerEncoded = Buffer.from(resolvedInner, 'utf16le').toString('base64');
        const outerEncoded = Buffer.from(elevatedWrapper, 'utf16le').toString('base64');

        onProgress?.({ progress: 35, stage: '等待管理员权限确认并移除采集插件…' });
        const child = spawn(powershellExe, [
            '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
            '-EncodedCommand', outerEncoded
        ], {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, DT_UNINSTALL_INNER: innerEncoded }
        });
        onChild?.(child);
        let output = '';
        const append = chunk => {
            const text = chunk.toString('utf8');
            if (output.length < 32768) output += text.slice(0, 32768 - output.length);
            if (logPath) {
                try {
                    fs.mkdirSync(path.dirname(logPath), { recursive: true });
                    fs.appendFileSync(logPath, text, 'utf8');
                } catch { /* ignore */ }
            }
        };
        child.stdout?.on('data', append);
        child.stderr?.on('data', append);
        child.once('error', error => reject(createInstallError(INSTALL_ERROR_CODES.UNINSTALL_FAILED, error.message)));
        child.once('exit', (code, signal) => {
            if (code === 0) {
                resolve({ code: 0 });
                return;
            }
            const canceled = Boolean(signal) || /1223|canceled by the user|已被用户取消|操作已取消/i.test(output);
            reject(createInstallError(
                canceled ? INSTALL_ERROR_CODES.CANCELLED : INSTALL_ERROR_CODES.UNINSTALL_FAILED,
                canceled ? '已取消卸载采集插件' : `卸载采集插件未完成（退出码 ${code ?? 'unknown'}）`
            ));
        });
    });
}

function defaultWaitForCollectorHealth(origin, { timeoutMs = 120000, onTick = () => {}, isCancelled = () => false } = {}) {
    const deadline = Date.now() + timeoutMs;
    const probe = () => new Promise(resolve => {
        const req = http.get(`${origin}/api/health`, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { if (body.length < 262144) body += chunk; });
            res.on('end', () => {
                try {
                    const data = JSON.parse(body);
                    const ok = res.statusCode === 200
                        && data?.status === 'ok'
                        && data?.db?.connected === true
                        && data?.runtime?.role === 'collector'
                        && data?.runtime?.owner === 'windows-service'
                        && data?.runtime?.serviceName === 'HeatTreatmentCollector';
                    resolve(ok);
                } catch {
                    resolve(false);
                }
            });
        });
        req.setTimeout(2500, () => { req.destroy(); resolve(false); });
        req.on('error', () => resolve(false));
    });

    return (async () => {
        let attempts = 0;
        while (Date.now() < deadline) {
            if (isCancelled()) throw createInstallError(INSTALL_ERROR_CODES.CANCELLED, '已取消安装采集插件');
            if (await probe()) return true;
            attempts += 1;
            onTick(attempts);
            await new Promise(r => setTimeout(r, 200));
        }
        throw createInstallError(INSTALL_ERROR_CODES.FAILED, '采集插件初始化超时，请查看安装日志');
    })();
}

function terminateChildProcess(child) {
    if (!child || child.exitCode !== null || child.killed) return;
    try {
        if (process.platform === 'win32' && child.pid) {
            spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
        } else {
            child.kill('SIGTERM');
        }
    } catch {
        try { child.kill(); } catch { /* ignore */ }
    }
}

function createCollectorInstallManager({
    resolveContext,
    pauseDisplayBackend = async () => {},
    resumeDisplayBackend = async () => {},
    switchGatewayToCollector = async () => {},
    switchGatewayToDisplay = async () => {},
    runInstallerProcess = defaultRunInstallerProcess,
    runUninstallerProcess = defaultRunUninstallerProcess,
    waitForCollectorHealth = defaultWaitForCollectorHealth,
    readCollectorOrigin = readInstalledCollectorOrigin,
    runCommand = spawnSync,
    tempRoot = os.tmpdir(),
    now = Date.now,
    logError = () => {}
} = {}) {
    const operations = new Map();
    let activeId = null;

    function prune() {
        for (const [id, op] of operations) {
            if (id !== activeId && now() - op.updatedAt > 300000) operations.delete(id);
        }
    }

    function update(op, patch) {
        Object.assign(op, patch, { updatedAt: now() });
    }

    function snapshot(op) {
        return {
            action: op.action,
            state: op.state,
            progress: op.progress,
            stage: op.stage,
            canPause: Boolean(op.canPause && (op.state === 'running' || op.state === 'paused')),
            canCancel: Boolean(op.canCancel && (op.state === 'running' || op.state === 'paused')),
            code: op.code || null
        };
    }

    async function waitIfPaused(op) {
        while (op.paused && !op.cancelled) {
            await new Promise(resolve => { op.pauseWaiters.push(resolve); });
        }
        if (op.cancelled) {
            throw createInstallError(INSTALL_ERROR_CODES.CANCELLED, op.action === 'uninstall' ? '已取消卸载采集插件' : '已取消安装采集插件');
        }
    }

    function wakeWaiters(op) {
        const list = op.pauseWaiters.splice(0);
        for (const resolve of list) resolve();
    }

    function createOperation(action, initialStage) {
        const operationId = crypto.randomBytes(16).toString('hex');
        const op = {
            id: operationId,
            action,
            state: 'running',
            progress: 8,
            stage: initialStage,
            canPause: true,
            canCancel: true,
            paused: false,
            cancelled: false,
            activeChild: null,
            pauseWaiters: [],
            code: null,
            updatedAt: now()
        };
        operations.set(operationId, op);
        activeId = operationId;
        return op;
    }

    function start() {
        prune();
        if (activeId) throw createInstallError(INSTALL_ERROR_CODES.BUSY, '已有采集插件操作正在执行');
        const ctx = resolveContext();
        const source = findLocalCollectorSource({
            isPackaged: ctx.isPackaged,
            execPath: ctx.execPath,
            projectRoot: ctx.projectRoot,
            programFiles: ctx.programFiles
        });
        if (!source) {
            throw createInstallError(
                INSTALL_ERROR_CODES.NOT_FOUND,
                '本地安装目录下未找到采集插件安装包（不支持联网下载）。请重新运行大屏安装程序并勾选“展示＋本机采集”，或将采集插件包放入本地安装目录后重试。'
            );
        }

        const op = createOperation('install', '正在校验本地采集插件包…');
        const startedAt = now();

        void (async () => {
            let stagingDir = null;
            let backendPaused = false;
            const logPath = ctx.logsDir ? path.join(ctx.logsDir, 'collector-install.log') : '';
            const appendLog = line => {
                if (!logPath) return;
                try {
                    fs.mkdirSync(path.dirname(logPath), { recursive: true });
                    fs.appendFileSync(logPath, `[${new Date(now()).toISOString()}] ${line}\n`, 'utf8');
                } catch { /* ignore */ }
            };
            try {
                appendLog(`开始安装采集插件（来源：${source.kind}）`);
                await waitIfPaused(op);

                let pluginDir;
                if (source.kind === 'zip') {
                    update(op, { progress: 14, stage: '正在解压并校验采集插件压缩包…' });
                    stagingDir = fs.mkdtempSync(path.join(tempRoot, 'heat-treatment-collector-stage-'));
                    const extracted = extractZipToStage(source.zipPath, path.join(stagingDir, 'payload'), { runCommand });
                    pluginDir = extracted.pluginDir;
                } else {
                    pluginDir = source.pluginDir;
                }

                await waitIfPaused(op);
                update(op, { progress: 20, stage: '正在准备安装环境…' });
                await pauseDisplayBackend();
                backendPaused = true;

                await waitIfPaused(op);
                // Elevated system installation cannot be safely frozen mid-write,
                // so disable Pause while keeping Cancel active.
                update(op, { progress: 24, canPause: false, stage: '等待管理员权限确认并准备安装…' });

                await runInstallerProcess({
                    pluginDir,
                    userDataDir: ctx.userDataDir || '',
                    logPath,
                    programData: ctx.programData,
                    startedAt,
                    onChild: child => { op.activeChild = child; },
                    onProgress: phase => {
                        if (op.cancelled || op.state !== 'running' || !phase) return;
                        update(op, {
                            progress: Math.max(op.progress, Math.min(92, Number(phase.progress) || op.progress)),
                            stage: phase.stage || op.stage
                        });
                    }
                });
                op.activeChild = null;
                if (op.cancelled) throw createInstallError(INSTALL_ERROR_CODES.CANCELLED, '已取消安装采集插件');

                const collectorOrigin = readCollectorOrigin(ctx.programData);
                update(op, { progress: Math.max(op.progress, 92), stage: '正在完成插件初始化…' });
                await waitForCollectorHealth(collectorOrigin, {
                    timeoutMs: 120000,
                    isCancelled: () => op.cancelled,
                    onTick: attempts => {
                        if (op.cancelled || op.state !== 'running') return;
                        const next = Math.min(96, Math.max(op.progress, 92 + Math.floor(attempts / 3)));
                        update(op, { progress: next });
                    }
                });

                update(op, { progress: 98, canCancel: false, stage: '正在完成收尾…' });
                await switchGatewayToCollector(collectorOrigin);
                backendPaused = false;

                appendLog(`采集插件安装完成：${collectorOrigin}`);
                update(op, {
                    state: 'completed',
                    progress: 100,
                    canPause: false,
                    canCancel: false,
                    stage: '采集插件安装完成',
                    code: null
                });
            } catch (error) {
                op.activeChild = null;
                logError(error);
                appendLog(`安装未完成：${error?.message || String(error)}`);
                const safeCode = op.cancelled
                    ? INSTALL_ERROR_CODES.CANCELLED
                    : (Object.values(INSTALL_ERROR_CODES).includes(error?.code) ? error.code : INSTALL_ERROR_CODES.FAILED);
                if (backendPaused) {
                    update(op, { stage: '正在恢复原状态…', canPause: false, canCancel: false });
                    try { await resumeDisplayBackend(); }
                    catch (resumeError) { logError(resumeError); }
                }
                update(op, {
                    state: 'failed',
                    progress: 0,
                    canPause: false,
                    canCancel: false,
                    stage: safeCode === INSTALL_ERROR_CODES.CANCELLED ? '已取消安装采集插件' : '采集插件安装未完成',
                    code: safeCode
                });
            } finally {
                if (stagingDir) {
                    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
                }
                if (activeId === op.id) activeId = null;
            }
        })();

        return { accepted: true, operationId: op.id };
    }

    function startUninstall(options = {}) {
        prune();
        if (activeId) throw createInstallError(INSTALL_ERROR_CODES.BUSY, '已有采集插件操作正在执行');
        const removeLocalConfig = Boolean(options?.removeLocalConfig);
        const ctx = resolveContext();
        const op = createOperation('uninstall', '正在准备卸载采集插件…');
        op.canPause = false;

        void (async () => {
            const logPath = ctx.logsDir ? path.join(ctx.logsDir, 'collector-install.log') : '';
            const appendLog = line => {
                if (!logPath) return;
                try {
                    fs.mkdirSync(path.dirname(logPath), { recursive: true });
                    fs.appendFileSync(logPath, `[${new Date(now()).toISOString()}] ${line}\n`, 'utf8');
                } catch { /* ignore */ }
            };
            try {
                appendLog(removeLocalConfig ? '开始卸载采集插件（同时清理本机服务配置与运行缓存）' : '开始卸载采集插件（保留原有现场数据）');
                update(op, { progress: 25, stage: '等待管理员权限确认并停止采集服务…' });
                await runUninstallerProcess({
                    programFiles: ctx.programFiles,
                    programData: ctx.programData,
                    removeLocalConfig,
                    logPath,
                    onChild: child => { op.activeChild = child; },
                    onProgress: phase => {
                        if (op.cancelled || op.state !== 'running' || !phase) return;
                        update(op, {
                            progress: Math.max(op.progress, Math.min(75, Number(phase.progress) || op.progress)),
                            stage: phase.stage || op.stage
                        });
                    }
                });
                op.activeChild = null;
                if (op.cancelled) throw createInstallError(INSTALL_ERROR_CODES.CANCELLED, '已取消卸载采集插件');

                update(op, { progress: 82, canCancel: false, stage: '正在切回本地展示模式…' });
                await switchGatewayToDisplay();

                appendLog(removeLocalConfig ? '采集插件已卸载，本机服务配置与运行缓存已清理' : '采集插件已卸载，现场数据完整保留');
                update(op, {
                    state: 'completed',
                    progress: 100,
                    canPause: false,
                    canCancel: false,
                    stage: removeLocalConfig ? '采集插件已卸载，本机服务配置与缓存已清理' : '采集插件已卸载，现场数据已完整保留',
                    code: null
                });
            } catch (error) {
                op.activeChild = null;
                logError(error);
                appendLog(`卸载未完成：${error?.message || String(error)}`);
                const safeCode = op.cancelled
                    ? INSTALL_ERROR_CODES.CANCELLED
                    : (Object.values(INSTALL_ERROR_CODES).includes(error?.code) ? error.code : INSTALL_ERROR_CODES.UNINSTALL_FAILED);
                update(op, {
                    state: 'failed',
                    progress: 0,
                    canPause: false,
                    canCancel: false,
                    stage: safeCode === INSTALL_ERROR_CODES.CANCELLED ? '已取消卸载采集插件' : '采集插件卸载未完成',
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
        update(op, { state: 'running', stage: '正在继续安装采集插件…' });
        wakeWaiters(op);
        return snapshot(op);
    }

    function cancel(operationId) {
        const op = operations.get(operationId);
        if (!op || !op.canCancel || !['running', 'paused'].includes(op.state)) return null;
        op.cancelled = true;
        op.paused = false;
        update(op, { stage: '正在取消并恢复原状态…', canPause: false, canCancel: false });
        wakeWaiters(op);
        if (op.activeChild) terminateChildProcess(op.activeChild);
        return snapshot(op);
    }

    function getStatus(operationId) {
        prune();
        const op = operations.get(operationId);
        return op ? snapshot(op) : null;
    }

    return {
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
    INSTALL_ERROR_CODES,
    listCandidateLocations,
    validateCollectorPluginDir,
    findLocalCollectorSource,
    extractZipToStage,
    readInstalledCollectorOrigin,
    hasExistingMachineCollectorData,
    inferLiveInstallPhase,
    createCollectorInstallManager
};
