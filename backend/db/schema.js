'use strict';

function createSchemaManager({
    dialectName,
    quoteIdentifier,
    tableName,
    rawQuery,
    queryMysql,
    getActiveConfig,
    getPool,
    getSqliteDb
}) {
    function schemaTypes() {
        const dialect = dialectName();
        if (dialect === 'mysql') {
            return {
                text: 'TEXT',
                string: n => `VARCHAR(${n})`,
                int: 'INT',
                bool: 'TINYINT',
                double: 'DOUBLE',
                datetime: 'DATETIME',
                json: 'JSON',
                autoId: 'INT AUTO_INCREMENT PRIMARY KEY',
                options: 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'
            };
        }
        if (dialect === 'postgres') {
            return {
                text: 'TEXT',
                string: n => `VARCHAR(${n})`,
                int: 'INTEGER',
                bool: 'SMALLINT',
                double: 'DOUBLE PRECISION',
                datetime: 'TIMESTAMP',
                json: 'JSONB',
                autoId: 'SERIAL PRIMARY KEY',
                options: ''
            };
        }
        if (dialect === 'sqlserver') {
            return {
                text: 'NVARCHAR(MAX)',
                string: n => `NVARCHAR(${n})`,
                int: 'INT',
                bool: 'TINYINT',
                double: 'FLOAT',
                datetime: 'DATETIME',
                json: 'NVARCHAR(MAX)',
                autoId: 'INT IDENTITY(1,1) PRIMARY KEY',
                options: ''
            };
        }
        return {
            text: 'TEXT',
            string: n => `TEXT`,
            int: 'INTEGER',
            bool: 'INTEGER',
            double: 'REAL',
            datetime: 'DATETIME',
            json: 'TEXT',
            autoId: 'INTEGER PRIMARY KEY AUTOINCREMENT',
            options: ''
        };
    }

    async function createTable(name, bodySql) {
        const dialect = dialectName();
        const suffix = schemaTypes().options;
        if (dialect === 'sqlserver') {
            await rawQuery(`IF OBJECT_ID(N'${name}', N'U') IS NULL BEGIN CREATE TABLE ${tableName(name)} (${bodySql}) END`);
            return;
        }
        await rawQuery(`CREATE TABLE IF NOT EXISTS ${tableName(name)} (${bodySql}) ${suffix}`);
    }

    async function columnExists(table, column) {
        const dialect = dialectName();
        if (dialect === 'mysql') {
            const [rows] = await queryMysql(
                `SELECT COUNT(*) AS cnt FROM information_schema.columns
             WHERE table_schema = ? AND table_name = ? AND column_name = ?`,
                [getActiveConfig().database, table, column]
            );
            return rows[0].cnt > 0;
        }
        if (dialect === 'postgres') {
            const result = await getPool().query(
                `SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
                [table, column]
            );
            return result.rowCount > 0;
        }
        if (dialect === 'sqlserver') {
            const result = await getPool().request().query(
                `SELECT 1 FROM sys.columns
             WHERE object_id = OBJECT_ID(N'${table}') AND name = N'${column}'`
            );
            return result.recordset.length > 0;
        }
        const rows = getSqliteDb().prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all();
        return rows.some(row => row.name === column);
    }

    async function ensureColumn(table, column, definitionSql) {
        if (await columnExists(table, column)) return;
        await rawQuery(`ALTER TABLE ${tableName(table)} ADD ${quoteIdentifier(column)} ${definitionSql}`);
    }

    async function ensureSchemaColumns() {
        const t = schemaTypes();

        await ensureColumn('workshops', 'factory_id', `${t.string(128)} NULL`);
        await ensureColumn('factories', 'is_enabled', `${t.bool} DEFAULT 1`);
        // Display visibility and acquisition are independent, including upgrades
        // where a factory was already hidden. Never infer acquisition from visibility.
        await ensureColumn('factories', 'collection_enabled', `${t.bool} NOT NULL DEFAULT 1`);
        await ensureColumn('workshops', 'layout_json', `${t.json}`);
        await ensureColumn('lines', 'layout_json', `${t.json}`);
        await ensureColumn('projects', 'factory_id', `${t.string(128)} NULL`);
        await ensureColumn('models', 'factory_id', `${t.string(128)} NULL`);
        await ensureColumn('models', 'placement_level', `${t.string(32)} DEFAULT 'device'`);
        await rawQuery("UPDATE models SET placement_level = 'factory' WHERE asset_type = 'environment' AND (placement_level IS NULL OR placement_level <> 'factory')");
        await ensureColumn('event_logs', 'factory_id', `${t.string(128)} NULL`);
        await ensureColumn('event_logs', 'collector_event_id', `${t.string(80)} NULL`);
        await ensureColumn('metric_snapshots', 'factory_id', `${t.string(128)} NULL`);
        // Only newly recorded finite-lifetime rows expire. Legacy history is never
        // assigned a deadline during startup/migration or a configuration save.
        await ensureColumn('metric_snapshots', 'retention_until', `${t.double} NULL`);
        await ensureColumn('point_samples', 'retention_until', `${t.double} NULL`);

        await ensureColumn('devices', 'coordinate_space', `${t.string(32)} DEFAULT 'legacy_world'`);
        await ensureColumn('devices', 'plc_enabled', `${t.bool} DEFAULT 0`);
        await ensureColumn('devices', 'plc_protocol', `${t.string(32)} DEFAULT 'S7'`);
        await ensureColumn('devices', 'plc_ip', `${t.string(128)} DEFAULT ''`);
        await ensureColumn('devices', 'plc_port', `${t.int} DEFAULT 102`);
        await ensureColumn('devices', 'plc_options', `${t.json}`);
        await ensureColumn('devices', 'plc_rack', `${t.int} DEFAULT 0`);
        await ensureColumn('devices', 'plc_slot', `${t.int} DEFAULT 1`);
        await ensureColumn('devices', 'plc_timeout', `${t.int} DEFAULT 5000`);
        await ensureColumn('devices', 'plc_retry_interval', `${t.int} DEFAULT 10000`);
        await ensureColumn('devices', 'plc_max_retries', `${t.int} DEFAULT 0`);

        await ensureColumn('data_points', 'sample_interval_ms', `${t.int} DEFAULT 1000`);
        await ensureColumn('data_points', 'history_mode', `${t.string(32)} DEFAULT 'recent'`);
        await ensureColumn('data_points', 'history_days', `${t.int} DEFAULT 30`);
        await ensureColumn('data_points', 'access_type', `${t.string(32)} DEFAULT 'READ'`);
        await ensureColumn('data_points', 'db_number', `${t.int} NULL`);
        await ensureColumn('data_points', 'db_byte_offset', `${t.int} NULL`);
        await ensureColumn('data_points', 'bit_offset', `${t.int} NULL`);
        await ensureColumn('data_points', 'point_kind', `${t.string(32)} DEFAULT 'normal'`);
        await ensureColumn('data_points', 'alarm_record_role', `${t.string(64)} DEFAULT ''`);
        await ensureColumn('data_points', 'alarm_text', `${t.text}`);
        await ensureColumn('data_points', 'alarm_level', `${t.string(32)} DEFAULT 'WARNING'`);
        await ensureColumn('data_points', 'alarm_condition', `${t.string(64)} DEFAULT '!=0'`);
        await ensureColumn('data_points', 'voice_config', `${t.text}`);

        await ensureColumn('scenes', 'draft_json', `${t.json}`);
        await ensureColumn('scenes', 'draft_revision', `${t.int} DEFAULT 0`);
        await ensureColumn('scenes', 'published_release_id', `${t.string(128)} NULL`);

        await ensureColumn('releases', 'scene_id', `${t.string(128)} NULL`);
        await ensureColumn('releases', 'notes', `${t.text}`);
        await ensureColumn('releases', 'schema_version', `${t.int} DEFAULT 1`);
        await ensureColumn('releases', 'draft_revision', `${t.int} DEFAULT 0`);
    }

    async function createIndex(indexName, table, columnsSql, options = {}) {
        const dialect = dialectName();
        if (dialect === 'mysql') {
            const [rows] = await queryMysql(
                `SELECT COUNT(*) AS cnt FROM information_schema.statistics WHERE table_schema = ? AND table_name = ? AND index_name = ?`,
                [getActiveConfig().database, table, indexName]
            );
            if (rows[0].cnt > 0) return;
        } else if (dialect === 'postgres') {
            const result = await getPool().query('SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1', [indexName]);
            if (result.rowCount > 0) return;
        } else if (dialect === 'sqlserver') {
            const result = await getPool().request().query(
                `SELECT 1 FROM sys.indexes WHERE name = N'${indexName}' AND object_id = OBJECT_ID(N'${table}')`
            );
            if (result.recordset.length > 0) return;
        } else {
            const row = getSqliteDb().prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(indexName);
            if (row) return;
        }
        const filter = options.unique && dialect === 'sqlserver' ? ` WHERE ${columnsSql} IS NOT NULL` : '';
        await rawQuery(`CREATE ${options.unique ? 'UNIQUE ' : ''}INDEX ${quoteIdentifier(indexName)} ON ${tableName(table)} (${columnsSql})${filter}`);
    }

    async function initTables() {
        const t = schemaTypes();
        await createTable('factories', `
        id ${t.string(128)} PRIMARY KEY,
        name ${t.string(120)} NOT NULL,
        location_json ${t.json},
        is_enabled ${t.bool} DEFAULT 1,
        collection_enabled ${t.bool} NOT NULL DEFAULT 1,
        sort_order ${t.int} DEFAULT 0,
        created_at ${t.datetime} DEFAULT CURRENT_TIMESTAMP,
        updated_at ${t.datetime} DEFAULT CURRENT_TIMESTAMP
    `);
        await createTable('factory_settings', `
        factory_id ${t.string(128)} NOT NULL,
        ${quoteIdentifier('key')} ${t.string(128)} NOT NULL,
        value ${t.text} NOT NULL,
        updated_at ${t.datetime} DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (factory_id, ${quoteIdentifier('key')})
    `);
        await createTable('workshops', `
        id ${t.string(64)} PRIMARY KEY,
        factory_id ${t.string(128)} NULL,
        name ${t.string(255)} NOT NULL,
        sort_order ${t.int} DEFAULT 0,
        layout_json ${t.json},
        created_at ${t.datetime} DEFAULT CURRENT_TIMESTAMP
    `);
        await createTable('lines', `
        id ${t.string(64)} PRIMARY KEY,
        name ${t.string(255)} NOT NULL,
        workshop_id ${t.string(64)},
        layout_json ${t.json},
        sort_order ${t.int} DEFAULT 0,
        created_at ${t.datetime} DEFAULT CURRENT_TIMESTAMP
    `);
        await createTable('devices', `
        id ${t.string(64)} PRIMARY KEY,
        name ${t.string(255)} NOT NULL,
        line_id ${t.string(64)},
        model_type ${t.string(128)} DEFAULT 'builtin_furnace',
        model_file ${t.text},
        template_id ${t.string(128)} DEFAULT '',
        instance_config ${t.json},
        pos_x ${t.double} DEFAULT 0,
        pos_y ${t.double} DEFAULT 0,
        pos_z ${t.double} DEFAULT 0,
        rotation_y ${t.double} DEFAULT 0,
        scale ${t.double} DEFAULT 1,
        coordinate_space ${t.string(32)} DEFAULT 'line_local',
        sort_order ${t.int} DEFAULT 0,
        plc_enabled ${t.bool} DEFAULT 0,
        plc_protocol ${t.string(32)} DEFAULT 'S7',
        plc_ip ${t.string(128)} DEFAULT '',
        plc_port ${t.int} DEFAULT 102,
        plc_options ${t.json},
        plc_rack ${t.int} DEFAULT 0,
        plc_slot ${t.int} DEFAULT 1,
        plc_timeout ${t.int} DEFAULT 5000,
        plc_retry_interval ${t.int} DEFAULT 10000,
        plc_max_retries ${t.int} DEFAULT 0,
        created_at ${t.datetime} DEFAULT CURRENT_TIMESTAMP
    `);
        await createTable('data_points', `
        id ${t.autoId},
        device_id ${t.string(64)},
        name ${t.string(128)} NOT NULL,
        label ${t.string(255)} NOT NULL,
        plc_tag ${t.string(255)} NOT NULL,
        data_type ${t.string(32)} DEFAULT 'WORD',
        category ${t.string(64)} DEFAULT '',
        value_role ${t.string(128)} DEFAULT '',
        quality ${t.string(32)} DEFAULT 'good',
        scale ${t.double} DEFAULT 1,
        offset ${t.double} DEFAULT 0,
        expression ${t.text},
        display_format ${t.string(64)} DEFAULT '',
        unit ${t.string(32)} DEFAULT '',
        sample_interval_ms ${t.int} DEFAULT 1000,
        access_type ${t.string(32)} DEFAULT 'READ',
        db_number ${t.int} NULL,
        db_byte_offset ${t.int} NULL,
        bit_offset ${t.int} NULL,
        point_kind ${t.string(32)} DEFAULT 'normal',
        alarm_record_role ${t.string(64)} DEFAULT '',
        alarm_text ${t.text},
        alarm_level ${t.string(32)} DEFAULT 'WARNING',
        alarm_condition ${t.string(64)} DEFAULT '!=0',
        voice_config ${t.text},
        alarm_high ${t.double} NULL,
        alarm_low ${t.double} NULL
    `);
        await createTable('models', `
        id ${t.string(128)} PRIMARY KEY,
        name ${t.string(255)} NOT NULL,
        file_path ${t.text} NOT NULL,
        factory_id ${t.string(128)} NULL,
        placement_level ${t.string(32)} DEFAULT 'device',
        asset_type ${t.string(64)} DEFAULT 'model',
        tags ${t.json},
        thumbnail ${t.text},
        default_scale ${t.double} DEFAULT 1,
        metadata ${t.json},
        created_at ${t.datetime} DEFAULT CURRENT_TIMESTAMP
    `);
        await createTable('projects', `
        id ${t.string(128)} PRIMARY KEY,
        factory_id ${t.string(128)} NULL,
        name ${t.string(255)} NOT NULL,
        description ${t.text},
        is_active ${t.bool} DEFAULT 0,
        created_at ${t.datetime} DEFAULT CURRENT_TIMESTAMP,
        updated_at ${t.datetime} DEFAULT CURRENT_TIMESTAMP
    `);
        await createTable('scenes', `
        id ${t.string(128)} PRIMARY KEY,
        project_id ${t.string(128)},
        name ${t.string(255)} NOT NULL,
        scene_type ${t.string(64)} DEFAULT 'factory_overview',
        layout_json ${t.json},
        camera_json ${t.json},
        theme_json ${t.json},
        is_active ${t.bool} DEFAULT 0,
        sort_order ${t.int} DEFAULT 0,
        created_at ${t.datetime} DEFAULT CURRENT_TIMESTAMP,
        updated_at ${t.datetime} DEFAULT CURRENT_TIMESTAMP
    `);
        await createTable('device_templates', `
        id ${t.string(128)} PRIMARY KEY,
        name ${t.string(255)} NOT NULL,
        model_type ${t.string(128)} DEFAULT 'builtin_furnace',
        default_config ${t.json},
        created_at ${t.datetime} DEFAULT CURRENT_TIMESTAMP
    `);
        await createTable('datapoint_templates', `
        id ${t.string(128)} PRIMARY KEY,
        device_template_id ${t.string(128)},
        name ${t.string(128)} NOT NULL,
        label ${t.string(255)} NOT NULL,
        category ${t.string(64)} DEFAULT '',
        value_role ${t.string(128)} DEFAULT '',
        data_type ${t.string(32)} DEFAULT 'WORD',
        unit ${t.string(32)} DEFAULT '',
        scale ${t.double} DEFAULT 1,
        offset ${t.double} DEFAULT 0,
        expression ${t.text},
        display_format ${t.string(64)} DEFAULT '',
        sort_order ${t.int} DEFAULT 0
    `);
        await createTable('widgets', `
        id ${t.string(128)} PRIMARY KEY,
        scene_id ${t.string(128)},
        widget_type ${t.string(64)} NOT NULL,
        title ${t.string(255)} DEFAULT '',
        config_json ${t.json},
        binding_json ${t.json},
        x ${t.double} DEFAULT 0,
        y ${t.double} DEFAULT 0,
        w ${t.double} DEFAULT 1,
        h ${t.double} DEFAULT 1,
        sort_order ${t.int} DEFAULT 0,
        visible ${t.bool} DEFAULT 1
    `);
        await createTable('bindings', `
        id ${t.string(128)} PRIMARY KEY,
        widget_id ${t.string(128)},
        source_type ${t.string(64)} DEFAULT 'device',
        source_id ${t.string(128)} DEFAULT '',
        path ${t.string(255)} DEFAULT '',
        transform ${t.text},
        fallback ${t.text}
    `);
        await createTable('releases', `
        id ${t.string(128)} PRIMARY KEY,
        project_id ${t.string(128)},
        version ${t.string(64)} NOT NULL,
        snapshot_json ${t.json},
        is_current ${t.bool} DEFAULT 0,
        created_at ${t.datetime} DEFAULT CURRENT_TIMESTAMP
    `);
        await createTable('event_logs', `
        id ${t.autoId},
        event_type ${t.string(64)} DEFAULT 'alarm',
        level ${t.string(32)} DEFAULT 'info',
        source_id ${t.string(128)} DEFAULT '',
        title ${t.string(255)} NOT NULL,
        message ${t.text},
        value ${t.text},
        quality ${t.string(32)} DEFAULT 'good',
        occurred_at ${t.datetime} DEFAULT CURRENT_TIMESTAMP,
        acknowledged ${t.bool} DEFAULT 0
    `);
        await createTable('metric_snapshots', `
        id ${t.autoId},
        snapshot_time ${t.datetime} DEFAULT CURRENT_TIMESTAMP,
        current_output ${t.int} DEFAULT 0,
        daily_target ${t.int} DEFAULT 0,
        overall_oee ${t.double} DEFAULT 0,
        energy_consumption ${t.double} DEFAULT 0,
        running_devices ${t.int} DEFAULT 0,
        alarm_devices ${t.int} DEFAULT 0,
        online_devices ${t.int} DEFAULT 0,
        total_devices ${t.int} DEFAULT 0
    `);
        await createTable('settings', `
        ${quoteIdentifier('key')} ${t.string(128)} PRIMARY KEY,
        value ${t.text} NOT NULL
    `);

        // Raw configured-point history is independent of a dashboard's viewport.
        // No cascade delete: backups include this ordinary business table.
        await createTable('point_samples', `
        sample_key ${t.string(64)} PRIMARY KEY,
        factory_id ${t.string(128)} NOT NULL,
        device_id ${t.string(128)} NOT NULL,
        point_id ${t.string(128)} NOT NULL,
        point_key ${t.string(255)} NOT NULL,
        point_name ${t.string(255)}, unit ${t.string(64)},
        source_mode ${t.string(32)} NOT NULL,
        sampled_at ${t.double} NOT NULL,
        value_json ${t.text}, value_number ${t.double},
        quality ${t.string(32)} NOT NULL
    `);

        await ensureSchemaColumns();

        await createIndex('idx_workshops_factory', 'workshops', `${quoteIdentifier('factory_id')}, ${quoteIdentifier('sort_order')}`);
        await createIndex('idx_factories_enabled_order', 'factories', `${quoteIdentifier('is_enabled')}, ${quoteIdentifier('sort_order')}`);
        await createIndex('idx_projects_factory', 'projects', `${quoteIdentifier('factory_id')}, ${quoteIdentifier('is_active')}`);
        await createIndex('idx_models_factory_level', 'models', `${quoteIdentifier('factory_id')}, ${quoteIdentifier('placement_level')}`);
        await createIndex('idx_event_logs_factory_time', 'event_logs', `${quoteIdentifier('factory_id')}, ${quoteIdentifier('occurred_at')} DESC, ${quoteIdentifier('id')} DESC`);
        await createIndex('idx_event_logs_collector_event', 'event_logs', quoteIdentifier('collector_event_id'), { unique: true });
        await createIndex('idx_metrics_factory_time', 'metric_snapshots', `${quoteIdentifier('factory_id')}, ${quoteIdentifier('snapshot_time')} DESC, ${quoteIdentifier('id')} DESC`);
        await createIndex('idx_point_samples_scope_time', 'point_samples', `${quoteIdentifier('factory_id')}, ${quoteIdentifier('device_id')}, ${quoteIdentifier('point_id')}, ${quoteIdentifier('sampled_at')}`);
        await createIndex('idx_point_samples_expiry', 'point_samples', `${quoteIdentifier('retention_until')}, ${quoteIdentifier('sample_key')}`);
        await createIndex('idx_metric_snapshots_expiry', 'metric_snapshots', `${quoteIdentifier('retention_until')}, ${quoteIdentifier('id')}`);
        await createIndex('idx_factory_settings_key', 'factory_settings', `${quoteIdentifier('factory_id')}, ${quoteIdentifier('key')}`);
        await createIndex('idx_lines_workshop', 'lines', `${quoteIdentifier('workshop_id')}, ${quoteIdentifier('sort_order')}`);
        await createIndex('idx_devices_line', 'devices', `${quoteIdentifier('line_id')}, ${quoteIdentifier('sort_order')}`);
        await createIndex('idx_data_points_device', 'data_points', quoteIdentifier('device_id'));
        await createIndex('idx_widgets_scene', 'widgets', `${quoteIdentifier('scene_id')}, ${quoteIdentifier('sort_order')}`);
        await createIndex('idx_releases_project_current', 'releases', `${quoteIdentifier('project_id')}, ${quoteIdentifier('is_current')}`);
        await createIndex('idx_event_logs_time', 'event_logs', `${quoteIdentifier('occurred_at')} DESC, ${quoteIdentifier('id')} DESC`);
        await createIndex('idx_metric_snapshots_time', 'metric_snapshots', `${quoteIdentifier('snapshot_time')} DESC, ${quoteIdentifier('id')} DESC`);
    }

    return {
        schemaTypes,
        createTable,
        columnExists,
        ensureColumn,
        ensureSchemaColumns,
        initTables,
        createIndex
    };
}

module.exports = { createSchemaManager };
