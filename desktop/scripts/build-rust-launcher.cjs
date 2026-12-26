'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const desktopDir = path.resolve(__dirname, '..');
const projectDir = path.resolve(desktopDir, '..');
const rustDir = path.join(projectDir, 'desktop-launcher-rs');
const manifestPath = path.join(rustDir, 'Cargo.toml');
const outputDir = path.join(desktopDir, 'resources', 'rust-launcher');
const outputExe = path.join(outputDir, 'HeatTreatmentDigitalTwinLauncher.exe');
const cacheFile = path.join(desktopDir, '.cache', 'rust-launcher-build.json');

function findVsVars64() {
    const candidates = [
        process.env.VS_VCVARS64 || '',
        'G:\\VSIDE\\VC\\Auxiliary\\Build\\vcvars64.bat',
        'C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\VC\\Auxiliary\\Build\\vcvars64.bat',
        'C:\\Program Files\\Microsoft Visual Studio\\2022\\BuildTools\\VC\\Auxiliary\\Build\\vcvars64.bat',
        'C:\\Program Files\\Microsoft Visual Studio\\2022\\Enterprise\\VC\\Auxiliary\\Build\\vcvars64.bat'
    ].filter(Boolean);
    for (const file of candidates) {
        if (fs.existsSync(file)) return file;
    }
    const vswhere = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
    if (fs.existsSync(vswhere)) {
        const res = spawnSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], {
            encoding: 'utf8',
            windowsHide: true
        });
        const base = (res.stdout || '').trim();
        if (base) {
            const bat = path.join(base, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
            if (fs.existsSync(bat)) return bat;
        }
    }
    return '';
}

function sourceFingerprint() {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(__filename));
    for (const file of ['Cargo.toml', 'Cargo.lock']) {
        const p = path.join(rustDir, file);
        if (fs.existsSync(p)) hash.update(fs.readFileSync(p));
    }
    const srcDir = path.join(rustDir, 'src');
    for (const name of fs.readdirSync(srcDir).sort()) {
        const p = path.join(srcDir, name);
        if (fs.statSync(p).isFile()) {
            hash.update(name + '\0');
            hash.update(fs.readFileSync(p));
        }
    }
    return hash.digest('hex');
}

function runCargo(args) {
    const vcvars = findVsVars64();
    if (vcvars && process.platform === 'win32') {
        const quotedArgs = args.map(a => /\s/.test(a) ? `"${a}"` : a).join(' ');
        const cmdLine = `call "${vcvars}" >nul && cargo ${quotedArgs}`;
        return spawnSync(cmdLine, { cwd: projectDir, stdio: 'inherit', windowsHide: true, shell: true });
    }
    return spawnSync('cargo', args, { cwd: projectDir, stdio: 'inherit', windowsHide: true });
}

function main() {
    if (!fs.existsSync(manifestPath)) throw new Error(`Rust 启动器项目不存在：${manifestPath}`);
    const fingerprint = sourceFingerprint();
    let cached = null;
    try { cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { /* ignore */ }
    if (process.env.DESKTOP_FORCE_RUST_REBUILD !== 'true' && cached?.fingerprint === fingerprint && fs.existsSync(outputExe)) {
        console.log('Rust 原生桌面宿主源码未变化，复用已有二进制：', outputExe);
        return;
    }

    const testRes = runCargo(['test', '--manifest-path', manifestPath]);
    if (testRes.status !== 0) throw new Error(`Rust 桌面宿主单元测试失败（退出码 ${testRes.status}）`);

    const buildRes = runCargo(['build', '--release', '--manifest-path', manifestPath]);
    if (buildRes.status !== 0) throw new Error(`Rust 桌面宿主构建失败（退出码 ${buildRes.status}）`);

    const builtExe = path.join(rustDir, 'target', 'release', 'HeatTreatmentDigitalTwinLauncher.exe');
    if (!fs.existsSync(builtExe)) throw new Error(`未生成 Rust 桌面宿主：${builtExe}`);

    fs.mkdirSync(outputDir, { recursive: true });
    fs.copyFileSync(builtExe, outputExe);
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify({ fingerprint, size: fs.statSync(outputExe).size }, null, 2));
    console.log(`Rust 原生桌面宿主已生成：${outputExe} (${(fs.statSync(outputExe).size / 1024).toFixed(1)} KB)`);
}

main();
