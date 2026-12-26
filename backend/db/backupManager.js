'use strict';

const fs = require('fs');
const path = require('path');
const { copyAndHash, ensureDiskSpace } = require('../utils/backupStorage');
const {
    createMysqlDump,
    resolveMysqlTools,
    restoreMysqlDump,
    verifyMysqlDumpFile,
    verifyMysqlDumpFileSync
} = require('../services/mysqlBackup');

function createBackupManager({
    BACKUP_DIR,
    RECOVERY_DIR,
    DEFAULT_CONFIG,
    BACKUP_INTERVAL_MS,
    BACKUP_RETENTION,
    BACKUP_RETENTION_DAYS_MIN,
    BACKUP_RETENTION_DAYS_MAX,
    BACKUP_RETENTION_DAYS_DEFAULT,
    BACKUP_STORAGE_POLICY,
    BACKUP_MAX_TOTAL_BYTES,
    BACKUP_MIN_FREE_BYTES,
    BACKUP_PRUNE_INTERVAL_MS,
    BACKUP_ORPHAN_GRACE_MS,
    DAY_MS,
    SQLITE_BACKUP_SIDECAR_SUFFIXES,
    telemetryWorker,
    boundedInteger,
    ensureDataDir,
    ensureDirectory,
    getSqliteDatabase,
    dialectName,
    loadDatabaseConfig,
    normalizeConfig,
    writeDatabaseConfig,
    getActiveConfig,
    setActiveConfig,
    getPool,
    getSqliteDb,
    getDb,
    closeDb,
    makeDbClient,
    withSqliteConnection
}) {
    let backupCleanupPromise = Promise.resolve();
    const verifiedBackupStates = new Map();
    let backupTimer;
    let backupPromise;
    let databaseRestoreActive = false;
    let lastBackup = null;
    let lastRecovery = null;
    let lastBackupError = null;
    let lastBackupCleanup = null;
    const protectedBackupFiles = new Set();

    function timestampToken(date = new Date()) {
        return date.toISOString().replace(/[-:.]/g, '');
    }

    function sanitizeBackupReason(reason) {
        const value = String(reason || 'manual').toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
        return value.replace(/^-+|-+$/g, '').slice(0, 32) || 'manual';
    }

    function sqliteQuickCheck(db) {
        const result = db.pragma('quick_check', { simple: true });
        if (String(result).toLowerCase() !== 'ok') {
            throw new Error(`SQLite 完整性检查失败: ${result}`);
        }
    }

    function verifySqliteFile(filename, options = {}) {
        const resolved = path.resolve(filename);
        if (!fs.existsSync(resolved)) return { valid: false, error: '文件不存在' };

        const Database = getSqliteDatabase();
        let db;
        try {
            db = new Database(resolved, { readonly: true, fileMustExist: true });
            sqliteQuickCheck(db);
            if (options.requireApplicationSchema) {
                const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
                    .map(row => String(row.name).toLowerCase()));
                const missing = ['settings', 'devices', 'data_points', 'workshops', 'lines'].filter(table => !tables.has(table));
                if (missing.length) throw new Error(`备份不是本软件的业务数据库，缺少表：${missing.join(', ')}`);
            }
            return { valid: true, error: null };
        } catch (error) {
            return { valid: false, error: error.message };
        } finally {
            try { db?.close(); } catch (error) { /* ignore */ }
        }
    }

    function configureSqlite(db) {
        db.pragma('busy_timeout = 5000');
        db.pragma('journal_mode = WAL');
        db.pragma('synchronous = FULL');
        db.pragma('foreign_keys = ON');
        // High-volume collectors touch many different index pages in one commit.
        // Keep FULL sync on every commit; avoid copying the same hot pages back
        // to the database after every single transaction (~32 MiB at 4 KiB).
        db.pragma(telemetryWorker ? 'wal_autocheckpoint = 8192' : 'wal_autocheckpoint = 1000');
        if (telemetryWorker) db.pragma('cache_size = -32768');
        sqliteQuickCheck(db);
        return db;
    }

    function backupDescriptor(filename, options = {}) {
        const stat = fs.statSync(filename);
        return {
            filename: path.basename(filename),
            fullPath: path.resolve(filename),
            size: stat.size,
            createdAt: stat.mtime.toISOString(),
            valid: options.valid ?? null,
            error: options.error || null
        };
    }

    function rememberBackupVerification(filename, verification) {
        const stat = fs.statSync(filename);
        verifiedBackupStates.delete(filename);
        verifiedBackupStates.set(filename, { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, verification });
        if (verifiedBackupStates.size > 256) verifiedBackupStates.delete(verifiedBackupStates.keys().next().value);
    }

    function knownMysqlBackupVerification(filename) {
        const basic = verifyMysqlDumpFileSync(filename);
        if (!basic.valid) return basic;
        const stat = fs.statSync(filename);
        const known = verifiedBackupStates.get(filename);
        return known && ['size', 'mtimeMs', 'ctimeMs'].every(key => known[key] === stat[key])
            ? known.verification : { valid: null, error: null };
    }

    function backupExtension(config = getActiveConfig() || loadDatabaseConfig()) {
        return dialectName(config) === 'mysql' ? '.sql.gz' : '.db';
    }

    function backupMatchesConfig(filename, config = getActiveConfig() || loadDatabaseConfig()) {
        const lower = String(filename || '').toLowerCase();
        return lower.endsWith(backupExtension(config));
    }

    function ensureBackupDiskSpace(directory, pendingBytes = 0) {
        return ensureDiskSpace([{ directory, bytes: pendingBytes }], BACKUP_MIN_FREE_BYTES);
    }

    async function getDatabaseBackupSpaceEstimate() {
        const db = await getDb();
        const config = getActiveConfig() || loadDatabaseConfig();
        if (dialectName(config) === 'sqlite') {
            const stat = await fs.promises.stat(config.filename);
            let walBytes = 0;
            try { walBytes = (await fs.promises.stat(`${config.filename}-wal`)).size; }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
            return Math.max(1024 * 1024, (stat.size + walBytes) * 2);
        }
        // SQL dumps expand binary/text escaping. Use a conservative uncompressed
        // allowance instead of assuming yesterday's compressed dump is sufficient.
        const row = await db.get('SELECT COALESCE(SUM(data_length + index_length), 0) AS bytes FROM information_schema.tables WHERE table_schema = ?', [config.database]);
        return Math.max(16 * 1024 * 1024, Number(row?.bytes || 0) * 4);
    }

    function databaseBackupArtifactPaths(filename) {
        const resolved = path.resolve(filename);
        const lower = resolved.toLowerCase();
        if (!lower.endsWith('.db') && !lower.includes('.db.')) return [resolved];
        return [resolved, ...SQLITE_BACKUP_SIDECAR_SUFFIXES.map(suffix => `${resolved}${suffix}`)];
    }

    function removeDatabaseBackupArtifacts(filename) {
        const artifacts = databaseBackupArtifactPaths(filename);
        let bytes = 0;
        const errors = [];
        for (const artifact of artifacts) {
            try {
                if (fs.existsSync(artifact)) bytes += Number(fs.statSync(artifact).size || 0);
            } catch (error) {
                errors.push({ filename: path.basename(artifact), error: error.message });
            }
        }
        for (const artifact of artifacts) {
            try {
                fs.rmSync(artifact, { force: true });
            } catch (error) {
                errors.push({ filename: path.basename(artifact), error: error.message });
            }
        }
        return { bytes, errors, primaryExists: fs.existsSync(artifacts[0]) };
    }

    function pruneOrphanBackupArtifacts() {
        ensureDirectory(BACKUP_DIR);
        const now = Date.now();
        let deletedCount = 0;
        let deletedBytes = 0;
        const errors = [];
        const removedBases = new Set();
        const entries = fs.readdirSync(BACKUP_DIR, { withFileTypes: true }).filter(entry => entry.isFile());
        for (const entry of entries) {
            const filename = entry.name;
            const lower = filename.toLowerCase();
            const isTemporary = /\.db\.[^.]+\.tmp$|\.sql\.gz\.[^.]+\.tmp$/i.test(filename);
            const sidecarSuffix = SQLITE_BACKUP_SIDECAR_SUFFIXES.find(suffix => lower.endsWith(suffix));
            if (!isTemporary && !sidecarSuffix) continue;
            const fullPath = path.join(BACKUP_DIR, filename);
            let ageMs = 0;
            try { ageMs = now - fs.statSync(fullPath).mtimeMs; } catch (error) { continue; }
            if (ageMs < BACKUP_ORPHAN_GRACE_MS) continue;
            const basePath = isTemporary
                ? fullPath
                : fullPath.slice(0, -sidecarSuffix.length);
            if (!isTemporary && fs.existsSync(basePath)) continue;
            if (removedBases.has(basePath)) continue;
            const removed = removeDatabaseBackupArtifacts(basePath);
            if (removed.primaryExists) continue;
            removedBases.add(basePath);
            deletedCount += 1;
            deletedBytes += removed.bytes;
            errors.push(...removed.errors);
        }
        return { deletedCount, deletedBytes, errors };
    }

    function listDatabaseBackups({ validate = true } = {}) {
        ensureDirectory(BACKUP_DIR);
        return fs.readdirSync(BACKUP_DIR, { withFileTypes: true })
            .filter(entry => entry.isFile() && backupMatchesConfig(entry.name))
            .map(entry => path.join(BACKUP_DIR, entry.name))
            .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs || path.basename(b).localeCompare(path.basename(a)))
            .map(filename => {
                const verification = validate
                    ? (backupExtension() === '.db' ? verifySqliteFile(filename) : knownMysqlBackupVerification(filename))
                    : { valid: null, error: null };
                return backupDescriptor(filename, verification);
            });
    }

    function resolveDatabaseBackupPath(filename) {
        const name = path.basename(String(filename || ''));
        if (!name || name !== filename || !backupMatchesConfig(name)) {
            throw new Error('备份文件名不合法');
        }
        const resolved = path.join(BACKUP_DIR, name);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
            throw new Error('备份文件不存在');
        }
        return resolved;
    }

    async function deleteDatabaseBackup(filename) {
        if (backupPromise) await backupPromise;
        const resolved = resolveDatabaseBackupPath(filename);
        const name = path.basename(resolved);
        if (protectedBackupFiles.has(name)) {
            throw new Error('该备份正在用于恢复，暂时不能删除');
        }

        const removed = removeDatabaseBackupArtifacts(resolved);
        if (removed.primaryExists) throw new Error('备份文件删除失败');
        if (removed.errors.length) {
            throw new Error(`备份附属文件删除不完整：${removed.errors.map(item => item.error).join('；')}`);
        }
        if (lastBackup?.filename === name) lastBackup = null;
        return {
            success: true,
            deleted: { filename: name, size: removed.bytes },
            status: getDatabaseBackupStatus()
        };
    }

    function latestRecoverySource() {
        const backup = listDatabaseBackups({ validate: true }).find(item => item.valid);
        if (backup) return { type: 'backup', filename: path.join(BACKUP_DIR, backup.filename) };

        const template = process.env.SQLITE_RECOVERY_TEMPLATE
            ? path.resolve(process.env.SQLITE_RECOVERY_TEMPLATE)
            : '';
        if (template && verifySqliteFile(template).valid) {
            return { type: 'template', filename: template };
        }
        return null;
    }

    function removeSqliteSidecars(filename) {
        for (const suffix of SQLITE_BACKUP_SIDECAR_SUFFIXES) {
            try { fs.rmSync(`${filename}${suffix}`, { force: true }); } catch (error) { /* ignore */ }
        }
    }

    async function installSqliteCopy(source, destination) {
        await fs.promises.mkdir(path.dirname(destination), { recursive: true });
        const temporary = `${destination}.restore-${process.pid}-${Date.now()}.tmp`;
        try {
            await copyAndHash(source, temporary, (await fs.promises.stat(source)).size);
            const verification = verifySqliteFile(temporary);
            if (!verification.valid) throw new Error(`恢复源无效: ${verification.error}`);
            removeSqliteSidecars(destination);
            await fs.promises.rename(temporary, destination);
        } finally {
            removeDatabaseBackupArtifacts(temporary);
        }
    }

    function quarantineSqliteFiles(filename, label = 'corrupt') {
        ensureDirectory(RECOVERY_DIR);
        const token = timestampToken();
        const moved = [];
        for (const suffix of ['', '-wal', '-shm']) {
            const source = `${filename}${suffix}`;
            if (!fs.existsSync(source)) continue;
            const destination = path.join(
                RECOVERY_DIR,
                `${path.basename(filename)}${suffix}.${token}.${label}`
            );
            fs.renameSync(source, destination);
            moved.push({ source, destination });
        }
        return moved;
    }

    function isLegacyDemoDatabase(db) {
        try {
            const devices = db.prepare('SELECT id FROM devices ORDER BY id').all().map(row => String(row.id));
            const expectedIds = Array.from({ length: 20 }, (_, index) => `Furnace_${String(index + 1).padStart(2, '0')}`);
            const pointCount = Number(db.prepare('SELECT COUNT(*) AS count FROM data_points').get()?.count || 0);
            const lineCount = Number(db.prepare('SELECT COUNT(*) AS count FROM `lines`').get()?.count || 0);
            return devices.length === expectedIds.length
                && devices.every((id, index) => id === expectedIds[index])
                && pointCount <= 1
                && lineCount === 4;
        } catch (error) {
            return false;
        }
    }

    function isDeliverableTemplate(filename) {
        const verification = verifySqliteFile(filename);
        if (!verification.valid) return false;
        const Database = getSqliteDatabase();
        let db;
        try {
            db = new Database(filename, { readonly: true, fileMustExist: true });
            const devices = Number(db.prepare('SELECT COUNT(*) AS count FROM devices').get()?.count || 0);
            const points = Number(db.prepare('SELECT COUNT(*) AS count FROM data_points').get()?.count || 0);
            return devices > 0 && points > 0 && !isLegacyDemoDatabase(db);
        } catch (error) {
            return false;
        } finally {
            try { db?.close(); } catch (error) { /* ignore */ }
        }
    }

    async function upgradeLegacyDemoDatabase(filename) {
        const template = process.env.SQLITE_UPGRADE_TEMPLATE
            ? path.resolve(process.env.SQLITE_UPGRADE_TEMPLATE)
            : '';
        if (!template || !fs.existsSync(filename) || path.resolve(filename) === template) return null;
        if (!isDeliverableTemplate(template)) {
            console.warn(`[DB] 跳过旧演示库迁移：交付模板无效或缺少设备/点位配置 (${template})`);
            return null;
        }

        const Database = getSqliteDatabase();
        let current;
        try {
            current = new Database(filename, { readonly: true, fileMustExist: true });
            sqliteQuickCheck(current);
            if (!isLegacyDemoDatabase(current)) return null;
        } finally {
            try { current?.close(); } catch (error) { /* ignore */ }
        }

        ensureDirectory(BACKUP_DIR);
        const backupName = `factory-before-template-upgrade-${timestampToken()}.db`;
        const backupPath = path.join(BACKUP_DIR, backupName);
        const temporaryBackup = `${backupPath}.tmp`;
        let source;
        try {
            source = new Database(filename, { fileMustExist: true });
            await source.backup(temporaryBackup);
        } finally {
            try { source?.close(); } catch (error) { /* ignore */ }
        }
        const backupVerification = verifySqliteFile(temporaryBackup);
        if (!backupVerification.valid) {
            removeDatabaseBackupArtifacts(temporaryBackup);
            throw new Error(`旧演示数据库备份校验失败: ${backupVerification.error}`);
        }
        fs.renameSync(temporaryBackup, backupPath);
        removeDatabaseBackupArtifacts(temporaryBackup);
        await installSqliteCopy(template, filename);
        const migration = {
            reason: 'legacy_demo_upgrade',
            sourceType: 'delivery_template',
            source: path.basename(template),
            backup: backupName,
            recoveredAt: new Date().toISOString()
        };
        console.warn(`[DB] 已备份并迁移旧演示数据库：${backupName} -> ${path.basename(template)}`);
        return migration;
    }

    async function openSqliteWithRecovery(filename) {
        const Database = getSqliteDatabase();
        const resolved = path.resolve(filename);
        ensureDirectory(path.dirname(resolved));

        if (!fs.existsSync(resolved)) {
            const recoverySource = latestRecoverySource();
            if (recoverySource) {
                await installSqliteCopy(recoverySource.filename, resolved);
                lastRecovery = {
                    reason: 'database_missing',
                    sourceType: recoverySource.type,
                    source: path.basename(recoverySource.filename),
                    recoveredAt: new Date().toISOString()
                };
            }
        }

        if (fs.existsSync(resolved)) {
            try {
                const migration = await upgradeLegacyDemoDatabase(resolved);
                if (migration) lastRecovery = migration;
            } catch (error) {
                console.warn(`[DB] 旧演示库自动迁移失败，继续保留原数据库: ${error.message}`);
            }
        }

        let db;
        try {
            db = new Database(resolved);
            return configureSqlite(db);
        } catch (error) {
            try { db?.close(); } catch (closeError) { /* ignore */ }
            const recoverySource = latestRecoverySource();
            if (!recoverySource) {
                throw new Error(`SQLite 数据库损坏且没有有效备份: ${error.message}`);
            }

            const quarantined = quarantineSqliteFiles(resolved, 'corrupt');
            await installSqliteCopy(recoverySource.filename, resolved);
            db = configureSqlite(new Database(resolved));
            lastRecovery = {
                reason: 'integrity_failure',
                sourceType: recoverySource.type,
                source: path.basename(recoverySource.filename),
                quarantined: quarantined.map(item => path.basename(item.destination)),
                recoveredAt: new Date().toISOString(),
                error: error.message
            };
            console.warn(`[DB] 主数据库损坏，已从${recoverySource.type === 'backup' ? '备份' : '模板'}恢复: ${recoverySource.filename}`);
            return db;
        }
    }

    function parseBackupRetentionDays(value) {
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < BACKUP_RETENTION_DAYS_MIN || parsed > BACKUP_RETENTION_DAYS_MAX) {
            throw new Error(`备份保留天数必须是 ${BACKUP_RETENTION_DAYS_MIN}-${BACKUP_RETENTION_DAYS_MAX} 之间的整数`);
        }
        return parsed;
    }

    async function saveDatabaseBackupPolicy(input = {}) {
        if (backupPromise) await backupPromise;
        const retentionDays = parseBackupRetentionDays(input.retentionDays ?? input.backupRetentionDays);
        ensureDataDir();
        const current = loadDatabaseConfig();
        const next = normalizeConfig({ ...current, backupRetentionDays: retentionDays });
        if (!['sqlite', 'mysql'].includes(dialectName(next))) {
            throw new Error('当前数据库类型暂不支持本地文件备份保留策略');
        }
        writeDatabaseConfig(next);
        const activeConfig = getActiveConfig();
        if (activeConfig) setActiveConfig({ ...activeConfig, backupRetentionDays: retentionDays });
        const cleanup = await pruneDatabaseBackups({ retentionDays, reason: 'policy-save' });
        return {
            config: { retentionDays },
            cleanup,
            status: getDatabaseBackupStatus()
        };
    }

    function databaseBackupRetentionDays(config = getActiveConfig() || loadDatabaseConfig()) {
        return boundedInteger(
            config?.backupRetentionDays,
            BACKUP_RETENTION_DAYS_DEFAULT,
            BACKUP_RETENTION_DAYS_MIN,
            BACKUP_RETENTION_DAYS_MAX
        );
    }

    function protectedDatabaseBackupNames(backups) {
        const names = new Set(protectedBackupFiles);
        if (backups[0]?.filename) names.add(backups[0].filename);
        const latestValid = backups.find(backup => backup.valid === true);
        if (latestValid?.filename) names.add(latestValid.filename);
        return names;
    }

    function pruneDatabaseBackups(options = {}) {
        const cleanup = backupCleanupPromise.catch(() => {}).then(() => pruneDatabaseBackupsUnlocked(options));
        backupCleanupPromise = cleanup;
        return cleanup;
    }

    async function pruneDatabaseBackupsUnlocked(options = {}) {
        const retentionDays = boundedInteger(
            options.retentionDays,
            databaseBackupRetentionDays(),
            BACKUP_RETENTION_DAYS_MIN,
            BACKUP_RETENTION_DAYS_MAX
        );
        const cutoffMs = Date.now() - retentionDays * DAY_MS;
        const backups = listDatabaseBackups({ validate: false });
        // Filesystem timestamp granularity (or a clock change) must not let an
        // older file displace the snapshot just completed by this operation.
        // Treat the explicitly verified new artifact as newest for this prune.
        if (options.verifiedFilename) backups.sort((a, b) => Number(b.filename === options.verifiedFilename) - Number(a.filename === options.verifiedFilename));
        // A gzip header alone cannot prove a recovery point is usable. Fully verify
        // newest candidates, stopping at the first good file instead of scanning all
        // historical backups on every export. Newly written backups are already verified.
        for (const backup of backups) {
            const filename = path.join(BACKUP_DIR, backup.filename);
            const verification = backup.filename === options.verifiedFilename
                ? { valid: true, error: null }
                : (backupExtension() === '.db' ? verifySqliteFile(filename) : await verifyMysqlDumpFile(filename));
            backup.valid = verification.valid;
            backup.error = verification.error || null;
            if (backupExtension() !== '.db' && fs.existsSync(filename)) rememberBackupVerification(filename, verification);
            if (verification.valid) break;
        }
        const protectedNames = protectedDatabaseBackupNames(backups);
        if (!backups.some(backup => backup.valid === true)) {
            for (const backup of backups) protectedNames.add(backup.filename);
        }
        const deletedNames = new Set();
        const deleted = [];
        const errors = [];

        const remainingBackups = () => backups.filter(backup => !deletedNames.has(backup.filename));
        const removeBackup = (backup, cause) => {
            if (!backup || protectedNames.has(backup.filename) || protectedBackupFiles.has(backup.filename) || deletedNames.has(backup.filename)) return false;
            const removed = removeDatabaseBackupArtifacts(path.join(BACKUP_DIR, backup.filename));
            if (!removed.primaryExists) {
                deletedNames.add(backup.filename);
                deleted.push({ filename: backup.filename, size: removed.bytes, cause });
                errors.push(...removed.errors);
                return true;
            }
            errors.push(...removed.errors, { filename: backup.filename, error: '主备份文件删除后仍存在' });
            return false;
        };

        for (const backup of [...backups].reverse()) {
            const createdAt = Date.parse(backup.createdAt);
            if (Number.isFinite(createdAt) && createdAt < cutoffMs) removeBackup(backup, 'expired');
        }

        let retained = remainingBackups();
        for (const backup of [...retained].reverse()) {
            if (retained.length <= BACKUP_RETENTION) break;
            if (removeBackup(backup, 'count-limit')) retained = remainingBackups();
        }

        retained = remainingBackups();
        let totalBytes = retained.reduce((sum, backup) => sum + Number(backup.size || 0), 0);
        for (const backup of [...retained].reverse()) {
            if (totalBytes <= BACKUP_MAX_TOTAL_BYTES) break;
            if (removeBackup(backup, 'size-limit')) totalBytes -= Number(backup.size || 0);
        }

        const orphanCleanup = backupPromise ? { deletedCount: 0, deletedBytes: 0, errors: [] } : pruneOrphanBackupArtifacts();
        const remaining = remainingBackups();
        lastBackupCleanup = {
            at: new Date().toISOString(),
            reason: String(options.reason || 'automatic'),
            retentionDays,
            deletedCount: deleted.length,
            deletedBytes: deleted.reduce((sum, backup) => sum + backup.size, 0),
            orphanDeletedCount: orphanCleanup.deletedCount,
            orphanDeletedBytes: orphanCleanup.deletedBytes,
            remainingCount: remaining.length,
            remainingBytes: remaining.reduce((sum, backup) => sum + Number(backup.size || 0), 0),
            deleted,
            errors: [...errors, ...orphanCleanup.errors]
        };
        if (errors.length) {
            console.warn(`[DB] 有 ${errors.length} 个过期备份清理失败: ${errors.map(item => `${item.filename}: ${item.error}`).join('；')}`);
        }
        return lastBackupCleanup;
    }

    async function createDatabaseBackup(reason = 'manual') {
        if (backupPromise) return backupPromise;

        backupPromise = (async () => {
            await getDb();
            ensureDirectory(BACKUP_DIR);
            await ensureBackupDiskSpace(BACKUP_DIR, await getDatabaseBackupSpaceEstimate());
            const safeReason = sanitizeBackupReason(reason);
            const isMysql = dialectName() === 'mysql';
            if (!isMysql && (dialectName() !== 'sqlite' || !getSqliteDb())) {
                throw new Error('自动文件备份当前支持 SQLite 和 MySQL 数据库');
            }
            const filename = `factory-${timestampToken()}-${safeReason}${isMysql ? '.sql.gz' : '.db'}`;
            const destination = path.join(BACKUP_DIR, filename);
            const temporary = `${destination}.${process.pid}.tmp`;
            fs.rmSync(temporary, { force: true });

            try {
                let verification;
                if (isMysql) {
                    let serverVersion = '';
                    try { serverVersion = String((await makeDbClient().get('SELECT VERSION() AS version'))?.version || ''); } catch (error) { /* tool selection can fall back */ }
                    await createMysqlDump(getActiveConfig(), temporary, { serverVersion });
                    verification = await verifyMysqlDumpFile(temporary);
                } else {
                    await withSqliteConnection(connection => connection.backup(temporary));
                    verification = verifySqliteFile(temporary);
                }
                if (!verification.valid) throw new Error(verification.error);
                fs.renameSync(temporary, destination);
                if (isMysql) rememberBackupVerification(destination, verification);
                await pruneDatabaseBackups({ reason: `backup-${safeReason}`, verifiedFilename: filename });
                lastBackup = {
                    ...backupDescriptor(destination, { valid: true }),
                    reason: safeReason
                };
                lastBackupError = null;
                console.log(`[DB] ${isMysql ? 'MySQL' : 'SQLite'} 备份完成: ${destination}`);
                return lastBackup;
            } catch (error) {
                lastBackupError = { at: new Date().toISOString(), reason: safeReason, error: error.message };
                throw error;
            } finally {
                removeDatabaseBackupArtifacts(temporary);
            }
        })().finally(() => {
            backupPromise = null;
        });

        return backupPromise;
    }

    async function importDatabaseBackupFile(sourceFilename, reason = 'site-import') {
        await getDb();
        const source = path.resolve(String(sourceFilename || ''));
        const isMysql = dialectName() === 'mysql';
        if (!isMysql && dialectName() !== 'sqlite') {
            throw new Error('外部文件恢复当前支持 SQLite 和 MySQL 数据库');
        }
        const expectedExtension = isMysql ? '.sql.gz' : '.db';
        if (!source.toLowerCase().endsWith(expectedExtension)) {
            throw new Error(`导入备份格式与当前 ${isMysql ? 'MySQL' : 'SQLite'} 数据库不匹配`);
        }
        ensureDirectory(BACKUP_DIR);
        const sourceSize = (await fs.promises.stat(source)).size;
        await ensureBackupDiskSpace(BACKUP_DIR, sourceSize);
        const safeReason = sanitizeBackupReason(reason);
        const filename = `factory-${timestampToken()}-${safeReason}${expectedExtension}`;
        const destination = path.join(BACKUP_DIR, filename);
        const temporary = `${destination}.${process.pid}.tmp`;
        fs.rmSync(temporary, { force: true });

        try {
            await copyAndHash(source, temporary, sourceSize);
            const copiedVerification = isMysql ? await verifyMysqlDumpFile(temporary) : verifySqliteFile(temporary);
            if (!copiedVerification.valid) throw new Error(`导入数据库完整性检查失败: ${copiedVerification.error}`);
            fs.renameSync(temporary, destination);
            if (isMysql) rememberBackupVerification(destination, copiedVerification);
            await pruneDatabaseBackups({ reason: `import-${safeReason}`, verifiedFilename: filename });
            return {
                ...backupDescriptor(destination, { valid: true }),
                reason: safeReason
            };
        } finally {
            removeDatabaseBackupArtifacts(temporary);
        }
    }

    async function restoreMysqlDatabaseBackup(filename) {
        const source = resolveDatabaseBackupPath(filename);
        const config = { ...getActiveConfig() };
        ensureDirectory(RECOVERY_DIR);
        const sourceSize = (await fs.promises.stat(source)).size;
        await ensureDiskSpace([
            { directory: RECOVERY_DIR, bytes: sourceSize },
            { directory: BACKUP_DIR, bytes: await getDatabaseBackupSpaceEstimate() }
        ], BACKUP_MIN_FREE_BYTES);
        const restoreSource = path.join(RECOVERY_DIR, `restore-source-${timestampToken()}-${process.pid}.sql.gz`);
        fs.rmSync(restoreSource, { force: true });
        let protectedRollbackName;
        let mutationStarted = false;

        try {
            await copyAndHash(source, restoreSource, sourceSize);
            const copiedVerification = await verifyMysqlDumpFile(restoreSource);
            if (!copiedVerification.valid) throw new Error(`恢复源复制后校验失败: ${copiedVerification.error}`);

            const rollback = await createDatabaseBackup('before-restore');
            protectedRollbackName = rollback.filename;
            protectedBackupFiles.add(protectedRollbackName);
            const rollbackSource = path.join(BACKUP_DIR, rollback.filename);
            let serverVersion = '';
            try { serverVersion = String((await makeDbClient().get('SELECT VERSION() AS version'))?.version || ''); } catch (error) { /* tool selection can fall back */ }
            await closeDb();

            try {
                mutationStarted = true;
                await restoreMysqlDump(config, restoreSource, { serverVersion });
                await getDb();
                const requiredTable = await makeDbClient().get('SELECT COUNT(*) AS cnt FROM settings');
                if (!requiredTable || Number(requiredTable.cnt) < 1) throw new Error('恢复后的 MySQL 数据库缺少系统设置');
                lastRecovery = {
                    reason: 'manual_restore',
                    sourceType: 'backup',
                    source: path.basename(source),
                    recoveredAt: new Date().toISOString()
                };
                return { success: true, recovery: lastRecovery, rollback };
            } catch (error) {
                await closeDb();
                try {
                    await restoreMysqlDump(config, rollbackSource, { serverVersion });
                    await getDb();
                } catch (rollbackError) {
                    throw new Error(`${error.message}；自动回滚也失败：${rollbackError.message}`);
                }
                error.databaseRollbackCompleted = true;
                throw error;
            }
        } catch (error) {
            if (!mutationStarted) error.databaseRollbackCompleted = true;
            throw error;
        } finally {
            if (protectedRollbackName) protectedBackupFiles.delete(protectedRollbackName);
            fs.rmSync(restoreSource, { force: true });
        }
    }

    async function restoreDatabaseBackup(filename) {
        if (databaseRestoreActive) throw new Error('数据库正在恢复，请稍后再试');
        databaseRestoreActive = true;
        const protectedName = path.basename(String(filename || ''));
        let protectedRollbackName;
        let mutationStarted = false;
        if (protectedName && protectedName === filename) protectedBackupFiles.add(protectedName);
        try {
            await getDb();
            if (dialectName() === 'mysql') return await restoreMysqlDatabaseBackup(filename);
            if (dialectName() !== 'sqlite') throw new Error('文件恢复当前支持 SQLite 和 MySQL 数据库');

            if (backupPromise) await backupPromise;
            const source = resolveDatabaseBackupPath(filename);
            const target = path.resolve(getActiveConfig().filename || DEFAULT_CONFIG.filename);
            ensureDirectory(RECOVERY_DIR);
            const sourceSize = (await fs.promises.stat(source)).size;
            await ensureDiskSpace([
                { directory: RECOVERY_DIR, bytes: sourceSize },
                { directory: path.dirname(target), bytes: sourceSize },
                { directory: BACKUP_DIR, bytes: await getDatabaseBackupSpaceEstimate() }
            ], BACKUP_MIN_FREE_BYTES);
            const restoreSource = path.join(RECOVERY_DIR, `restore-source-${timestampToken()}-${process.pid}.db`);
            fs.rmSync(restoreSource, { force: true });

            try {
                // Keep the selected source outside the rotating backup directory. With a
                // retention of 1, creating the rollback backup below would otherwise
                // prune the very file we are about to restore.
                await copyAndHash(source, restoreSource, sourceSize);
                const copiedVerification = verifySqliteFile(restoreSource, { requireApplicationSchema: true });
                if (!copiedVerification.valid) throw new Error(`恢复源复制后校验失败: ${copiedVerification.error}`);

                const rollback = await createDatabaseBackup('before-restore');
                protectedRollbackName = rollback.filename;
                protectedBackupFiles.add(protectedRollbackName);
                await closeDb();

                try {
                    mutationStarted = true;
                    quarantineSqliteFiles(target, 'before-restore');
                    await installSqliteCopy(restoreSource, target);
                    await getDb();
                    lastRecovery = {
                        reason: 'manual_restore',
                        sourceType: 'backup',
                        source: path.basename(source),
                        recoveredAt: new Date().toISOString()
                    };
                    return { success: true, recovery: lastRecovery, rollback };
                } catch (error) {
                    await closeDb();
                    await installSqliteCopy(path.join(BACKUP_DIR, rollback.filename), target);
                    await getDb();
                    error.databaseRollbackCompleted = true;
                    throw error;
                }
            } finally {
                fs.rmSync(restoreSource, { force: true });
            }
        } catch (error) {
            if (!mutationStarted && dialectName() !== 'mysql') error.databaseRollbackCompleted = true;
            throw error;
        } finally {
            if (protectedName) protectedBackupFiles.delete(protectedName);
            if (protectedRollbackName) protectedBackupFiles.delete(protectedRollbackName);
            databaseRestoreActive = false;
        }
    }

    function getDatabaseBackupStatus(options = {}) {
        const config = getActiveConfig() || loadDatabaseConfig();
        const type = dialectName(config);
        const mysqlTools = type === 'mysql' ? resolveMysqlTools() : null;
        const supported = type === 'sqlite' || (type === 'mysql' && mysqlTools.available);
        const retentionDays = databaseBackupRetentionDays(config);
        const backups = supported ? listDatabaseBackups({ validate: options.validate !== false }) : [];
        const totalBackupBytes = backups.reduce((sum, backup) => sum + Number(backup.size || 0), 0);
        const cutoffMs = Date.now() - retentionDays * DAY_MS;
        const protectedNames = protectedDatabaseBackupNames(backups);
        const expiredCount = backups.filter(backup => {
            const createdAt = Date.parse(backup.createdAt);
            return Number.isFinite(createdAt) && createdAt < cutoffMs && !protectedNames.has(backup.filename);
        }).length;
        return {
            type,
            supported,
            automatic: supported,
            intervalMs: BACKUP_INTERVAL_MS,
            retention: BACKUP_RETENTION,
            retentionDays,
            retentionDaysMin: BACKUP_RETENTION_DAYS_MIN,
            retentionDaysMax: BACKUP_RETENTION_DAYS_MAX,
            cleanupIntervalMs: BACKUP_PRUNE_INTERVAL_MS,
            maxTotalBytes: BACKUP_MAX_TOTAL_BYTES,
            storagePolicy: BACKUP_STORAGE_POLICY,
            totalBackupBytes,
            expiredCount,
            newestBackup: backups[0] || null,
            oldestBackup: backups[backups.length - 1] || null,
            directory: BACKUP_DIR,
            lastBackup,
            lastBackupError,
            lastCleanup: lastBackupCleanup,
            lastRecovery,
            toolAvailable: type !== 'mysql' || mysqlTools.available,
            toolError: type === 'mysql' ? mysqlTools.error : null,
            backups
        };
    }

    async function startDatabaseMaintenance() {
        await getDb();
        if (backupTimer) clearInterval(backupTimer);
        backupTimer = null;
        if (dialectName() === 'sqlite' || dialectName() === 'mysql') {
            await pruneDatabaseBackups({ reason: 'startup' });
            backupTimer = setInterval(() => {
                pruneDatabaseBackups({ reason: 'scheduled' }).catch(error => {
                    console.error('[DB] 定时清理过期备份失败:', error.message);
                });
            }, BACKUP_PRUNE_INTERVAL_MS);
            backupTimer.unref?.();
        }
        // 自动备份的连接选择、周期和外部只读库统一由 dataSources 服务调度。
        // 这里仍保留手工备份、恢复、退出前一致性备份，以及过期文件清理能力。
        return getDatabaseBackupStatus();
    }

    async function stopDatabaseMaintenance(options = {}) {
        if (backupTimer) {
            clearInterval(backupTimer);
            backupTimer = null;
        }
        if (options.backup !== false && getSqliteDb() && dialectName() === 'sqlite') {
            try {
                await createDatabaseBackup(options.reason || 'shutdown');
            } catch (error) {
                console.error('[DB] 退出备份失败:', error.message);
            }
        } else if (options.backup !== false && getPool() && dialectName() === 'mysql') {
            try {
                await createDatabaseBackup(options.reason || 'shutdown');
            } catch (error) {
                console.error('[DB] 退出备份失败:', error.message);
            }
        }
        if (backupPromise) await backupPromise;
        await backupCleanupPromise.catch(() => {});
    }

    return {
        sqliteQuickCheck,
        verifySqliteFile,
        configureSqlite,
        openSqliteWithRecovery,
        createDatabaseBackup,
        importDatabaseBackupFile,
        restoreDatabaseBackup,
        deleteDatabaseBackup,
        getDatabaseBackupStatus,
        getDatabaseBackupSpaceEstimate,
        saveDatabaseBackupPolicy,
        resolveDatabaseBackupPath,
        startDatabaseMaintenance,
        stopDatabaseMaintenance
    };
}

module.exports = { createBackupManager };
