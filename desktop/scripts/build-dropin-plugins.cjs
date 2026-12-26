'use strict';

// 将本机已准备好的采集插件与投屏编码器，按统一插件包规范（v2）生成两个标准单文件 .zip
// 输出到项目根目录 plugins\（已加入 .gitignore），便于现场拖放测试与分发。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { archivePlugin } = require('./archive-collector-plugin.cjs');
const { prepareScreenCastPlugin } = require('./prepare-screen-cast-plugin.cjs');
const { inspectPluginZip, PLUGIN_PACKAGE_SCHEMA_VERSION } = require('../pluginPackageSpec.cjs');

const projectRoot = path.resolve(__dirname, '../..');

function buildDropInPlugins({
    collectorSourceDir = path.join(projectRoot, 'collector-runtime'),
    ffmpegSourceDir = path.join(projectRoot, 'desktop', 'resources', 'ffmpeg'),
    outputDir = path.join(projectRoot, 'plugins')
} = {}) {
    fs.mkdirSync(outputDir, { recursive: true });
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-dropin-plugins-'));
    const results = [];

    try {
        // 1. 局域网电视投屏插件（统一 v2 规范）
        if (fs.existsSync(path.join(ffmpegSourceDir, 'ffmpeg.exe'))) {
            const stage = path.join(tempRoot, 'screen-cast-plugin');
            prepareScreenCastPlugin(ffmpegSourceDir, stage, projectRoot);
            const zipTarget = path.join(outputDir, 'screen-cast-plugin.zip');
            const tmpZip = path.join(tempRoot, 'screen-cast-plugin.zip');
            archivePlugin(stage, tmpZip);
            fs.copyFileSync(tmpZip, zipTarget);
            const verified = inspectPluginZip(zipTarget, 'screen-cast');
            if (!verified.valid) throw new Error(`screen-cast-plugin.zip 校验失败：${verified.reason}`);
            results.push({ id: 'screen-cast', zipPath: zipTarget, ...verified });
        }

        // 2. 现场 PLC 采集插件（统一 v2 规范，兼容旧字段）
        if (fs.existsSync(path.join(collectorSourceDir, 'plugin-manifest.json'))) {
            const manifestPath = path.join(collectorSourceDir, 'plugin-manifest.json');
            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
            const upgradedManifest = {
                schemaVersion: PLUGIN_PACKAGE_SCHEMA_VERSION,
                pluginId: 'collector',
                product: 'collector-plugin',
                name: '现场 PLC 采集插件',
                version: manifest.version || require(path.join(projectRoot, 'desktop', 'package.json')).version,
                buildSourceCommit: manifest.buildSourceCommit || '',
                files: manifest.files
            };
            fs.writeFileSync(manifestPath, JSON.stringify(upgradedManifest, null, 2), 'utf8');

            const zipTarget = path.join(outputDir, 'collector-plugin.zip');
            const tmpZip = path.join(tempRoot, 'collector-plugin.zip');
            archivePlugin(collectorSourceDir, tmpZip);
            fs.copyFileSync(tmpZip, zipTarget);
            const verified = inspectPluginZip(zipTarget, 'collector');
            if (!verified.valid) throw new Error(`collector-plugin.zip 校验失败：${verified.reason}`);
            results.push({ id: 'collector', zipPath: zipTarget, ...verified });
        }

        return results;
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
}

if (require.main === module) {
    const built = buildDropInPlugins();
    for (const item of built) {
        const mb = (item.archiveBytes / (1024 * 1024)).toFixed(2);
        console.log(`[OK] ${item.fileName} | pluginId=${item.pluginId} | v${item.version} | ${item.fileCount} files | ${mb} MB`);
    }
}

module.exports = { buildDropInPlugins };
