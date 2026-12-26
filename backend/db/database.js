const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { resolveBackupBudget, GiB } = require('../utils/backupStorage');
const { orderedReleases, orderedRows } = require('../utils/orderedReleases');
const { acquireMysqlConnection, MysqlSession } = require('../utils/mysqlRuntimeSafety');
const {
    buildDocumentFromLegacy,
    isCanonicalDocument,
    safeJsonParse: parseDashboardJson
} = require('../utils/dashboardDocument');
const {
    migrateSpatialHierarchyV2,
    migrateDefaultFurnacesToNativeModel,
    mergeWidgetDefaultConfig
} = require('./spatialMigrations');
const { createSchemaManager } = require('./schema');
const { createBackupManager } = require('./backupManager');
const { verifyMysqlDumpFile } = require('../services/mysqlBackup');

const DATA_DIR = process.env.APP_DATA_DIR
    ? path.resolve(process.env.APP_DATA_DIR)
    : path.join(__dirname, '..', 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'database-config.json');
const BACKUP_DIR = path.resolve(process.env.DB_BACKUP_DIR || path.join(DATA_DIR, 'backups'));
const RECOVERY_DIR = path.resolve(process.env.DB_RECOVERY_DIR || path.join(DATA_DIR, 'recovery'));
const BACKUP_INTERVAL_MS = positiveInteger(process.env.DB_BACKUP_INTERVAL_MS, 6 * 60 * 60 * 1000);
const BACKUP_RETENTION_DAYS_MIN = 1;
const BACKUP_RETENTION_DAYS_MAX = 3650;
const BACKUP_RETENTION_DAYS_DEFAULT = boundedInteger(
    process.env.DB_BACKUP_RETENTION_DAYS,
    30,
    BACKUP_RETENTION_DAYS_MIN,
    BACKUP_RETENTION_DAYS_MAX
);
// 兼容旧部署中的“保留份数”环境变量，同时把默认上限放宽；主清理策略改为按天数。
const BACKUP_RETENTION = positiveInteger(process.env.DB_BACKUP_RETENTION, 1000);
const BACKUP_STORAGE_POLICY = resolveBackupBudget({
    dataDir: DATA_DIR, directory: BACKUP_DIR, kind: 'database',
    envValue: process.env.DB_BACKUP_MAX_TOTAL_BYTES, defaultBytes: 2 * GiB,
    matches: name => /\.(db|sql\.gz)$/i.test(name)
});
const BACKUP_MAX_TOTAL_BYTES = BACKUP_STORAGE_POLICY.maxTotalBytes;
const BACKUP_MIN_FREE_BYTES = positiveInteger(process.env.DB_BACKUP_MIN_FREE_BYTES, 512 * 1024 * 1024);
const BACKUP_PRUNE_INTERVAL_MS = positiveInteger(process.env.DB_BACKUP_PRUNE_INTERVAL_MS, 6 * 60 * 60 * 1000);
const BACKUP_ORPHAN_GRACE_MS = positiveInteger(process.env.DB_BACKUP_ORPHAN_GRACE_MS, 60 * 60 * 1000);
const DAY_MS = 24 * 60 * 60 * 1000;
const SQLITE_BACKUP_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'];

const DEFAULT_CONFIG = {
    type: 'mysql',
    host: '127.0.0.1',
    port: 3307,
    user: 'root',
    password: 'root',
    database: 'dongtai_daping',
    filename: path.join(DATA_DIR, 'factory.db'),
    backupRetentionDays: BACKUP_RETENTION_DAYS_DEFAULT,
    encrypt: false,
    trustServerCertificate: true
};

let pool;
let sqliteDb;
let activeConfig;
let initPromise;
let closePromise;
let sqliteOperationQueue = Promise.resolve();
const sqliteTransactionContext = new AsyncLocalStorage();
const telemetryWorker = require('node:worker_threads').workerData?.role === 'collector-telemetry-writer';
let lastInitError = null;
let lastRuntimeDatabaseError = null;
let databaseReady = false;
let mysqlDriver;
let pgDriver;
let sqlserverDriver;
let sqliteDriver;

function positiveInteger(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : fallback;
}

function boundedInteger(value, fallback, minimum, maximum) {
    if (value === undefined || value === null || String(value).trim() === '') return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(maximum, Math.max(minimum, Math.round(parsed)));
}

function getMysql() {
    if (!mysqlDriver) mysqlDriver = require('mysql2/promise');
    return mysqlDriver;
}

function getPgPool() {
    if (!pgDriver) pgDriver = require('pg').Pool;
    return pgDriver;
}

function getSqlServer() {
    if (!sqlserverDriver) sqlserverDriver = require('mssql');
    return sqlserverDriver;
}

function getSqliteDatabase() {
    if (!sqliteDriver) sqliteDriver = require('better-sqlite3');
    return sqliteDriver;
}

function ensureDataDir() {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function ensureDirectory(directory) {
    fs.mkdirSync(directory, { recursive: true });
    return directory;
}

const {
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
} = createBackupManager({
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
    getActiveConfig: () => activeConfig,
    setActiveConfig: next => { activeConfig = next; },
    getPool: () => pool,
    getSqliteDb: () => sqliteDb,
    getDb,
    closeDb,
    makeDbClient,
    withSqliteConnection
});

const { initTables } = createSchemaManager({
    dialectName,
    quoteIdentifier,
    tableName,
    rawQuery,
    queryMysql,
    getActiveConfig: () => activeConfig,
    getPool: () => pool,
    getSqliteDb: () => sqliteDb
});

function readStoredConfig() {
    ensureDataDir();
    if (!fs.existsSync(CONFIG_PATH)) return {};
    try {
        return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (e) {
        console.warn('[DB] database-config.json 读取失败，使用默认配置:', e.message);
        return {};
    }
}

function parseJsonObject(value, fallback = {}) {
    if (!value) return fallback;
    if (typeof value === 'object' && !Array.isArray(value)) return value;
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
    } catch (e) {
        return fallback;
    }
}

function loadDatabaseConfig() {
    const stored = readStoredConfig();
    const merged = { ...DEFAULT_CONFIG, ...stored };
    if (process.env.DB_TYPE) merged.type = process.env.DB_TYPE;
    if (process.env.MYSQL_HOST || process.env.DB_HOST) merged.host = process.env.MYSQL_HOST || process.env.DB_HOST;
    if (process.env.MYSQL_PORT || process.env.DB_PORT) merged.port = Number(process.env.MYSQL_PORT || process.env.DB_PORT);
    if (process.env.MYSQL_USER || process.env.DB_USER) merged.user = process.env.MYSQL_USER || process.env.DB_USER;
    if (process.env.MYSQL_PASSWORD || process.env.DB_PASSWORD) merged.password = process.env.MYSQL_PASSWORD || process.env.DB_PASSWORD;
    if (process.env.MYSQL_DATABASE || process.env.DB_NAME) merged.database = process.env.MYSQL_DATABASE || process.env.DB_NAME;
    if (process.env.SQLITE_FILE) merged.filename = process.env.SQLITE_FILE;
    if (process.env.DB_BACKUP_RETENTION_DAYS) merged.backupRetentionDays = process.env.DB_BACKUP_RETENTION_DAYS;
    return normalizeConfig(merged);
}

function normalizeConfig(config) {
    const type = String(config.type || 'mysql').toLowerCase();
    const port = Number(config.port || defaultPort(type));
    return {
        ...config,
        type,
        port: Number.isFinite(port) ? port : defaultPort(type),
        database: config.database || DEFAULT_CONFIG.database,
        filename: config.filename || DEFAULT_CONFIG.filename,
        backupRetentionDays: boundedInteger(
            config.backupRetentionDays,
            BACKUP_RETENTION_DAYS_DEFAULT,
            BACKUP_RETENTION_DAYS_MIN,
            BACKUP_RETENTION_DAYS_MAX
        ),
        encrypt: !!config.encrypt,
        trustServerCertificate: config.trustServerCertificate !== false
    };
}

function defaultPort(type) {
    if (type === 'postgres' || type === 'postgresql') return 5432;
    if (type === 'sqlserver' || type === 'mssql') return 1433;
    if (type === 'mysql' || type === 'mariadb') return 3307;
    return 0;
}

function publicDatabaseConfig(config = loadDatabaseConfig()) {
    const normalized = normalizeConfig(config);
    return {
        ...normalized,
        password: normalized.password ? '******' : ''
    };
}

function saveDatabaseConfig(input) {
    ensureDataDir();
    const current = loadDatabaseConfig();
    const next = normalizeConfig({
        ...current,
        ...input,
        password: input.password === '******' ? current.password : (input.password ?? current.password)
    });
    // A deliberate switch to an external database must not be overwritten by
    // the private desktop MySQL bootstrap on the next application launch.
    if (current.managedBy === 'desktop-mysql' && ['type', 'host', 'port', 'user', 'password', 'database']
        .some(key => String(next[key] ?? '') !== String(current[key] ?? ''))) {
        delete next.managedBy;
        delete next.instanceId;
    }
    writeDatabaseConfig(next);
    return publicDatabaseConfig(next);
}

function writeDatabaseConfig(config) {
    const temporary = `${CONFIG_PATH}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, CONFIG_PATH);
    } finally {
        fs.rmSync(temporary, { force: true });
    }
}

function dialectName(config = activeConfig || loadDatabaseConfig()) {
    const type = String(config.type || 'mysql').toLowerCase();
    if (type === 'postgresql') return 'postgres';
    if (type === 'mssql') return 'sqlserver';
    if (type === 'mariadb') return 'mysql';
    return type;
}

function quoteIdentifier(name, config = activeConfig || loadDatabaseConfig()) {
    const dialect = dialectName(config);
    const value = String(name);
    if (dialect === 'mysql') return `\`${value.replace(/`/g, '``')}\``;
    if (dialect === 'sqlserver') return '[' + value.replace(/]/g, ']]') + ']';
    return `"${value.replace(/"/g, '""')}"`;
}

function tableName(name) {
    return quoteIdentifier(name);
}

function normalizeSql(sql, params = []) {
    const dialect = dialectName();
    let text = sql.replace(/`([^`]+)`/g, (_, name) => quoteIdentifier(name));

    if (dialect === 'postgres') {
        let idx = 0;
        text = text.replace(/\?/g, () => `$${++idx}`);
    } else if (dialect === 'sqlserver') {
        text = normalizeSqlServerLimit(text);
        let idx = 0;
        text = text.replace(/\?/g, () => `@p${++idx}`);
    }

    return { text, params };
}

function normalizeSqlServerLimit(text) {
    const limitMatch = text.match(/\s+LIMIT\s+(\d+)\s*$/i);
    if (!limitMatch) return text;
    const limit = limitMatch[1];
    const withoutLimit = text.replace(/\s+LIMIT\s+\d+\s*$/i, '');
    return withoutLimit.replace(/^SELECT\s+/i, `SELECT TOP ${limit} `);
}

async function createDatabaseIfNeeded(config) {
    const dialect = dialectName(config);
    if (dialect === 'sqlite') return;

    if (dialect === 'mysql') {
        const mysql = getMysql();
        const connection = await mysql.createConnection({
            host: config.host,
            port: config.port,
            user: config.user,
            password: config.password,
            connectTimeout: databaseConnectionTimeout(config),
            multipleStatements: false
        });
        let failed = false;
        try {
            await connection.query({
                sql: `CREATE DATABASE IF NOT EXISTS ${quoteIdentifier(config.database, config)}
                    CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
                timeout: databaseQueryTimeout(config)
            });
        } catch (error) {
            failed = true;
            connection.destroy();
            throw error;
        } finally {
            if (!failed) await connection.end();
        }
        return;
    }

    if (dialect === 'postgres') {
        const PgPool = getPgPool();
        const adminPool = new PgPool({
            host: config.host,
            port: config.port,
            user: config.user,
            password: config.password,
            database: config.adminDatabase || 'postgres',
            connectionTimeoutMillis: databaseConnectionTimeout(config),
            query_timeout: databaseQueryTimeout(config),
            statement_timeout: databaseQueryTimeout(config)
        });
        try {
            const result = await adminPool.query('SELECT 1 FROM pg_database WHERE datname = $1', [config.database]);
            if (result.rowCount === 0) {
                await adminPool.query(`CREATE DATABASE ${quoteIdentifier(config.database, config)} ENCODING 'UTF8'`);
            }
        } finally {
            await adminPool.end();
        }
        return;
    }

    if (dialect === 'sqlserver') {
        const sqlserver = getSqlServer();
        const connection = new sqlserver.ConnectionPool(sqlServerConnectionConfig(config, 'master'));
        try {
            await connection.connect();
            await connection.request().query(
                `IF DB_ID(N'${String(config.database).replace(/'/g, "''")}') IS NULL CREATE DATABASE ${quoteIdentifier(config.database, config)}`
            );
        } finally {
            await connection.close();
        }
    }
}

function sqlServerConnectionConfig(config, database = config.database) {
    return {
        server: config.host,
        port: config.port,
        user: config.user,
        password: config.password,
        database,
        connectionTimeout: databaseConnectionTimeout(config),
        requestTimeout: databaseQueryTimeout(config),
        options: {
            encrypt: !!config.encrypt,
            trustServerCertificate: config.trustServerCertificate !== false
        }
    };
}

async function initDb() {
    databaseReady = false;
    activeConfig = loadDatabaseConfig();
    const collectorConnection = (process.env.COLLECTOR_DATABASE_CONNECT_ONLY === 'true' && typeof process.send === 'function')
        || telemetryWorker;
    // The API owns schema, seed and recovery. Collector restarts only reconnect
    // to an already commissioned database and must never recreate/restore it.
    if (!collectorConnection) await createDatabaseIfNeeded(activeConfig);

    const dialect = dialectName(activeConfig);
    if (dialect === 'mysql') {
        const mysql = getMysql();
        pool = mysql.createPool({
            host: activeConfig.host,
            port: activeConfig.port,
            user: activeConfig.user,
            password: activeConfig.password,
            connectTimeout: databaseConnectionTimeout(activeConfig),
            database: activeConfig.database,
            waitForConnections: true,
            connectionLimit: boundedInteger(activeConfig.connectionLimit, 10, 1, 100),
            queueLimit: boundedInteger(activeConfig.queueLimit ?? process.env.DB_MYSQL_QUEUE_LIMIT, 256, 1, 10000),
            charset: 'utf8mb4'
        });
        await queryMysql('SET time_zone = "+08:00"');
    } else if (dialect === 'postgres') {
        const PgPool = getPgPool();
        pool = new PgPool({
            host: activeConfig.host,
            port: activeConfig.port,
            user: activeConfig.user,
            password: activeConfig.password,
            database: activeConfig.database,
            connectionTimeoutMillis: databaseConnectionTimeout(activeConfig),
            query_timeout: databaseQueryTimeout(activeConfig),
            statement_timeout: databaseQueryTimeout(activeConfig),
            max: Number(activeConfig.connectionLimit || 10)
        });
    } else if (dialect === 'sqlserver') {
        const sqlserver = getSqlServer();
        pool = new sqlserver.ConnectionPool(sqlServerConnectionConfig(activeConfig));
        await pool.connect();
    } else if (dialect === 'sqlite') {
        if (collectorConnection) {
            const Database = getSqliteDatabase();
            sqliteDb = configureSqlite(new Database(activeConfig.filename || DEFAULT_CONFIG.filename, { fileMustExist: true }));
        } else {
            ensureDataDir();
            sqliteDb = await openSqliteWithRecovery(activeConfig.filename || DEFAULT_CONFIG.filename);
        }
    } else {
        throw new Error(`不支持的数据库类型: ${activeConfig.type}`);
    }

    if (collectorConnection) {
        await makeDbClient().get('SELECT value FROM settings LIMIT 1');
        await makeDbClient().get('SELECT id FROM metric_snapshots LIMIT 1');
    } else {
        await initTables();
        await seedDefaults();
    }
    lastInitError = null;
    databaseReady = true;
}

// Used only by the desktop first-install importer. Reuse the application schema,
// but do not create demo/default records before copying the delivery snapshot.
async function initializeEmptyMysqlSchema(connection, config) {
    if (pool || sqliteDb || initPromise || closePromise) {
        throw new Error('Schema initialization requires an isolated database module');
    }
    if (String(config?.type || 'mysql') !== 'mysql' || !config?.database) {
        throw new Error('Schema initialization requires a MySQL database');
    }
    const session = new MysqlSession(connection, databaseQueryTimeout(config), { pooled: false });
    const [tables] = await session.deadline('schema preflight', () => connection.query(
        { sql: 'SELECT TABLE_NAME AS name FROM information_schema.tables WHERE table_schema = ?', timeout: databaseQueryTimeout(config) },
        [config.database]
    ));
    for (const { name } of tables) {
        if (name === '_desktop_seed_state') continue;
        const [rows] = await session.deadline('schema preflight', () => connection.query({
            sql: `SELECT 1 FROM ${quoteIdentifier(name, { type: 'mysql' })} LIMIT 1`, timeout: databaseQueryTimeout(config) }));
        if (rows.length) throw new Error(`Refusing to initialize populated table: ${name}`);
    }
    const previousConfig = activeConfig;
    activeConfig = { ...config, type: 'mysql' };
    pool = connection;
    try {
        await initTables();
    } finally {
        pool = undefined;
        activeConfig = previousConfig;
    }
}

async function getDb() {
    if (closePromise) await closePromise;
    if (!initPromise) {
        initPromise = initDb().catch(async (error) => {
            databaseReady = false;
            lastInitError = error;
            try { await disposeDatabaseConnections(); } catch (closeError) {
                console.warn('[DB] 初始化失败后的连接清理失败:', closeError.message);
            }
            initPromise = null;
            console.error('[DB] 初始化失败:', error.message);
            throw error;
        });
    }
    await initPromise;
    return makeDbClient();
}

function getDbStatus() {
    return {
        type: dialectName(activeConfig || loadDatabaseConfig()),
        config: publicDatabaseConfig(activeConfig || loadDatabaseConfig()),
        connected: !!(pool || sqliteDb) && databaseReady && !lastInitError && !lastRuntimeDatabaseError,
        initializing: !!initPromise && !databaseReady && !lastInitError,
        error: (lastInitError || lastRuntimeDatabaseError)?.message || null
    };
}

async function closeDb() {
    if (sqliteTransactionContext.getStore()?.active) {
        throw new Error('不能在尚未结束的 SQLite 事务中关闭数据库');
    }
    if (closePromise) return closePromise;
    const pendingInitialization = initPromise;
    closePromise = (async () => {
        if (pendingInitialization) await pendingInitialization.catch(() => {});
        await disposeDatabaseConnections();
        initPromise = null;
    })();
    try {
        await closePromise;
    } finally {
        closePromise = null;
    }
}

async function disposeDatabaseConnections() {
    if (pool) {
        databaseReady = false;
        const connectionPool = pool;
        pool = null;
        const dialect = dialectName();
        if (dialect === 'mysql' || dialect === 'postgres') await connectionPool.end();
        if (dialect === 'sqlserver') await connectionPool.close();
    }
    await enqueueSqliteOperation(() => {
        databaseReady = false;
        if (sqliteDb) {
            sqliteDb.close();
            sqliteDb = null;
        }
    });
}

async function reconnectDb() {
    await closeDb();
    return getDb();
}

function databaseConnectionTimeout(config) {
    return boundedInteger(config.connectTimeoutMs ?? process.env.DB_CONNECT_TIMEOUT_MS, 8000, 1000, 30000);
}

function databaseQueryTimeout(config) {
    return boundedInteger(config.queryTimeoutMs ?? process.env.DB_QUERY_TIMEOUT_MS, 10000, 1000, 60000);
}

function databaseTransactionTimeout(config) {
    return boundedInteger(config.transactionTimeoutMs ?? process.env.DB_TRANSACTION_TIMEOUT_MS, 60000, 1000, 300000);
}

async function mysqlSession() {
    try {
        const owningPool = pool;
        const pooled = typeof owningPool.getConnection === 'function';
        const connection = pooled ? await acquireMysqlConnection(owningPool, databaseConnectionTimeout(activeConfig)) : owningPool;
        return new MysqlSession(connection, databaseQueryTimeout(activeConfig), { pooled });
    } catch (error) { recordMysqlRuntimeError(error); throw error; }
}

function recordMysqlRuntimeError(error) {
    if (['MYSQL_OPERATION_TIMEOUT', 'MYSQL_CONNECTION_QUEUE_FULL', 'PROTOCOL_SEQUENCE_TIMEOUT', 'PROTOCOL_CONNECTION_LOST',
        'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'ER_ACCESS_DENIED_ERROR'].includes(error?.code) || error?.fatal === true) {
        lastRuntimeDatabaseError = error;
    }
}

async function executeMysql(sql, params) {
    const session = await mysqlSession();
    try { const result = await session.execute(sql, params); lastRuntimeDatabaseError = null; return result; }
    catch (error) { recordMysqlRuntimeError(error); throw error; }
    finally { session.release(); }
}

async function queryMysql(sql, params, schemaTimeoutMs) {
    const session = await mysqlSession();
    if (schemaTimeoutMs) session.timeoutMs = Math.max(session.timeoutMs, schemaTimeoutMs);
    try { const result = await session.deadline('query', () => session.connection.query({ sql, timeout: session.timeoutMs }, params)); lastRuntimeDatabaseError = null; return result; }
    catch (error) { recordMysqlRuntimeError(error); throw error; }
    finally { session.release(); }
}

async function testDatabaseConfig(input) {
    const config = normalizeConfig({
        ...loadDatabaseConfig(),
        ...input,
        password: input.password === '******' ? loadDatabaseConfig().password : (input.password ?? loadDatabaseConfig().password)
    });
    await createDatabaseIfNeeded(config);
    const dialect = dialectName(config);

    if (dialect === 'mysql') {
        const mysql = getMysql();
        const connection = await mysql.createConnection({
            host: config.host,
            port: config.port,
            user: config.user,
            password: config.password,
            database: config.database,
            connectTimeout: databaseConnectionTimeout(config)
        });
        let failed = false;
        try {
            await connection.query({ sql: 'SELECT 1', timeout: databaseQueryTimeout(config) });
        } catch (error) {
            failed = true;
            connection.destroy();
            throw error;
        } finally {
            if (!failed) await connection.end();
        }
        return true;
    }
    if (dialect === 'postgres') {
        const PgPool = getPgPool();
        const testPool = new PgPool({
            host: config.host,
            port: config.port,
            user: config.user,
            password: config.password,
            database: config.database,
            connectionTimeoutMillis: databaseConnectionTimeout(config),
            query_timeout: databaseQueryTimeout(config),
            statement_timeout: databaseQueryTimeout(config)
        });
        try {
            await testPool.query('SELECT 1');
        } finally {
            await testPool.end();
        }
        return true;
    }
    if (dialect === 'sqlserver') {
        const sqlserver = getSqlServer();
        const connection = new sqlserver.ConnectionPool(sqlServerConnectionConfig(config));
        try {
            await connection.connect();
            await connection.request().query('SELECT 1 AS ok');
        } finally {
            await connection.close();
        }
        return true;
    }
    if (dialect === 'sqlite') {
        const Database = getSqliteDatabase();
        ensureDataDir();
        const db = new Database(config.filename || DEFAULT_CONFIG.filename);
        try {
            db.prepare('SELECT 1').get();
            sqliteQuickCheck(db);
        } finally {
            db.close();
        }
        return true;
    }
    throw new Error(`不支持的数据库类型: ${config.type}`);
}

function makeDbClient() {
    return {
        all: executeAll,
        get: executeGet,
        run: executeRun,
        transaction,
        insertIgnore: (table, data, key) => insertIgnoreWithClient(makeDbClient(), table, data, key),
        upsert: (table, data, key) => upsertWithClient(makeDbClient(), table, data, key),
        q: quoteIdentifier
    };
}

// better-sqlite3 has one connection. Awaiting inside BEGIN must not let a
// different HTTP request accidentally read/write inside that transaction.
function enqueueSqliteOperation(operation) {
    const result = sqliteOperationQueue.then(operation);
    sqliteOperationQueue = result.catch(() => {});
    return result;
}

function withSqliteConnection(operation) {
    const context = sqliteTransactionContext.getStore();
    if (context) {
        if (!context.active || context.connection !== sqliteDb) {
            return Promise.reject(new Error('SQLite 事务已经结束，不能继续执行操作'));
        }
        return Promise.resolve().then(() => operation(context.connection));
    }
    return enqueueSqliteOperation(() => {
        if (!sqliteDb) throw new Error('SQLite 数据库连接已关闭');
        return operation(sqliteDb);
    });
}

function makeSqliteTransactionClient(context) {
    const invoke = (operation, ...args) => sqliteTransactionContext.run(context, () => operation(...args));
    const client = {
        all: (...args) => invoke(executeAll, ...args),
        get: (...args) => invoke(executeGet, ...args),
        run: (...args) => invoke(executeRun, ...args),
        transaction: (...args) => invoke(transaction, ...args),
        q: quoteIdentifier
    };
    client.insertIgnore = (table, data, key) => insertIgnoreWithClient(client, table, data, key);
    client.upsert = (table, data, key) => upsertWithClient(client, table, data, key);
    return client;
}

async function executeAll(sql, params = []) {
    const dialect = dialectName();
    const normalized = normalizeSql(sql, params);
    if (dialect === 'mysql') {
        const [rows] = await executeMysql(normalized.text, normalized.params);
        return rows;
    }
    if (dialect === 'postgres') {
        const result = await pool.query(normalized.text, normalized.params);
        return result.rows;
    }
    if (dialect === 'sqlserver') {
        const request = pool.request();
        normalized.params.forEach((value, index) => request.input(`p${index + 1}`, value));
        const result = await request.query(normalized.text);
        return result.recordset || [];
    }
    return withSqliteConnection(connection => connection.prepare(normalized.text).all(normalized.params));
}

async function executeGet(sql, params = []) {
    const rows = await executeAll(sql, params);
    return rows[0] || null;
}

async function executeRun(sql, params = []) {
    const dialect = dialectName();
    const normalized = normalizeSql(sql, params);
    if (dialect === 'mysql') {
        const [result] = await executeMysql(normalized.text, normalized.params);
        return normalizeRunResult(result);
    }
    if (dialect === 'postgres') {
        const result = await pool.query(normalized.text, normalized.params);
        return { lastInsertRowid: null, insertId: null, changes: result.rowCount, affectedRows: result.rowCount };
    }
    if (dialect === 'sqlserver') {
        const request = pool.request();
        normalized.params.forEach((value, index) => request.input(`p${index + 1}`, value));
        const result = await request.query(normalized.text);
        const rowsAffected = result.rowsAffected?.[0] || 0;
        return { lastInsertRowid: null, insertId: null, changes: rowsAffected, affectedRows: rowsAffected };
    }
    return withSqliteConnection(connection => {
        // A replay transaction repeats the same 128-row INSERT. Cache only
        // its last statement, never across transactions or DB switches.
        const context = telemetryWorker && sqliteTransactionContext.getStore();
        const statement = context?.lastInsert?.source === normalized.text
            ? context.lastInsert : connection.prepare(normalized.text);
        if (context && normalized.text.startsWith('INSERT INTO point_samples ')) context.lastInsert = statement;
        const result = statement.run(normalized.params);
        return { lastInsertRowid: result.lastInsertRowid, insertId: result.lastInsertRowid, changes: result.changes, affectedRows: result.changes };
    });
}

function normalizeRunResult(result) {
    return {
        lastInsertRowid: result.insertId,
        insertId: result.insertId,
        changes: result.affectedRows,
        affectedRows: result.affectedRows
    };
}

async function transaction(callback) {
    const dialect = dialectName();
    if (dialect === 'mysql') {
        const session = await mysqlSession();
        const connection = session.connection;
        try {
            const result = await session.deadline('transaction', async () => {
                await session.deadline('begin transaction', () => connection.beginTransaction());
                const tx = makeConnectionClient(connection, session);
                const result = await callback(tx);
                session.assertActive();
                await session.deadline('commit', () => connection.commit());
                return result;
            }, databaseTransactionTimeout(activeConfig));
            lastRuntimeDatabaseError = null;
            return result;
        } catch (error) {
            recordMysqlRuntimeError(error);
            if (session.active && !session.destroyed) {
                try { await session.deadline('rollback', () => connection.rollback()); }
                catch (rollbackError) { console.error('[DB] MySQL rollback failed:', rollbackError.message); }
            }
            throw error;
        } finally {
            session.release();
        }
    }
    if (dialect === 'postgres') {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const tx = makeConnectionClient(client);
            const result = await callback(tx);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }
    if (dialect === 'sqlite') {
        if (sqliteTransactionContext.getStore()) {
            throw new Error('不支持嵌套 SQLite 事务，请复用当前事务客户端');
        }
        return withSqliteConnection(async connection => {
            connection.prepare('BEGIN IMMEDIATE').run();
            const context = { connection, active: true };
            try {
                const result = await sqliteTransactionContext.run(context, () => callback(makeSqliteTransactionClient(context)));
                connection.prepare('COMMIT').run();
                return result;
            } catch (error) {
                try { if (connection.inTransaction) connection.prepare('ROLLBACK').run(); } catch (rollbackError) {
                    console.error('[DB] SQLite 事务回滚失败:', rollbackError.message);
                }
                throw error;
            } finally {
                context.active = false;
            }
        });
    }
    const sqlserver = getSqlServer();
    const tx = new sqlserver.Transaction(pool);
    await tx.begin();
    try {
        const result = await callback(makeSqlServerTransactionClient(tx));
        await tx.commit();
        return result;
    } catch (error) {
        await tx.rollback();
        throw error;
    }
}

function makeConnectionClient(connection, session) {
    const client = {
        async all(sql, params = []) {
            const dialect = dialectName();
            const normalized = normalizeSql(sql, params);
            if (dialect === 'mysql') {
                const [rows] = await session.execute(normalized.text, normalized.params);
                return rows;
            }
            const result = await connection.query(normalized.text, normalized.params);
            return result.rows;
        },
        async get(sql, params = []) {
            const rows = await this.all(sql, params);
            return rows[0] || null;
        },
        async run(sql, params = []) {
            const dialect = dialectName();
            const normalized = normalizeSql(sql, params);
            if (dialect === 'mysql') {
                const [result] = await session.execute(normalized.text, normalized.params);
                return normalizeRunResult(result);
            }
            const result = await connection.query(normalized.text, normalized.params);
            return { lastInsertRowid: null, insertId: null, changes: result.rowCount, affectedRows: result.rowCount };
        },
        q: quoteIdentifier
    };
    client.insertIgnore = (table, data, key) => insertIgnoreWithClient(client, table, data, key);
    client.upsert = (table, data, key) => upsertWithClient(client, table, data, key);
    return client;
}

function makeSqlServerTransactionClient(tx) {
    const client = {
        all: (sql, params = []) => executeSqlServerInTransaction(tx, sql, params, true),
        get: async (sql, params = []) => (await executeSqlServerInTransaction(tx, sql, params, true))[0] || null,
        run: (sql, params = []) => executeSqlServerInTransaction(tx, sql, params, false),
        q: quoteIdentifier
    };
    client.insertIgnore = (table, data, key) => insertIgnoreWithClient(client, table, data, key);
    client.upsert = (table, data, key) => upsertWithClient(client, table, data, key);
    return client;
}

async function executeSqlServerInTransaction(tx, sql, params, returnRows) {
    const normalized = normalizeSql(sql, params);
    const sqlserver = getSqlServer();
    const request = new sqlserver.Request(tx);
    normalized.params.forEach((value, index) => request.input(`p${index + 1}`, value));
    const result = await request.query(normalized.text);
    if (returnRows) return result.recordset || [];
    const rowsAffected = result.rowsAffected?.[0] || 0;
    return { lastInsertRowid: null, insertId: null, changes: rowsAffected, affectedRows: rowsAffected };
}

async function insertIgnore(table, data, key) {
    return insertIgnoreWithClient(makeDbClient(), table, data, key);
}

async function insertIgnoreWithClient(client, table, data, key) {
    return conflictSafeInsert(client, table, data, key, false);
}

async function upsert(table, data, key) {
    return upsertWithClient(makeDbClient(), table, data, key);
}

async function upsertWithClient(client, table, data, key) {
    return conflictSafeInsert(client, table, data, key, true);
}

async function conflictSafeInsert(client, table, data, key, updateExisting) {
    const columns = Object.keys(data);
    const values = columns.map(column => data[column]);
    const updates = updateExisting ? columns.filter(column => column !== key) : [];
    const quotedColumns = columns.map(column => quoteIdentifier(column));
    const keyColumn = quoteIdentifier(key);
    const targetTable = tableName(table);
    const dialect = dialectName();
    if (dialect === 'mysql') {
        // MySQL's ON DUPLICATE KEY matches every UNIQUE index, not only our
        // requested key. Never update a different row on an unrelated unique
        // collision; retry only the intended key when another writer wins.
        const update = () => updates.length
            ? client.run(`UPDATE ${targetTable} SET ${updates.map(column => `${quoteIdentifier(column)} = ?`).join(', ')} WHERE ${keyColumn} = ?`, [...updates.map(column => data[column]), data[key]])
            : { changes: 0, affectedRows: 0 };
        const existing = await client.get(`SELECT ${keyColumn} FROM ${targetTable} WHERE ${keyColumn} = ?`, [data[key]]);
        if (existing) return update();
        try {
            return await insertRowWithClient(client, table, data);
        } catch (error) {
            if (error.code !== 'ER_DUP_ENTRY' && Number(error.errno) !== 1062) throw error;
            const concurrent = await client.get(`SELECT ${keyColumn} FROM ${targetTable} WHERE ${keyColumn} = ?`, [data[key]]);
            if (!concurrent) throw error;
            return update();
        }
    }
    if (dialect === 'sqlserver') {
        const source = columns.map(column => `? AS ${quoteIdentifier(column)}`).join(', ');
        const matched = updates.length
            ? `WHEN MATCHED THEN UPDATE SET ${updates.map(column => `target.${quoteIdentifier(column)} = source.${quoteIdentifier(column)}`).join(', ')} `
            : '';
        return client.run(`MERGE ${targetTable} WITH (HOLDLOCK) AS target
            USING (SELECT ${source}) AS source ON target.${keyColumn} = source.${keyColumn}
            ${matched}WHEN NOT MATCHED THEN INSERT (${quotedColumns.join(', ')})
            VALUES (${quotedColumns.map(column => `source.${column}`).join(', ')});`, values);
    }
    let sql = `INSERT INTO ${targetTable} (${quotedColumns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;
    sql += ` ON CONFLICT (${keyColumn}) DO ${updates.length
        ? `UPDATE SET ${updates.map(column => `${quoteIdentifier(column)} = excluded.${quoteIdentifier(column)}`).join(', ')}`
        : 'NOTHING'}`;
    return client.run(sql, values);
}

async function insertRow(table, data) {
    return insertRowWithClient(makeDbClient(), table, data);
}

async function insertRowWithClient(client, table, data) {
    const columns = Object.keys(data);
    const placeholders = columns.map(() => '?').join(', ');
    const sql = `INSERT INTO ${tableName(table)} (${columns.map(column => quoteIdentifier(column)).join(', ')}) VALUES (${placeholders})`;
    return client.run(sql, columns.map(column => data[column]));
}

async function rawQuery(sql) {
    const dialect = dialectName();
    // Adding a column/index to an existing history table is not a realtime
    // query. Keep ordinary reads/writes at their existing deadline; DDL gets
    // its own bounded startup budget rather than failing a healthy upgrade
    // after 10 seconds while MySQL is still completing the index build.
    if (dialect === 'mysql') return queryMysql(sql, undefined, /^\s*(CREATE|ALTER)\s/i.test(sql) ? 60000 : undefined);
    if (dialect === 'postgres') return pool.query(sql);
    if (dialect === 'sqlserver') return pool.request().query(sql);
    return withSqliteConnection(connection => connection.exec(sql));
}

async function seedDefaults() {
    const db = makeDbClient();
    const empty = require('../services/installContentPolicy').emptyInstallation()
        || (await db.get('SELECT value FROM settings WHERE `key` = ?', ['install_content_policy']))?.value === 'empty-v1';
    const rows = [
        ['factory_name', empty ? '' : '智能热处理数字孪生控制中心'],
        ['active_factory_id', empty ? '' : 'factory_default'],
        ['data_mode', empty ? 'external' : 'integrated_plc'],
        ['simulation_interval_ms', '2000'],
        ['realtime_stale_ms', '6000'],
        ['native_quality_profile', 'auto'],
        ['native_environment_config', JSON.stringify({
            version: 1,
            preset: 'neutral_factory',
            sceneBrightness: 1.05,
            ambientIntensity: 1.05,
            keyLightIntensity: 1.25,
            fillLightIntensity: 0.58,
            reflectionIntensity: 0.96,
            postExposure: 0.34,
            contrast: 1,
            saturation: 0,
            bloomIntensity: 0.02,
            vignetteIntensity: 0.02,
            fogEnabled: true,
            fogStart: 120,
            fogEnd: 430,
            showGrid: true,
            showBackdrop: false,
            skyColor: '#696969',
            horizonColor: '#464646',
            fogColor: '#565656',
            keyLightColor: '#F2F2F2',
            fillLightColor: '#EAEAEA',
            floorColor: '#5B5B5B',
            gridColor: '#777777',
            wallColor: '#5A5A5A',
            frameColor: '#9A9A9A'
        })],
        ['native_dashboard_config', JSON.stringify({
            version: 1,
            uiScale: 1,
            sideMargin: 24,
            showHeader: true,
            showWorldLabels: true,
            overview: {
                left: { visible: true, width: 326, height: 824, opacity: 1 },
                right: { visible: true, width: 326, height: 824, opacity: 1, maxDevices: 20 }
            },
            detail: {
                left: { visible: true, width: 326, height: 742, opacity: 1, maxPoints: 6 },
                right: { visible: true, width: 326, height: 742, opacity: 1, maxPoints: 24 },
                trends: { visible: true, height: 192, opacity: 1, maxCharts: 3 }
            },
            deviceOverrides: {}
        })]
    ];
    for (const [key, value] of rows) {
        await db.insertIgnore('settings', { key, value }, 'key');
    }

    if (empty) {
        await db.insertIgnore('settings', { key: 'install_content_policy', value: 'empty-v1' }, 'key');
        return; // schema + system settings only; never manufacture business data
    }

    await seedFactoryRegistry(db);
    await seedModelAssets(db);
    await seedFactoryDefaults(db);
    await migrateSpatialHierarchyV2(db);
    await seedPlatformDefaults(db);
    await migrateDefaultFurnacesToNativeModel(db, NATIVE_FURNACE_MODEL_ID);
}

const NATIVE_FURNACE_MODEL_ID = 'photo_multipurpose_furnace_v6';

async function seedFactoryRegistry(db) {
    const defaultId = 'factory_default';
    const [legacyName, legacyLocation, legacyDirectory, migration, configuredActive] = await Promise.all([
        db.get('SELECT value FROM settings WHERE `key` = ?', ['factory_name']),
        db.get('SELECT value FROM settings WHERE `key` = ?', ['factory_location']),
        db.get('SELECT value FROM settings WHERE `key` = ?', ['factory_directory']),
        db.get('SELECT value FROM settings WHERE `key` = ?', ['migration_factory_registry_v1']),
        db.get('SELECT value FROM settings WHERE `key` = ?', ['active_factory_id'])
    ]);

    await db.insertIgnore('factories', {
        id: defaultId,
        name: String(legacyName?.value || '本机工厂').trim().slice(0, 120) || '本机工厂',
        location_json: JSON.stringify(parseJsonObject(legacyLocation?.value, { country: 'CHN' })),
        sort_order: 0
    }, 'id');

    if (String(migration?.value || '') !== '1') {
        const registry = parseJsonObject(legacyDirectory?.value, {});
        const imported = [];
        for (const site of Array.isArray(registry.sites) ? registry.sites.slice(0, 200) : []) {
            const id = String(site?.id || ''), name = String(site?.name || '').trim();
            if (!/^site_[a-zA-Z0-9_-]{1,80}$/.test(id) || !name || name.length > 120) continue;
            await db.insertIgnore('factories', {
                id,
                name,
                location_json: JSON.stringify(parseJsonObject(site.location, { country: 'CHN' })),
                sort_order: imported.length + 1
            }, 'id');
            imported.push(id);
        }

        const legacySiteKeys = ['data_mode', 'simulation_interval_ms', 'realtime_stale_ms', 'native_environment_config', 'native_dashboard_config'];
        const inherited = [];
        for (const key of legacySiteKeys) {
            const setting = await db.get('SELECT value FROM settings WHERE `key` = ?', [key]);
            if (setting) inherited.push({ key, value: setting.value });
        }
        for (const { key, value } of inherited) {
            await insertFactorySettingIfMissing(db, defaultId, key, value);
            for (const id of imported) {
                await insertFactorySettingIfMissing(db, id, key, value);
            }
        }
        await db.upsert('settings', { key: 'migration_factory_registry_v1', value: '1' }, 'key');
    }

    await db.run('UPDATE workshops SET factory_id = ? WHERE factory_id IS NULL OR factory_id = ?', [defaultId, '']);
    await db.run('UPDATE projects SET factory_id = ? WHERE factory_id IS NULL OR factory_id = ?', [defaultId, '']);
    await db.run('UPDATE event_logs SET factory_id = ? WHERE factory_id IS NULL OR factory_id = ?', [defaultId, '']);
    await db.run('UPDATE metric_snapshots SET factory_id = ? WHERE factory_id IS NULL OR factory_id = ?', [defaultId, '']);

    const requestedId = String(configuredActive?.value || '');
    if (!requestedId || !await db.get('SELECT id FROM factories WHERE id = ?', [requestedId])) {
        await db.upsert('settings', { key: 'active_factory_id', value: defaultId }, 'key');
    }
}

async function insertFactorySettingIfMissing(db, factoryId, key, value) {
    if (await db.get('SELECT 1 FROM factory_settings WHERE factory_id = ? AND `key` = ?', [factoryId, key])) return;
    await db.run('INSERT INTO factory_settings (factory_id, `key`, value) VALUES (?, ?, ?)', [factoryId, key, value]);
}

async function seedFactoryDefaults(db) {
    const activeFactory = await db.get('SELECT value FROM settings WHERE `key` = ?', ['active_factory_id']);
    const factoryId = String(activeFactory?.value || 'factory_default');
    const workshopsCount = await db.get('SELECT COUNT(*) AS cnt FROM workshops');
    if (workshopsCount.cnt === 0) {
        await db.insertIgnore('workshops', { id: 'ws_1', factory_id: factoryId, name: '默认车间 1', sort_order: 0 }, 'id');
    }

    const linesCount = await db.get('SELECT COUNT(*) AS cnt FROM `lines`');
    if (linesCount.cnt > 0) return;

    const lineNames = ['A 产线', 'B 产线', 'C 产线', 'D 产线'];
    for (let li = 0; li < lineNames.length; li++) {
        const lineId = `line_${String.fromCharCode(97 + li)}`;
        await db.insertIgnore('lines', {
            id: lineId,
            name: lineNames[li],
            workshop_id: 'ws_1',
            layout_json: JSON.stringify({
                version: 2,
                coordinateSpace: 'workshop_local',
                transform: { x: 0, y: 0, z: -li * 16, rotationY: 0 },
                lanes: [{ id: 'lane_1', name: '设备线 1', type: 'device_lane', offsetZ: 0, length: 60, sort_order: 0 }],
                rails: []
            }),
            sort_order: li
        }, 'id');

        for (let di = 0; di < 5; di++) {
            const globalIdx = li * 5 + di;
            await db.insertIgnore('devices', {
                id: `Furnace_${String(globalIdx + 1).padStart(2, '0')}`,
                name: `${globalIdx + 1}# 多用炉`,
                line_id: lineId,
                model_type: NATIVE_FURNACE_MODEL_ID,
                model_file: null,
                template_id: '',
                instance_config: '{}',
                pos_x: (di - 2) * 14,
                pos_y: 0,
                pos_z: 0,
                rotation_y: 0,
                scale: 1,
                coordinate_space: 'line_local',
                sort_order: di
            }, 'id');
        }
    }
}

async function seedModelAssets(db) {
    const deletedSeed = await db.get('SELECT value FROM settings WHERE `key` = ?', ['deleted_seed_model_box_atmosphere_furnace']);
    if (String(deletedSeed?.value || '') === '1') return;

    await db.insertIgnore('models', {
        id: 'box_atmosphere_furnace',
        name: '箱式气氛多用炉低模',
        file_path: '/assets/models/box_atmosphere_furnace.glb',
        asset_type: 'model',
        tags: JSON.stringify(['heat_treatment', 'atmosphere_furnace', 'low_poly']),
        thumbnail: null,
        default_scale: 1,
        metadata: JSON.stringify({
            source: 'generated',
            polygonProfile: 'low_poly',
            intendedUse: 'realtime_dashboard',
            batchable: true
        })
    }, 'id');
}

async function seedPlatformDefaults(db) {
    const defaultId = 'factory_default';
    const projectCount = await db.get('SELECT COUNT(*) AS cnt FROM projects');
    if (projectCount.cnt === 0) {
        await db.insertIgnore('projects', {
            id: 'project_default',
            factory_id: 'factory_default',
            name: '热处理车间大屏项目',
            description: '默认项目，可在现场编排器中继续扩展。',
            is_active: 1
        }, 'id');
    }

    const sceneCount = await db.get('SELECT COUNT(*) AS cnt FROM scenes');
    if (sceneCount.cnt === 0) {
        await db.insertIgnore('scenes', {
            id: 'scene_factory_overview',
            project_id: 'project_default',
            name: '工厂总览',
            scene_type: 'factory_overview',
            layout_json: JSON.stringify({ grid: { columns: 24, rows: 12 }, panels: ['navigation', 'metrics', 'trend', 'alarms', 'marquee'] }),
            camera_json: JSON.stringify({ mode: 'auto', staleMs: 6000 }),
            theme_json: JSON.stringify({ preset: 'industrial_twin' }),
            is_active: 1,
            sort_order: 0
        }, 'id');
    }

    const templateCount = await db.get('SELECT COUNT(*) AS cnt FROM device_templates');
    if (templateCount.cnt === 0) {
        await db.insertIgnore('device_templates', {
            id: 'tpl_multipurpose_furnace',
            name: '多用炉模板',
            model_type: NATIVE_FURNACE_MODEL_ID,
            default_config: JSON.stringify({ category: 'furnace', realtimeProfile: 'heat_treatment' })
        }, 'id');
    }

    const widgetCount = await db.get('SELECT COUNT(*) AS cnt FROM widgets');
    if (widgetCount.cnt === 0) {
        const widgets = [
            ['widget_navigation', 'navigation', '层级导航', '{}', '{}', 0, 0, 5, 5, 0],
            ['widget_metrics', 'metrics', '生产指标', JSON.stringify({ compact: true }), '{}', 0, 5, 5, 5, 1],
            ['widget_trend', 'trend', '历史趋势', JSON.stringify({ metric: 'avg_temp' }), '{}', 19, 0, 5, 5, 2],
            ['widget_alarms', 'alarm_list', '报警履历', JSON.stringify({ limit: 5 }), '{}', 19, 5, 5, 5, 3],
            ['widget_marquee', 'marquee', '实时日志', JSON.stringify({ speed: 30, limit: 20, eventWindowHours: 24 }), '{}', 3, 11, 18, 1, 4]
        ];
        for (const [id, widget_type, title, config_json, binding_json, x, y, w, h, sort_order] of widgets) {
            await db.insertIgnore('widgets', {
                id,
                scene_id: 'scene_factory_overview',
                widget_type,
                title,
                config_json,
                binding_json,
                x,
                y,
                w,
                h,
                sort_order,
                visible: 1
            }, 'id');
        }
    }

    await mergeWidgetDefaultConfig(db, 'widget_marquee', { speed: 30, limit: 20, eventWindowHours: 24 });

    const platformProject = await db.get('SELECT * FROM projects WHERE id = ?', ['project_default']);
    const platformScene = await db.get('SELECT * FROM scenes WHERE id = ?', ['scene_factory_overview']);
    const platformWidgets = await orderedRows(db, 'widgets', 'SELECT id FROM widgets WHERE scene_id = ? ORDER BY sort_order ASC', ['scene_factory_overview']);
    const platformDocument = buildDocumentFromLegacy({
        project: platformProject,
        scene: platformScene,
        widgets: platformWidgets
    });

    if (!isCanonicalDocument(platformScene?.draft_json)) {
        await db.run('UPDATE scenes SET draft_json = ?, draft_revision = ? WHERE id = ?', [
            JSON.stringify(platformDocument),
            Math.max(1, Number(platformScene?.draft_revision || 0)),
            'scene_factory_overview'
        ]);
    }

    await db.run('UPDATE projects SET factory_id = ? WHERE factory_id IS NULL OR factory_id = ?', ['factory_default', '']);

    const releaseCount = await db.get('SELECT COUNT(*) AS cnt FROM releases');
    if (releaseCount.cnt === 0) {
        await db.insertIgnore('releases', {
            id: 'release_default_v1',
            project_id: 'project_default',
            scene_id: 'scene_factory_overview',
            version: '1.0.0',
            snapshot_json: JSON.stringify(platformDocument),
            is_current: 1,
            notes: '系统初始化发布版本',
            schema_version: 1,
            draft_revision: Math.max(1, Number(platformScene?.draft_revision || 0))
        }, 'id');
    }

    const currentRelease = (await orderedReleases(db, 'project_default', { currentOnly: true, limit: 1 }))[0]
        || (await orderedReleases(db, 'project_default', { limit: 1 }))[0];
    if (currentRelease) {
        const releaseDocument = parseDashboardJson(currentRelease.snapshot_json, {});
        if (!isCanonicalDocument(releaseDocument)) {
            await db.run(`UPDATE releases SET scene_id = ?, snapshot_json = ?, schema_version = ?,
                draft_revision = ?, is_current = 1 WHERE id = ?`, [
                'scene_factory_overview',
                JSON.stringify(platformDocument),
                1,
                Math.max(1, Number(platformScene?.draft_revision || 0)),
                currentRelease.id
            ]);
        }
        await db.run('UPDATE scenes SET published_release_id = ? WHERE id = ?', [
            currentRelease.id,
            'scene_factory_overview'
        ]);
    }

    const factories = await db.all('SELECT id, name FROM factories ORDER BY sort_order ASC, created_at ASC');
    for (const factory of factories) {
        if (String(factory.id) === defaultId) continue;
        const project = await db.get('SELECT id FROM projects WHERE factory_id = ? ORDER BY created_at ASC LIMIT 1', [factory.id]);
        if (project) continue;
        const projectId = `project_${String(factory.id).replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 120);
        const sceneId = `${projectId}_overview`.slice(0, 128);
        await db.insertIgnore('projects', {
            id: projectId, factory_id: factory.id, name: `${factory.name}数字孪生项目`,
            description: '按工厂独立维护的场景项目', is_active: 1
        }, 'id');
        await db.insertIgnore('scenes', {
            id: sceneId, project_id: projectId, name: `${factory.name}总览`, scene_type: 'factory_overview',
            layout_json: '{}', camera_json: '{}', theme_json: '{}', is_active: 1, sort_order: 0
        }, 'id');
    }

    await ensureAllDashboardDocuments(db);
}

async function ensureAllDashboardDocuments(db) {
    const projects = await orderedRows(db, 'projects', 'SELECT id FROM projects ORDER BY created_at ASC');
    for (const project of projects) {
        const scenes = await orderedRows(db, 'scenes', 'SELECT id FROM scenes WHERE project_id = ? ORDER BY is_active DESC, sort_order ASC', [project.id]);
        for (const scene of scenes) {
            const widgets = await orderedRows(db, 'widgets', 'SELECT id FROM widgets WHERE scene_id = ? ORDER BY sort_order ASC', [scene.id]);
            const legacyDocument = buildDocumentFromLegacy({ project, scene, widgets });
            const storedDraft = parseDashboardJson(scene.draft_json, null);
            if (!isCanonicalDocument(storedDraft)) {
                const revision = Math.max(1, Number(scene.draft_revision || 0));
                legacyDocument.metadata = { ...legacyDocument.metadata, revision };
                await db.run('UPDATE scenes SET draft_json = ?, draft_revision = ? WHERE id = ?', [
                    JSON.stringify(legacyDocument), revision, scene.id
                ]);
                scene.draft_json = JSON.stringify(legacyDocument);
                scene.draft_revision = revision;
            }
        }

        const activeScene = scenes.find(scene => !!scene.is_active) || scenes[0];
        if (!activeScene) continue;
        const activeWidgets = await orderedRows(db, 'widgets', 'SELECT id FROM widgets WHERE scene_id = ? ORDER BY sort_order ASC', [activeScene.id]);
        const activeDocument = isCanonicalDocument(activeScene.draft_json)
            ? parseDashboardJson(activeScene.draft_json, {})
            : buildDocumentFromLegacy({ project, scene: activeScene, widgets: activeWidgets });
        const releases = await orderedReleases(db, project.id);
        let current = releases.find(release => !!release.is_current) || null;
        if (!current) {
            let patch = releases.length;
            let version = `1.0.${patch}`;
            const versions = new Set(releases.map(release => String(release.version)));
            while (versions.has(version)) version = `1.0.${++patch}`;
            const id = `release_seed_${String(project.id).replace(/[^a-zA-Z0-9_-]/g, '_')}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            await db.insertIgnore('releases', {
                id,
                project_id: project.id,
                scene_id: activeScene.id,
                version,
                snapshot_json: JSON.stringify(activeDocument),
                is_current: 1,
                notes: '自动迁移的初始发布版本',
                schema_version: 1,
                draft_revision: Number(activeScene.draft_revision || 0)
            }, 'id');
            current = await db.get('SELECT * FROM releases WHERE id = ?', [id]);
        } else if (!isCanonicalDocument(parseDashboardJson(current.snapshot_json, null))) {
            await db.run(`UPDATE releases SET scene_id = ?, snapshot_json = ?, schema_version = ?,
                draft_revision = ? WHERE id = ?`, [
                activeScene.id,
                JSON.stringify(activeDocument),
                1,
                Number(activeScene.draft_revision || 0),
                current.id
            ]);
        }
        if (current) {
            const releaseSceneId = current.scene_id
                || parseDashboardJson(current.snapshot_json, {})?.sceneId
                || activeScene.id;
            await db.run('UPDATE scenes SET published_release_id = ? WHERE id = ?', [current.id, releaseSceneId]);
        }
    }
}

module.exports = {
    initializeEmptyMysqlSchema,
    getDb,
    closeDb,
    reconnectDb,
    getDbStatus,
    createDatabaseBackup,
    importDatabaseBackupFile,
    restoreDatabaseBackup,
    deleteDatabaseBackup,
    getDatabaseBackupStatus,
    getDatabaseBackupSpaceEstimate,
    saveDatabaseBackupPolicy,
    resolveDatabaseBackupPath,
    startDatabaseMaintenance,
    stopDatabaseMaintenance,
    verifySqliteFile,
    verifyDatabaseBackupFile: async (filename) => dialectName() === 'mysql'
        ? verifyMysqlDumpFile(filename)
        : verifySqliteFile(filename),
    loadDatabaseConfig,
    saveDatabaseConfig,
    publicDatabaseConfig,
    testDatabaseConfig
};
