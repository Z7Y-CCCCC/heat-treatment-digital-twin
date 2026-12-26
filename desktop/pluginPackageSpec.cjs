'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const PLUGIN_PACKAGE_SCHEMA_VERSION = 2;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP_CEN_SIG = 0x02014b50;
const ZIP_LOC_SIG = 0x04034b50;

const PLUGIN_SPEC_RULES = Object.freeze({
    collector: Object.freeze({
        pluginId: 'collector',
        product: 'collector-plugin',
        name: '现场 PLC 采集插件',
        requiredFiles: ['Install-CollectorPlugin.ps1'],
        requiredPrefixes: ['resources/'],
        minFiles: 10
    }),
    'screen-cast': Object.freeze({
        pluginId: 'screen-cast',
        product: 'screen-cast-plugin',
        name: '局域网电视投屏插件',
        requiredAnyFiles: ['resources/ffmpeg/ffmpeg.exe', 'ffmpeg.exe'],
        requiredPrefixes: ['resources/'],
        minFiles: 2
    })
});

const zipValidationCache = new Map();

function normalizeZipPath(raw) {
    return String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function isSafeRelativePath(rel) {
    if (!rel || rel.startsWith('/') || rel.includes('\0') || /[:\\]/.test(rel)) return false;
    const parts = rel.split('/');
    return parts.every(part => part && part !== '.' && part !== '..');
}

function formatCleanVersion(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';
    const semver = text.match(/(?:^|[^0-9.])(\d+\.\d+(?:\.\d+)?)(?=$|[^0-9.])/);
    if (semver && text.length > 16) {
        return semver[1];
    }
    return text.replace(/^v/i, '');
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

const gb18030Decoder = typeof TextDecoder === 'function' ? new TextDecoder('gb18030') : null;

function decodeZipEntryName(nameBuf, flags, extraBuf) {
    if ((flags & 0x0800) !== 0) {
        return nameBuf.toString('utf8');
    }
    // Check Info-ZIP Unicode Path Extra Field (0x7075) first.
    let ex = 0;
    while (ex + 4 <= extraBuf.length) {
        const headerId = extraBuf.readUInt16LE(ex);
        const dataSize = extraBuf.readUInt16LE(ex + 2);
        if (headerId === 0x7075 && dataSize > 5 && ex + 4 + dataSize <= extraBuf.length) {
            const version = extraBuf.readUInt8(ex + 4);
            if (version === 1) {
                return extraBuf.subarray(ex + 9, ex + 4 + dataSize).toString('utf8');
            }
        }
        ex += 4 + dataSize;
    }
    let hasNonAscii = false;
    for (let i = 0; i < nameBuf.length; i++) {
        if (nameBuf[i] >= 0x80) { hasNonAscii = true; break; }
    }
    if (!hasNonAscii) return nameBuf.toString('utf8');
    // Prefer valid UTF-8 if round-trips cleanly; otherwise decode Windows GB18030 (CP936).
    const utf8Text = nameBuf.toString('utf8');
    if (!utf8Text.includes('\uFFFD') && Buffer.from(utf8Text, 'utf8').equals(nameBuf)) {
        return utf8Text;
    }
    if (gb18030Decoder) {
        try { return gb18030Decoder.decode(nameBuf); } catch { /* fallback below */ }
    }
    return utf8Text;
}

function readZipCentralDirectory(zipPath) {
    const fd = fs.openSync(zipPath, 'r');
    try {
        const fileSize = fs.fstatSync(fd).size;
        if (fileSize < 22) throw new Error('ZIP 文件过小或已损坏');
        const tailLen = Math.min(fileSize, 65557);
        const tailBuf = Buffer.allocUnsafe(tailLen);
        fs.readSync(fd, tailBuf, 0, tailLen, fileSize - tailLen);

        let eocdOffsetInTail = -1;
        for (let i = tailLen - 22; i >= 0; i--) {
            if (tailBuf.readUInt32LE(i) === ZIP_EOCD_SIG) {
                const commentLen = tailBuf.readUInt16LE(i + 20);
                if (i + 22 + commentLen === tailLen) {
                    eocdOffsetInTail = i;
                    break;
                }
            }
        }
        if (eocdOffsetInTail < 0) throw new Error('不是有效的 ZIP 压缩包');

        let entryCount = tailBuf.readUInt16LE(eocdOffsetInTail + 10);
        let cdSize = tailBuf.readUInt32LE(eocdOffsetInTail + 12);
        let cdOffset = tailBuf.readUInt32LE(eocdOffsetInTail + 16);

        // Support ZIP64 if any field overflows 16/32-bit limits
        if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
            const locatorOffsetInTail = eocdOffsetInTail - 20;
            if (locatorOffsetInTail < 0 || tailBuf.readUInt32LE(locatorOffsetInTail) !== ZIP64_EOCD_LOCATOR_SIG) {
                throw new Error('ZIP64 结构头损坏');
            }
            const zip64EocdOffset = Number(tailBuf.readBigUInt64LE(locatorOffsetInTail + 8));
            const zip64Header = Buffer.allocUnsafe(56);
            fs.readSync(fd, zip64Header, 0, 56, zip64EocdOffset);
            if (zip64Header.readUInt32LE(0) !== ZIP64_EOCD_SIG) throw new Error('ZIP64 目录记录无效');
            entryCount = Number(zip64Header.readBigUInt64LE(32));
            cdSize = Number(zip64Header.readBigUInt64LE(40));
            cdOffset = Number(zip64Header.readBigUInt64LE(48));
        }

        if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > fileSize || cdSize > 32 * 1024 * 1024) {
            throw new Error('ZIP 中央目录范围无效');
        }

        const cdBuf = Buffer.allocUnsafe(cdSize);
        fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);

        const entries = [];
        let cursor = 0;
        for (let idx = 0; idx < entryCount && cursor + 46 <= cdBuf.length; idx++) {
            if (cdBuf.readUInt32LE(cursor) !== ZIP_CEN_SIG) throw new Error('ZIP 中央目录条目损坏');
            const flags = cdBuf.readUInt16LE(cursor + 8);
            const method = cdBuf.readUInt16LE(cursor + 10);
            let compSize = cdBuf.readUInt32LE(cursor + 20);
            let uncompSize = cdBuf.readUInt32LE(cursor + 24);
            const nameLen = cdBuf.readUInt16LE(cursor + 28);
            const extraLen = cdBuf.readUInt16LE(cursor + 30);
            const commentLen = cdBuf.readUInt16LE(cursor + 32);
            let localOffset = cdBuf.readUInt32LE(cursor + 42);
            const nameBuf = cdBuf.subarray(cursor + 46, cursor + 46 + nameLen);
            const extraBuf = cdBuf.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen);
            cursor += 46 + nameLen + extraLen + commentLen;

            // Parse ZIP64 extended info if present
            if (uncompSize === 0xffffffff || compSize === 0xffffffff || localOffset === 0xffffffff) {
                let ex = 0;
                while (ex + 4 <= extraBuf.length) {
                    const headerId = extraBuf.readUInt16LE(ex);
                    const dataSize = extraBuf.readUInt16LE(ex + 2);
                    if (headerId === 0x0001) {
                        let p = ex + 4;
                        if (uncompSize === 0xffffffff && p + 8 <= ex + 4 + dataSize) { uncompSize = Number(extraBuf.readBigUInt64LE(p)); p += 8; }
                        if (compSize === 0xffffffff && p + 8 <= ex + 4 + dataSize) { compSize = Number(extraBuf.readBigUInt64LE(p)); p += 8; }
                        if (localOffset === 0xffffffff && p + 8 <= ex + 4 + dataSize) { localOffset = Number(extraBuf.readBigUInt64LE(p)); }
                        break;
                    }
                    ex += 4 + dataSize;
                }
            }

            const rawName = normalizeZipPath(decodeZipEntryName(nameBuf, flags, extraBuf));
            const isDir = rawName.endsWith('/');
            const cleanName = isDir ? rawName.slice(0, -1) : rawName;
            entries.push({ name: cleanName, isDir, method, compSize, uncompSize, localOffset });
        }

        const readEntryBuffer = (entry, maxBytes = MAX_MANIFEST_BYTES) => {
            if (!entry || entry.isDir) throw new Error('无法读取目录条目');
            if (entry.uncompSize > maxBytes || entry.compSize > maxBytes * 2) {
                throw new Error('插件清单文件过大');
            }
            const entryFd = fs.openSync(zipPath, 'r');
            try {
                const locHeader = Buffer.allocUnsafe(30);
                fs.readSync(entryFd, locHeader, 0, 30, entry.localOffset);
                if (locHeader.readUInt32LE(0) !== ZIP_LOC_SIG) throw new Error('ZIP 本地文件头损坏');
                const locNameLen = locHeader.readUInt16LE(26);
                const locExtraLen = locHeader.readUInt16LE(28);
                const dataStart = entry.localOffset + 30 + locNameLen + locExtraLen;
                const rawData = Buffer.allocUnsafe(entry.compSize);
                fs.readSync(entryFd, rawData, 0, entry.compSize, dataStart);
                if (entry.method === 0) return rawData;
                if (entry.method === 8) return zlib.inflateRawSync(rawData, { maxOutputLength: maxBytes });
                throw new Error(`不支持的 ZIP 压缩方式 (${entry.method})`);
            } finally {
                fs.closeSync(entryFd);
            }
        };

        return { fileSize, entries, readEntryBuffer };
    } finally {
        fs.closeSync(fd);
    }
}

function validateManifestSchema(manifest, expectedPluginId) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        return { valid: false, reason: 'plugin-manifest.json 不是有效 JSON 对象' };
    }
    const pluginId = manifest.pluginId
        || (manifest.product === 'collector-plugin' ? 'collector'
            : manifest.product === 'screen-cast-plugin' ? 'screen-cast' : '');
    const rule = PLUGIN_SPEC_RULES[pluginId];
    if (!rule) {
        return { valid: false, reason: '未知的插件标识（product / pluginId 无效）' };
    }
    if (expectedPluginId && pluginId !== expectedPluginId) {
        return { valid: false, pluginId, mismatch: true, reason: `该包属于 ${rule.name}，与当前插件不匹配` };
    }
    if (manifest.product && manifest.product !== rule.product) {
        return { valid: false, pluginId, reason: `清单 product 字段与 ${rule.product} 不一致` };
    }
    if (!Array.isArray(manifest.files) || manifest.files.length < rule.minFiles) {
        return { valid: false, pluginId, reason: '插件清单文件条目不完整' };
    }

    const fileMap = new Map();
    let totalBytes = 0;
    for (const item of manifest.files) {
        const rel = normalizeZipPath(item?.path);
        if (!isSafeRelativePath(rel)) {
            return { valid: false, pluginId, reason: `清单包含非法路径：${String(item?.path || '')}` };
        }
        const size = Number(item?.size);
        const sha256 = String(item?.sha256 || '').trim().toLowerCase();
        if (!Number.isInteger(size) || size < 0) {
            return { valid: false, pluginId, reason: `清单文件大小无效：${rel}` };
        }
        if (!/^[a-f0-9]{64}$/.test(sha256)) {
            return { valid: false, pluginId, reason: `清单缺少 SHA-256 校验码：${rel}` };
        }
        if (fileMap.has(rel.toLowerCase())) {
            return { valid: false, pluginId, reason: `清单存在重复条目：${rel}` };
        }
        fileMap.set(rel.toLowerCase(), { path: rel, size, sha256 });
        totalBytes += size;
    }

    for (const reqFile of rule.requiredFiles || []) {
        if (!fileMap.has(reqFile.toLowerCase())) {
            return { valid: false, pluginId, reason: `缺少必需文件：${reqFile}` };
        }
    }
    if (Array.isArray(rule.requiredAnyFiles) && rule.requiredAnyFiles.length > 0) {
        const hasAny = rule.requiredAnyFiles.some(reqFile => fileMap.has(reqFile.toLowerCase()));
        if (!hasAny) {
            return { valid: false, pluginId, reason: `缺少核心程序文件（${rule.requiredAnyFiles[0]}）` };
        }
    }
    for (const prefix of rule.requiredPrefixes || []) {
        const hasPrefixed = [...fileMap.keys()].some(key => key.startsWith(prefix.toLowerCase()));
        if (!hasPrefixed) {
            return { valid: false, pluginId, reason: `缺少标准 ${prefix} 目录结构` };
        }
    }

    return {
        valid: true,
        pluginId,
        product: rule.product,
        version: formatCleanVersion(manifest.version),
        fileCount: manifest.files.length,
        totalBytes,
        files: manifest.files,
        fileMap
    };
}

function inspectPluginZip(zipPath, expectedPluginId = '') {
    const resolved = path.resolve(String(zipPath || ''));
    if (!isRealFile(resolved)) {
        return { valid: false, kind: 'zip', path: resolved, reason: '离线插件 ZIP 文件不存在' };
    }
    const stat = fs.statSync(resolved);
    const cacheKey = `${resolved.toLowerCase()}|${stat.mtimeMs}|${stat.size}|${expectedPluginId}`;
    if (zipValidationCache.has(cacheKey)) {
        return zipValidationCache.get(cacheKey);
    }

    let result;
    try {
        const { entries, readEntryBuffer } = readZipCentralDirectory(resolved);
        for (const entry of entries) {
            if (entry.name && !isSafeRelativePath(entry.name)) {
                throw new Error(`ZIP 包含越界路径：${entry.name}`);
            }
        }
        const manifestEntries = entries.filter(entry => !entry.isDir && /(?:^|\/)plugin-manifest\.json$/i.test(entry.name));
        if (!manifestEntries.length) {
            result = { valid: false, kind: 'zip', path: resolved, archiveBytes: stat.size, reason: 'ZIP 中缺少标准 plugin-manifest.json 清单' };
        } else {
            // Prefer top-level plugin-manifest.json, or single nested folder root.
            manifestEntries.sort((a, b) => a.name.split('/').length - b.name.split('/').length);
            const manifestEntry = manifestEntries[0];
            const depth = manifestEntry.name.split('/').length;
            if (depth > 2) {
                result = { valid: false, kind: 'zip', path: resolved, archiveBytes: stat.size, reason: 'ZIP 目录层级过深，plugin-manifest.json 需位于根目录或一级文件夹内' };
            } else {
                const rootPrefix = depth === 2 ? `${manifestEntry.name.split('/')[0]}/` : '';
                const manifestText = readEntryBuffer(manifestEntry).toString('utf8').replace(/^\uFEFF/, '');
                let manifest;
                try {
                    manifest = JSON.parse(manifestText);
                } catch {
                    manifest = null;
                }
                const schema = validateManifestSchema(manifest, expectedPluginId);
                if (!schema.valid) {
                    result = {
                        valid: false,
                        kind: 'zip',
                        path: resolved,
                        pluginId: schema.pluginId || '',
                        mismatch: Boolean(schema.mismatch),
                        archiveBytes: stat.size,
                        reason: schema.reason
                    };
                } else {
                    const entryByRel = new Map();
                    for (const entry of entries) {
                        if (entry.isDir) continue;
                        if (rootPrefix && !entry.name.toLowerCase().startsWith(rootPrefix.toLowerCase())) continue;
                        const rel = rootPrefix ? entry.name.slice(rootPrefix.length) : entry.name;
                        if (rel) entryByRel.set(rel.toLowerCase(), entry);
                    }
                    let missingFile = '';
                    let sizeMismatchFile = '';
                    for (const [relLower, declared] of schema.fileMap.entries()) {
                        const actual = entryByRel.get(relLower);
                        if (!actual) {
                            missingFile = declared.path;
                            break;
                        }
                        if (actual.uncompSize !== declared.size) {
                            sizeMismatchFile = declared.path;
                            break;
                        }
                    }
                    if (missingFile) {
                        result = { valid: false, kind: 'zip', path: resolved, pluginId: schema.pluginId, archiveBytes: stat.size, reason: `ZIP 缺少清单文件：${missingFile}` };
                    } else if (sizeMismatchFile) {
                        result = { valid: false, kind: 'zip', path: resolved, pluginId: schema.pluginId, archiveBytes: stat.size, reason: `ZIP 文件大小与清单不符：${sizeMismatchFile}` };
                    } else {
                        result = {
                            valid: true,
                            kind: 'zip',
                            path: resolved,
                            fileName: path.basename(resolved),
                            pluginId: schema.pluginId,
                            product: schema.product,
                            version: schema.version,
                            fileCount: schema.fileCount,
                            sizeBytes: schema.totalBytes,
                            archiveBytes: stat.size,
                            rootPrefix,
                            reason: ''
                        };
                    }
                }
            }
        }
    } catch (error) {
        result = {
            valid: false,
            kind: 'zip',
            path: resolved,
            archiveBytes: stat.size,
            reason: error?.message || 'ZIP 格式校验失败'
        };
    }

    if (zipValidationCache.size > 64) zipValidationCache.clear();
    zipValidationCache.set(cacheKey, result);
    return result;
}

function inspectPluginDirectory(dirPath, expectedPluginId = '', { verifyHashes = false } = {}) {
    const resolved = path.resolve(String(dirPath || ''));
    if (!isRealDirectory(resolved)) {
        return { valid: false, kind: 'directory', path: resolved, reason: '插件目录不存在或包含符号链接' };
    }
    const manifestPath = path.join(resolved, 'plugin-manifest.json');
    if (!isRealFile(manifestPath)) {
        return { valid: false, kind: 'directory', path: resolved, reason: '插件目录缺少标准 plugin-manifest.json 清单' };
    }
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
        return { valid: false, kind: 'directory', path: resolved, reason: 'plugin-manifest.json 格式损坏' };
    }
    const schema = validateManifestSchema(manifest, expectedPluginId);
    if (!schema.valid) {
        return {
            valid: false,
            kind: 'directory',
            path: resolved,
            pluginId: schema.pluginId || '',
            mismatch: Boolean(schema.mismatch),
            reason: schema.reason
        };
    }
    const prefix = resolved.endsWith(path.sep) ? resolved : resolved + path.sep;
    for (const item of schema.files) {
        const rel = normalizeZipPath(item.path);
        const fullPath = path.resolve(resolved, rel);
        if (!fullPath.toLowerCase().startsWith(prefix.toLowerCase()) || !isRealFile(fullPath)) {
            return { valid: false, kind: 'directory', path: resolved, pluginId: schema.pluginId, reason: `插件目录缺少文件：${rel}` };
        }
        const stat = fs.statSync(fullPath);
        if (stat.size !== Number(item.size)) {
            return { valid: false, kind: 'directory', path: resolved, pluginId: schema.pluginId, reason: `文件大小与清单不符：${rel}` };
        }
        if (verifyHashes) {
            const actualHash = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
            if (actualHash !== String(item.sha256).toLowerCase()) {
                return { valid: false, kind: 'directory', path: resolved, pluginId: schema.pluginId, reason: `文件 SHA-256 校验失败：${rel}` };
            }
        }
    }
    return {
        valid: true,
        kind: 'directory',
        path: resolved,
        fileName: path.basename(resolved),
        pluginId: schema.pluginId,
        product: schema.product,
        version: schema.version,
        fileCount: schema.fileCount,
        sizeBytes: schema.totalBytes,
        files: schema.files,
        reason: ''
    };
}

function resolveDropInPluginsDir({ isPackaged = false, execPath = process.execPath, projectRoot = '' } = {}) {
    if (isPackaged) {
        return path.join(path.dirname(path.resolve(execPath)), 'plugins');
    }
    if (projectRoot) {
        return path.join(path.resolve(projectRoot), 'plugins');
    }
    return '';
}

function scanDropInPlugins(context = {}) {
    const dropInDir = resolveDropInPluginsDir(context);
    const validByPlugin = {};
    const errorByPlugin = {};
    const unknownErrors = [];

    const dirsToScan = [];
    if (dropInDir && isRealDirectory(dropInDir)) dirsToScan.push({ dir: dropInDir, primary: true });
    if (context.isPackaged) {
        const installDir = path.dirname(path.resolve(context.execPath || process.execPath));
        const parentDir = path.dirname(installDir);
        if (isRealDirectory(installDir)) dirsToScan.push({ dir: installDir, primary: false });
        if (isRealDirectory(parentDir)) dirsToScan.push({ dir: parentDir, primary: false });
    } else if (context.projectRoot) {
        const root = path.resolve(context.projectRoot);
        const packagesDir = path.join(root, '安装包');
        if (isRealDirectory(packagesDir)) dirsToScan.push({ dir: packagesDir, primary: false });
    }

    const recordCandidate = (inspected, primary) => {
        if (inspected.valid && inspected.pluginId) {
            if (!validByPlugin[inspected.pluginId]) {
                validByPlugin[inspected.pluginId] = { ...inspected, inDropInDir: primary };
            }
            return;
        }
        if (inspected.pluginId && !validByPlugin[inspected.pluginId] && !errorByPlugin[inspected.pluginId]) {
            errorByPlugin[inspected.pluginId] = inspected;
        } else if (primary && !inspected.pluginId && inspected.reason) {
            unknownErrors.push(inspected);
        }
    };

    for (const { dir, primary } of dirsToScan) {
        let entries = [];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        } catch {
            continue;
        }
        // Prefer .zip archives first, then standardized subdirectories with plugin-manifest.json
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isFile() && /\.zip$/i.test(entry.name)) {
                if (!primary && !/(collector|screen-cast|采集|投屏)/i.test(entry.name)) continue;
                recordCandidate(inspectPluginZip(fullPath), primary);
            }
        }
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!isRealFile(path.join(fullPath, 'plugin-manifest.json'))) continue;
                recordCandidate(inspectPluginDirectory(fullPath), primary);
            }
        }
    }

    // Associate obvious filename-matched broken zips in plugins/ with their target plugin
    for (const err of unknownErrors) {
        const name = path.basename(err.path || '');
        if (/(collector|采集)/i.test(name) && !validByPlugin.collector && !errorByPlugin.collector) {
            errorByPlugin.collector = err;
        } else if (/(screen-cast|cast|投屏|ffmpeg)/i.test(name) && !validByPlugin['screen-cast'] && !errorByPlugin['screen-cast']) {
            errorByPlugin['screen-cast'] = err;
        }
    }

    return { dropInDir, validByPlugin, errorByPlugin };
}

module.exports = {
    PLUGIN_PACKAGE_SCHEMA_VERSION,
    PLUGIN_SPEC_RULES,
    formatCleanVersion,
    readZipCentralDirectory,
    validateManifestSchema,
    inspectPluginZip,
    inspectPluginDirectory,
    resolveDropInPluginsDir,
    scanDropInPlugins
};
