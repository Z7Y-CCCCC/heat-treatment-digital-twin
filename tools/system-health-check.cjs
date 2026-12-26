'use strict';
// 一键只读隔离系统体检工具：绝不触碰本机现场数据库、模型或配置，也不触发安装包构建。
// 用法：
//   node tools/system-health-check.cjs          # 完整体检（含全量前端单测、隔离构建与原生测试）
//   node tools/system-health-check.cjs --quick  # 快捷体检（跳过耗时最长的 CAD 全量单测，核心防线全跑）
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const { createReleaseTestOutput } = require('../backend/scripts/release-test-output.cjs');
const quickMode = process.argv.includes('--quick');
const LINE_LIMIT = 1500;
const IGNORED_DIRS = new Set([
    '.git', 'node_modules', 'output', 'dist', 'Library', 'Temp', 'Obj', 'Builds', 'Build',
    'bin', 'obj', '.cache', 'tests', 'scripts', '安装包', 'resources', 'uploads', 'data'
]);
const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.vue', '.cs']);

function runCommand(label, command, args, { cwd = ROOT, env = process.env, shell = false } = {}) {
    const started = Date.now();
    process.stdout.write(`\n[体检] 正在执行：${label} ...\n`);
    const result = spawnSync(command, args, {
        cwd,
        env,
        shell,
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024
    });
    const durationMs = Date.now() - started;
    const passed = !result.error && result.status === 0;
    const statusText = passed ? '通过' : '失败';
    process.stdout.write(`[体检] ${label}：${statusText}（${(durationMs / 1000).toFixed(1)}s）\n`);
    if (!passed) {
        const combined = result.error ? result.error.message : ((result.stderr || '') + '\n' + (result.stdout || '')).trim();
        const failedLines = combined.split(/\r?\n/).filter(line => /^\s*(not ok |AssertionError|Error:|FAIL\b|location:)/.test(line));
        const detail = failedLines.length ? failedLines.slice(0, 20).join('\n') : combined.slice(-2000);
        if (detail) process.stderr.write(detail + '\n');
    }
    return { label, passed, durationMs, exitCode: result.status ?? -1 };
}

function scanLargeSourceFiles(directory, results = []) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            if (IGNORED_DIRS.has(entry.name)) continue;
            scanLargeSourceFiles(path.join(directory, entry.name), results);
            continue;
        }
        const extension = path.extname(entry.name);
        if (!SOURCE_EXTENSIONS.has(extension)) continue;
        if (/\.test\./i.test(entry.name)) continue;
        const fullPath = path.join(directory, entry.name);
        const content = fs.readFileSync(fullPath, 'utf8');
        const lines = content.length ? content.split(/\r?\n/).length : 0;
        if (lines > LINE_LIMIT) {
            results.push({ file: path.relative(ROOT, fullPath).replace(/\\/g, '/'), lines });
        }
    }
    return results;
}

function hasDotnet() {
    const probe = spawnSync('dotnet', ['--version'], { cwd: ROOT, windowsHide: true, encoding: 'utf8' });
    return !probe.error && probe.status === 0;
}

function main() {
    const startedAt = Date.now();
    const isolatedRoot = createReleaseTestOutput(ROOT);
    const viteOutDir = path.join(isolatedRoot, 'vite-build-check');
    const nativeArtifacts = path.join(isolatedRoot, 'native-runtime-artifacts');
    const isolatedEnv = { ...process.env, RELEASE_TEST_OUTPUT_ROOT: isolatedRoot };
    const checks = [];

    console.log('==========================================================');
    console.log(`热处理数字孪生大屏 · 一键隔离系统体检（${quickMode ? '快捷模式' : '完整模式'}）`);
    console.log(`临时隔离目录（结束自动清理）：${isolatedRoot}`);
    console.log('==========================================================');

    try {
        checks.push(runCommand('仓库卫生审计（无凭据/无现场库/无构建产物）', process.execPath, ['tools/repository-hygiene.cjs'], { env: isolatedEnv }));
        checks.push(runCommand('固定出厂默认画面一致性校验', process.execPath, ['desktop/scripts/verify-default-dashboard-template.cjs'], { env: isolatedEnv }));
        checks.push(runCommand('默认模板与空包双门禁测试', process.execPath, ['desktop/scripts/default-dashboard-template-test.cjs'], { env: isolatedEnv }));

        const coreBackendScripts = [
            ['生产读取链路回归', 'backend/scripts/production-read-path.test.cjs'],
            ['历史容量保护与独立 .history WAL 回归', 'backend/scripts/history-capacity-test.cjs'],
            ['采集断电恢复与确认丢失重放测试', 'backend/scripts/telemetry-recovery-test.cjs'],
            ['采集高压吞吐与报警配对测试', 'backend/scripts/telemetry-load-test.cjs'],
            ['真实 WebSocket 回环测试', 'backend/scripts/telemetry-loopback-test.mjs'],
            ['报警本地队列与应急区测试', 'backend/scripts/alarm-outbox-test.cjs']
        ];
        for (const [label, script] of coreBackendScripts) {
            checks.push(runCommand(label, process.execPath, [script], { env: isolatedEnv }));
        }

        if (quickMode) {
            checks.push(runCommand(
                '前端核心状态与采集健康测试（快捷）',
                process.execPath,
                ['--experimental-test-module-mocks', '--test', 'tests/collector-health.test.mjs', 'tests/collector-mode-selection.test.mjs', 'tests/data-store.test.mjs', 'tests/admin-management-placement.test.mjs', 'tests/point-mapping-layout.test.mjs'],
                { cwd: path.join(ROOT, 'frontend'), env: isolatedEnv }
            ));
        } else {
            checks.push(runCommand(
                '前端全量单元测试',
                process.platform === 'win32' ? 'npm.cmd' : 'npm',
                ['test'],
                { cwd: path.join(ROOT, 'frontend'), env: isolatedEnv, shell: process.platform === 'win32' }
            ));
        }

        checks.push(runCommand(
            '前端隔离生产构建（临时目录）',
            process.platform === 'win32' ? 'npx.cmd' : 'npx',
            ['vite', 'build', '--outDir', viteOutDir, '--emptyOutDir'],
            { cwd: path.join(ROOT, 'frontend'), env: isolatedEnv, shell: process.platform === 'win32' }
        ));

        if (hasDotnet()) {
            checks.push(runCommand(
                'Unity 原生运行时契约测试',
                'dotnet',
                ['run', '--project', 'tools/native-runtime-tests/NativeRuntimeTests.csproj', '--configuration', 'Release', '--artifacts-path', nativeArtifacts],
                { env: isolatedEnv }
            ));
        } else {
            console.log('\n[体检] 未检测到 dotnet SDK，跳过 Unity 原生运行时测试。');
        }

        const oversized = scanLargeSourceFiles(ROOT).sort((a, b) => b.lines - a.lines);
        const passedCount = checks.filter(item => item.passed).length;
        const failedItems = checks.filter(item => !item.passed);
        const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);

        console.log('\n==========================================================');
        console.log(`体检汇总：${passedCount} / ${checks.length} 项通过（总耗时 ${totalSec}s）`);
        console.log('==========================================================');
        for (const item of checks) {
            console.log(`  [${item.passed ? '通过' : '失败'}] ${item.label} (${(item.durationMs / 1000).toFixed(1)}s)`);
        }
        console.log(`\n复杂度红线巡检（核心非测试源码 > ${LINE_LIMIT} 行，共 ${oversized.length} 个）：`);
        for (const entry of oversized) {
            console.log(`  - ${String(entry.lines).padStart(5, ' ')} 行  ${entry.file}`);
        }
        if (failedItems.length) {
            console.error(`\n体检未通过：共 ${failedItems.length} 项失败（${failedItems.map(i => i.label).join('、')}）。`);
            process.exitCode = 1;
        } else {
            console.log('\n体检结论：全部门禁绿灯通过。');
        }
    } finally {
        fs.rmSync(isolatedRoot, { recursive: true, force: true });
    }
}

main();
