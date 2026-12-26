'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileDigest } = require('./file-digest.cjs');
const { PLUGIN_PACKAGE_SCHEMA_VERSION, formatCleanVersion } = require('../pluginPackageSpec.cjs');

const projectRoot = path.resolve(__dirname, '../..');

function buildCommit(source) {
    if (/^[a-f0-9]{40}$/.test(process.env.GITHUB_SHA || '')) return process.env.GITHUB_SHA;
    try {
        return require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: source,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore'],
            encoding: 'utf8'
        }).trim();
    } catch {
        return '';
    }
}

function inventory(root) {
    const files = [];
    function walk(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const file = path.join(dir, entry.name);
            if (entry.isSymbolicLink()) throw new Error('Screen-cast plugin resources must not contain links');
            if (entry.isDirectory()) walk(file);
            else files.push({ path: path.relative(root, file).split(path.sep).join('/'), ...fileDigest(file) });
        }
    }
    walk(root);
    return files.sort((a, b) => a.path.localeCompare(b.path));
}

function isAllowedFfmpegFile(name) {
    const lower = String(name || '').toLowerCase();
    return lower === 'ffmpeg.exe'
        || lower === 'ffmpeg'
        || lower.endsWith('.dll')
        || ['ffmpeg_metadata.json', 'license.txt', 'source.txt'].includes(lower);
}

function prepareScreenCastPlugin(ffmpegSourceDir, destination, source = projectRoot) {
    if (fs.existsSync(destination)) throw new Error('Screen-cast plugin staging destination must be new');
    const resolvedSource = path.resolve(ffmpegSourceDir);
    if (!fs.existsSync(path.join(resolvedSource, 'ffmpeg.exe')) && !fs.existsSync(path.join(resolvedSource, 'ffmpeg'))) {
        throw new Error(`未找到 FFmpeg 编码器源文件：${resolvedSource}`);
    }

    const resourcesFfmpeg = path.join(destination, 'resources', 'ffmpeg');
    fs.mkdirSync(resourcesFfmpeg, { recursive: true });
    for (const entry of fs.readdirSync(resolvedSource, { withFileTypes: true })) {
        if (!entry.isFile() || !isAllowedFfmpegFile(entry.name)) continue;
        fs.copyFileSync(path.join(resolvedSource, entry.name), path.join(resourcesFfmpeg, entry.name));
    }

    let version = '';
    const metadataPath = path.join(resourcesFfmpeg, 'FFMPEG_METADATA.json');
    if (fs.existsSync(metadataPath)) {
        try {
            const meta = JSON.parse(fs.readFileSync(metadataPath, 'utf8').replace(/^\uFEFF/, ''));
            version = formatCleanVersion(meta?.version);
        } catch { /* fallback below */ }
    }
    if (!version) {
        try {
            version = formatCleanVersion(require(path.join(source, 'desktop', 'package.json')).version);
        } catch {
            version = '1.0.0';
        }
    }

    const readme = [
        '# 局域网电视投屏插件 (screen-cast-plugin)',
        '',
        '本压缩包遵循热处理数字孪生大屏统一扩展插件包规范（v2）。',
        '',
        '## 目录结构',
        '- `plugin-manifest.json`：统一插件元数据与全部文件 SHA-256 校验清单',
        '- `resources/ffmpeg/`：LGPL 共享链接 FFmpeg 视频编码器与开源许可证文件',
        '',
        '## 安装方式',
        '将本 `.zip` 文件直接拖入大屏安装目录下的 `plugins` 文件夹，在大屏后台「系统设置 → 扩展插件」中即可自动识别并一键安装。'
    ].join('\r\n') + '\r\n';
    fs.writeFileSync(path.join(destination, 'README.md'), readme, 'utf8');

    const files = inventory(destination);
    fs.writeFileSync(path.join(destination, 'plugin-manifest.json'), JSON.stringify({
        schemaVersion: PLUGIN_PACKAGE_SCHEMA_VERSION,
        pluginId: 'screen-cast',
        product: 'screen-cast-plugin',
        name: '局域网电视投屏插件',
        version,
        buildSourceCommit: buildCommit(source),
        files
    }, null, 2));

    return destination;
}

if (require.main === module) {
    const src = process.argv[2] ? path.resolve(process.argv[2]) : path.join(projectRoot, 'desktop', 'resources', 'ffmpeg');
    const dst = path.resolve(process.argv[3]);
    console.log(prepareScreenCastPlugin(src, dst));
}

module.exports = { prepareScreenCastPlugin, inventory };
