'use strict';

const {
    safeObject,
    finiteNumber,
    normalizeAngleDegrees,
    normalizeSpatialTransform,
    defaultWorkshopLayout,
    normalizeWorkshopLayout,
    normalizeLineLayout,
    localToParentPoint,
    parentToLocalPoint,
    composeSpatialTransforms,
    deviceYawToDegrees,
    deviceYawFromDegrees,
    effectiveDeviceLineId,
    configuredDeviceWorkshopId
} = require('../utils/spatialLayout');

const DEFAULT_NATIVE_FURNACE_MODEL_ID = 'photo_multipurpose_furnace_v6';

function parseJsonObject(value, fallback = {}) {
    if (!value) return fallback;
    if (typeof value === 'object') return value;
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch {
        return fallback;
    }
}

function roundSpatialNumber(value, digits = 6) {
    const factor = 10 ** digits;
    return Math.round(finiteNumber(value, 0) * factor) / factor;
}

function hasSpatialLayout(value) {
    const source = safeObject(value);
    return Number(source.version || 0) >= 2 && source.transform && typeof source.transform === 'object';
}

function migratedSpatialLayout(source, normalized) {
    // A necessary legacy coordinate conversion may add the current structural
    // fields, but is not permission to discard another author's extensions.
    const result = { ...safeObject(source), ...normalized,
        transform: { ...safeObject(source?.transform), ...normalized.transform } };
    for (const field of ['size', 'boundary']) {
        if (normalized[field]) result[field] = { ...safeObject(source?.[field]), ...normalized[field] };
    }
    for (const field of ['lanes', 'rails']) {
        if (!Array.isArray(normalized[field])) continue;
        const originals = Array.isArray(source?.[field]) ? source[field] : [];
        result[field] = normalized[field].map((item, index) => ({
            ...safeObject(originals.find(original => String(original?.id || '') === item.id) || originals[index]), ...item
        }));
    }
    return result;
}

function addSpatialPoint(bounds, point) {
    if (!point || !Number.isFinite(Number(point.x)) || !Number.isFinite(Number(point.z))) return bounds;
    const x = Number(point.x);
    const z = Number(point.z);
    if (!bounds) return { minX: x, maxX: x, minZ: z, maxZ: z };
    bounds.minX = Math.min(bounds.minX, x);
    bounds.maxX = Math.max(bounds.maxX, x);
    bounds.minZ = Math.min(bounds.minZ, z);
    bounds.maxZ = Math.max(bounds.maxZ, z);
    return bounds;
}

function derivedWorkshopLayout(bounds) {
    if (!bounds) return defaultWorkshopLayout();
    const centerX = (bounds.minX + bounds.maxX) * 0.5;
    const centerZ = (bounds.minZ + bounds.maxZ) * 0.5;
    const width = Math.max(100, Math.ceil(((bounds.maxX - bounds.minX) + 24) / 10) * 10);
    const depth = Math.max(80, Math.ceil(((bounds.maxZ - bounds.minZ) + 24) / 10) * 10);
    return normalizeWorkshopLayout({
        version: 2,
        transform: { x: centerX, y: 0, z: centerZ, rotationY: 0 },
        size: { width, depth, height: 8 },
        boundary: { enabled: true }
    });
}

async function migrateSpatialHierarchyV2(db) {
    const workshops = await db.all('SELECT * FROM workshops ORDER BY sort_order ASC, id ASC');
    const lines = await db.all('SELECT * FROM `lines` ORDER BY sort_order ASC, id ASC');
    const devices = await db.all('SELECT * FROM devices ORDER BY line_id, sort_order ASC, id ASC');
    if (!workshops.length) return;

    const firstWorkshopId = workshops[0].id;
    const workshopById = new Map(workshops.map(workshop => [String(workshop.id), workshop]));
    const lineById = new Map(lines.map(line => [String(line.id), line]));
    const workshopMigrationIds = new Set(workshops.filter(workshop => !hasSpatialLayout(workshop.layout_json)).map(workshop => String(workshop.id)));
    const lineMigrationIds = new Set(lines.filter(line => !hasSpatialLayout(line.layout_json)
        || workshopMigrationIds.has(String(line.workshop_id))).map(line => String(line.id)));
    const deviceMigrationIds = new Set(devices.filter(device => {
        const line = lineById.get(effectiveDeviceLineId(device));
        const configuredWorkshopId = configuredDeviceWorkshopId(device);
        const workshopId = String(line?.workshop_id || configuredWorkshopId || firstWorkshopId);
        // Explicit local coordinates belong to their saved parent, not to the
        // set of other objects still needing migration. A v2 line can itself
        // be rebased into a newly derived workshop while retaining its world
        // basis; its already-local devices must not be rounded or relinked.
        if (device.coordinate_space === 'line_local' && line && hasSpatialLayout(line.layout_json)) return false;
        if (device.coordinate_space === 'workshop_local' && (line || configuredWorkshopId)
            && workshopById.has(workshopId) && !workshopMigrationIds.has(workshopId)) return false;
        return true;
    }).map(device => String(device.id)));
    const environmentRow = await db.get('SELECT value FROM settings WHERE `key` = ?', ['native_environment_config']);
    const environment = safeObject(environmentRow?.value);
    const walls = Array.isArray(environment.walls) ? environment.walls : [];
    const wallMigrationIndices = new Set(walls.flatMap((wall, index) => {
        const workshopId = String(wall?.workshopId || wall?.workshop_id || '').trim();
        return wall?.coordinateSpace === 'workshop_local' && workshopById.has(workshopId)
            && !workshopMigrationIds.has(workshopId) ? [] : [index];
    }));
    // No new marker: the saved coordinate/layout contract is the authority.
    // Besides preventing repeated +/-PI wrapping, this preserves the exact
    // authored precision and JSON bytes on every commissioned-app restart.
    if (!workshopMigrationIds.size && !lineMigrationIds.size && !deviceMigrationIds.size && !wallMigrationIndices.size) return;
    const initialWorkshopTransforms = new Map();
    const initialLineWorldTransforms = new Map();
    const lineLayoutSources = new Map();

    workshops.forEach((workshop) => {
        initialWorkshopTransforms.set(
            String(workshop.id),
            hasSpatialLayout(workshop.layout_json)
                ? normalizeWorkshopLayout(workshop.layout_json).transform
                : normalizeSpatialTransform({})
        );
    });

    lines.forEach((line, index) => {
        const source = safeObject(line.layout_json);
        lineLayoutSources.set(String(line.id), source);
        const workshopTransform = initialWorkshopTransforms.get(String(line.workshop_id))
            || normalizeSpatialTransform({});
        const lineTransform = hasSpatialLayout(source)
            ? normalizeLineLayout(source).transform
            : { x: 0, y: 0, z: -index * 16, rotationY: 0 };
        initialLineWorldTransforms.set(
            String(line.id),
            composeSpatialTransforms(workshopTransform, lineTransform)
        );
    });

    const boundsByWorkshop = new Map(workshops.map(workshop => [String(workshop.id), null]));
    lines.forEach((line) => {
        const workshopId = String(line.workshop_id || firstWorkshopId);
        const lineWorld = initialLineWorldTransforms.get(String(line.id)) || normalizeSpatialTransform({});
        let bounds = boundsByWorkshop.get(workshopId) || null;
        bounds = addSpatialPoint(bounds, lineWorld);
        const layout = normalizeLineLayout(line.layout_json);
        for (const item of [...layout.lanes, ...layout.rails]) {
            const halfLength = finiteNumber(item.length, 60, 1, 10000) * 0.5;
            bounds = addSpatialPoint(bounds, localToParentPoint({ x: -halfLength, y: 0, z: item.offsetZ }, lineWorld));
            bounds = addSpatialPoint(bounds, localToParentPoint({ x: halfLength, y: 0, z: item.offsetZ }, lineWorld));
        }
        boundsByWorkshop.set(workshopId, bounds);
    });

    devices.forEach((device) => {
        const effectiveLineId = effectiveDeviceLineId(device);
        const line = lineById.get(effectiveLineId);
        const workshopId = String(line?.workshop_id || configuredDeviceWorkshopId(device) || firstWorkshopId);
        const coordinateSpace = String(device.coordinate_space || 'legacy_world');
        const localPoint = { x: device.pos_x, y: device.pos_y, z: device.pos_z };
        let worldPoint = localPoint;
        if (coordinateSpace === 'line_local' && line) {
            worldPoint = localToParentPoint(localPoint, initialLineWorldTransforms.get(effectiveLineId));
        } else if (coordinateSpace === 'workshop_local') {
            worldPoint = localToParentPoint(
                localPoint,
                initialWorkshopTransforms.get(workshopId) || normalizeSpatialTransform({})
            );
        }
        boundsByWorkshop.set(workshopId, addSpatialPoint(boundsByWorkshop.get(workshopId) || null, worldPoint));
    });

    const finalWorkshopLayouts = new Map();
    workshops.forEach((workshop) => {
        const workshopId = String(workshop.id);
        finalWorkshopLayouts.set(
            workshopId,
            hasSpatialLayout(workshop.layout_json)
                ? normalizeWorkshopLayout(workshop.layout_json)
                : derivedWorkshopLayout(boundsByWorkshop.get(workshopId))
        );
    });

    const finalLineLayouts = new Map();
    const finalLineWorldTransforms = new Map();
    lines.forEach((line) => {
        const lineId = String(line.id);
        const workshopLayout = finalWorkshopLayouts.get(String(line.workshop_id)) || defaultWorkshopLayout();
        const source = lineLayoutSources.get(lineId) || {};
        let lineLayout;
        if (hasSpatialLayout(source) && hasSpatialLayout(workshopById.get(String(line.workshop_id))?.layout_json)) {
            lineLayout = normalizeLineLayout(source);
        } else {
            const initialWorld = initialLineWorldTransforms.get(lineId) || normalizeSpatialTransform({});
            const localPosition = parentToLocalPoint(initialWorld, workshopLayout.transform);
            lineLayout = normalizeLineLayout({ ...source, transform: { ...safeObject(source.transform),
                x: localPosition.x, y: localPosition.y, z: localPosition.z,
                rotationY: normalizeAngleDegrees(initialWorld.rotationY - workshopLayout.transform.rotationY)
            } });
        }
        finalLineLayouts.set(lineId, lineLayout);
        finalLineWorldTransforms.set(
            lineId,
            composeSpatialTransforms(workshopLayout.transform, lineLayout.transform)
        );
    });

    const normalizedWalls = walls.map((rawWall, index) => {
        if (!wallMigrationIndices.has(index)) return rawWall;
        const wall = rawWall && typeof rawWall === 'object' ? { ...rawWall } : {};
        const existingWorkshopId = String(wall.workshopId || wall.workshop_id || '').trim();
        let workshopId = workshopById.has(existingWorkshopId) ? existingWorkshopId : '';
        let worldPoint = { x: wall.x, y: wall.baseY, z: wall.z };
        let worldRotation = finiteNumber(wall.rotationY, 0, -100000, 100000);

        if (workshopId && wall.coordinateSpace === 'workshop_local') {
            const layout = finalWorkshopLayouts.get(workshopId) || defaultWorkshopLayout();
            worldPoint = localToParentPoint(worldPoint, layout.transform);
            worldRotation += layout.transform.rotationY;
        }

        if (!workshopId) {
            const candidates = workshops.map((workshop) => {
                const layout = finalWorkshopLayouts.get(String(workshop.id)) || defaultWorkshopLayout();
                const local = parentToLocalPoint(worldPoint, layout.transform);
                const inside = Math.abs(local.x) <= layout.size.width * 0.5
                    && Math.abs(local.z) <= layout.size.depth * 0.5;
                return {
                    id: String(workshop.id),
                    layout,
                    local,
                    inside,
                    score: inside
                        ? layout.size.width * layout.size.depth
                        : Math.hypot(local.x, local.z) + 1000000
                };
            }).sort((a, b) => a.score - b.score);
            workshopId = candidates[0]?.id || firstWorkshopId;
        }

        const workshopLayout = finalWorkshopLayouts.get(workshopId) || defaultWorkshopLayout();
        const localPoint = parentToLocalPoint(worldPoint, workshopLayout.transform);
        return {
            ...wall,
            id: String(wall.id || `wall_${index + 1}`),
            workshopId,
            coordinateSpace: 'workshop_local',
            x: roundSpatialNumber(localPoint.x),
            baseY: roundSpatialNumber(localPoint.y),
            z: roundSpatialNumber(localPoint.z),
            rotationY: normalizeAngleDegrees(worldRotation - workshopLayout.transform.rotationY)
        };
    });

    await db.transaction(async (tx) => {
        for (const workshop of workshops) {
            if (!workshopMigrationIds.has(String(workshop.id))) continue;
            const layout = finalWorkshopLayouts.get(String(workshop.id)) || defaultWorkshopLayout();
            await tx.run('UPDATE workshops SET layout_json = ? WHERE id = ?', [
                JSON.stringify(migratedSpatialLayout(safeObject(workshop.layout_json), layout)), workshop.id
            ]);
        }
        for (const line of lines) {
            if (!lineMigrationIds.has(String(line.id))) continue;
            const layout = finalLineLayouts.get(String(line.id)) || normalizeLineLayout(line.layout_json);
            await tx.run('UPDATE `lines` SET layout_json = ? WHERE id = ?', [
                JSON.stringify(migratedSpatialLayout(safeObject(line.layout_json), layout)), line.id
            ]);
        }
        for (const device of devices) {
            if (!deviceMigrationIds.has(String(device.id))) continue;
            const inferredLineId = effectiveDeviceLineId(device);
            const line = lineById.get(inferredLineId);
            const workshopId = String(line?.workshop_id || configuredDeviceWorkshopId(device) || firstWorkshopId);
            const initialWorkshopTransform = initialWorkshopTransforms.get(workshopId) || normalizeSpatialTransform({});
            const finalWorkshopLayout = finalWorkshopLayouts.get(workshopId) || defaultWorkshopLayout();
            const currentCoordinateSpace = String(device.coordinate_space || 'legacy_world');
            const currentPoint = { x: device.pos_x, y: device.pos_y, z: device.pos_z };
            let worldPoint = currentPoint;
            let worldYaw = deviceYawToDegrees(device.rotation_y);

            if (currentCoordinateSpace === 'line_local' && line) {
                const parent = initialLineWorldTransforms.get(inferredLineId) || normalizeSpatialTransform({});
                worldPoint = localToParentPoint(currentPoint, parent);
                worldYaw += parent.rotationY;
            } else if (currentCoordinateSpace === 'workshop_local') {
                worldPoint = localToParentPoint(currentPoint, initialWorkshopTransform);
                worldYaw += initialWorkshopTransform.rotationY;
            }

            const parentTransform = line
                ? (finalLineWorldTransforms.get(inferredLineId) || finalWorkshopLayout.transform)
                : finalWorkshopLayout.transform;
            const localPoint = parentToLocalPoint(worldPoint, parentTransform);
            const coordinateSpace = line ? 'line_local' : 'workshop_local';
            const instanceConfig = safeObject(device.instance_config);
            if (!line && !configuredDeviceWorkshopId(device)) instanceConfig.workshop_id = workshopId;

            await tx.run(`UPDATE devices SET line_id = ?, pos_x = ?, pos_y = ?, pos_z = ?,
                rotation_y = ?, coordinate_space = ?, instance_config = ? WHERE id = ?`, [
                line ? inferredLineId : (device.line_id || null),
                roundSpatialNumber(localPoint.x),
                roundSpatialNumber(localPoint.y),
                roundSpatialNumber(localPoint.z),
                roundSpatialNumber(deviceYawFromDegrees(worldYaw - parentTransform.rotationY, device.rotation_y)),
                coordinateSpace,
                JSON.stringify(instanceConfig),
                device.id
            ]);
        }
        if (wallMigrationIndices.size) {
            await tx.run('UPDATE settings SET value = ? WHERE `key` = ?', [
                JSON.stringify({ ...environment, version: 3, walls: normalizedWalls }),
                'native_environment_config'
            ]);
        }
    });
}

async function migrateDefaultFurnacesToNativeModel(db, nativeFurnaceModelId = DEFAULT_NATIVE_FURNACE_MODEL_ID) {
    const migrationKey = 'native_model_default_furnace_migrated';
    const migrated = await db.get('SELECT value FROM settings WHERE `key` = ?', [migrationKey]);
    if (String(migrated?.value || '') === '1') return;

    // Only replace the untouched factory seed devices. Uploaded models, renamed IDs and
    // devices with instance-specific configuration remain exactly as the engineer set them.
    await db.run(`UPDATE devices SET model_type = ?
        WHERE model_type IN ('box_atmosphere_furnace', 'builtin_furnace', 'photo_multipurpose_furnace_v5')
        AND id LIKE 'Furnace_%'
        AND (model_file IS NULL OR model_file = '')
        AND (instance_config IS NULL OR instance_config = '' OR instance_config = '{}')`, [nativeFurnaceModelId]);
    await db.run(`UPDATE device_templates SET model_type = ?
        WHERE id = 'tpl_multipurpose_furnace'
        AND model_type IN ('box_atmosphere_furnace', 'builtin_furnace', 'photo_multipurpose_furnace_v5')`, [nativeFurnaceModelId]);
    await db.upsert('settings', { key: migrationKey, value: '1' }, 'key');
}

async function mergeWidgetDefaultConfig(db, widgetId, defaults) {
    const widget = await db.get('SELECT config_json FROM widgets WHERE id = ?', [widgetId]);
    if (!widget) return;

    const current = parseJsonObject(widget.config_json, {});
    const merged = { ...defaults, ...current };
    const changed = Object.keys(defaults).some(key => current[key] === undefined);
    if (!changed) return;

    await db.run('UPDATE widgets SET config_json = ? WHERE id = ?', [JSON.stringify(merged), widgetId]);
}

module.exports = {
    roundSpatialNumber,
    hasSpatialLayout,
    migratedSpatialLayout,
    addSpatialPoint,
    derivedWorkshopLayout,
    migrateSpatialHierarchyV2,
    migrateDefaultFurnacesToNativeModel,
    mergeWidgetDefaultConfig
};
