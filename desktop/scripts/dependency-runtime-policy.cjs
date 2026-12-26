'use strict';
const fs = require('node:fs');
const path = require('node:path');
const POLICY_VERSION = 'backend-dependencies-runtime-v4';
const DISPLAY_EXCLUDED_PACKAGE_PATTERN = /^(?:node-opcua(?:-[^/]+)?|@serialport\/[^/]+|serialport|modbus-serial|nodes7|mcprotocol|omron-fins)(?:\/|$)/;
const normalize = name => name.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
function entryTargets(value, output = []) {
    if (typeof value === 'string') output.push(value);
    else if (Array.isArray(value)) value.forEach(item => entryTargets(item, output));
    else if (value && typeof value === 'object') for (const [condition, item] of Object.entries(value)) {
        // TypeScript declarations and browser/react-native-only conditions are not Node runtime targets.
        if (condition !== 'types' && !condition.startsWith('types@') && condition !== 'browser' && condition !== 'react-native') entryTargets(item, output);
    }
    return output;
}
function isLicenseNotice(base) {
    return /^\.?(?:(?:third[ _-]?party|3rd[ _-]?party)[ _-]*)?(?:licen[cs]es?|copying|copyright|notices?)(?:[._ -]|$)/i.test(base);
}
function isForeignPrebuild(normalized, targetPlatform, targetArch) {
    const match = normalized.match(/(?:^|\/)prebuilds\/([^/]+)\//i);
    if (!match) return false;
    const folder = match[1].toLowerCase();
    const expected = `${targetPlatform}-${targetArch}`.toLowerCase();
    return folder !== expected && !folder.startsWith(`${expected}+`) && !folder.includes(`+${targetArch.toLowerCase()}`);
}
function isExcludedPackage(normalized, profile) {
    if (/^@types(?:\/|$)|^@azure\/msal-browser(?:\/|$)/.test(normalized)) return true;
    if (profile === 'display' && DISPLAY_EXCLUDED_PACKAGE_PATTERN.test(normalized)) return true;
    return false;
}
function runtimeFile(name, options = {}) {
    const profile = options.profile === 'display' ? 'display' : 'full';
    const targetPlatform = options.platform || process.platform;
    const targetArch = options.arch || process.arch;
    const normalized = normalize(name);
    const base = path.posix.basename(normalized);
    if (isExcludedPackage(normalized, profile)) return false;
    // Notices remain in every archive, including LICENSE.md / COPYING.md.
    if (isLicenseNotice(base)) return true;
    if (/\.(?:ts|tsx|mts|cts|map|md|markdown|c|cc|cpp|cxx|h|hpp|gyp|gypi|obj|o|pdb|lib|exp)$/i.test(base)) return false;
    if (isForeignPrebuild(normalized, targetPlatform, targetArch)) return false;
    if (/\/(?:dist\/browser|dist\/react-native|dist-esm|__tests__|tests?|examples?|docs?|benchmarks?)\//i.test(normalized)) return false;
    return true;
}
function dependencyRuntimePlan(source, options = {}) {
    source = path.resolve(source);
    const profile = options.profile === 'display' ? 'display' : 'full';
    const targetPlatform = options.platform || process.platform;
    const targetArch = options.arch || process.arch;
    const files = [], manifests = [];
    function walk(directory) {
        for (const item of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
            const filename = path.join(directory, item.name), relative = normalize(path.relative(source, filename));
            if (item.isDirectory()) walk(filename);
            else { files.push(relative); if (item.isFile() && item.name === 'package.json') manifests.push(relative); }
        }
    }
    walk(source);
    const exactEntries = new Set(), protectedEntries = [];
    for (const name of manifests) {
        const manifest = JSON.parse(fs.readFileSync(path.join(source, name), 'utf8').replace(/^\uFEFF/, ''));
        const prefix = path.posix.dirname(name);
        if (isExcludedPackage(prefix, profile)) continue;
        for (const target of entryTargets([manifest.main, manifest.bin, manifest.exports])) {
            const resolved = path.posix.normalize(path.posix.join(prefix, target));
            if (resolved.startsWith('../') || path.posix.isAbsolute(resolved)) continue;
            if (!resolved.includes('*')) {
                exactEntries.add(resolved);
                continue;
            }
            protectedEntries.push(new RegExp('^' + resolved.split('*').map(piece => piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$'));
        }
    }
    const retained = files.filter(name => {
        if (isExcludedPackage(name, profile)) return false;
        if (isForeignPrebuild(name, targetPlatform, targetArch)) return false;
        return runtimeFile(name, { profile, platform: targetPlatform, arch: targetArch })
            || exactEntries.has(name)
            || protectedEntries.some(pattern => pattern.test(name));
    });
    const allowed = new Set(['.', ...retained]);
    for (const name of retained) {
        let parent = path.posix.dirname(name);
        while (parent !== '.') { allowed.add(parent); parent = path.posix.dirname(parent); }
    }
    return { policy: POLICY_VERSION, profile, sourceFiles: files.length, retainedFiles: retained.length,
        omittedFiles: files.length - retained.length, files: retained,
        filter: name => allowed.has(normalize(name) || '.') };
}
if (require.main === module) {
    const profile = process.argv.includes('--display') ? 'display' : 'full';
    const plan = dependencyRuntimePlan(path.resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : path.join(__dirname, '../../backend/node_modules')), { profile });
    console.log(JSON.stringify({ policy: plan.policy, profile: plan.profile, sourceFiles: plan.sourceFiles, retainedFiles: plan.retainedFiles, omittedFiles: plan.omittedFiles }, null, 2));
}
module.exports = { POLICY_VERSION, DISPLAY_EXCLUDED_PACKAGE_PATTERN, runtimeFile, dependencyRuntimePlan };
