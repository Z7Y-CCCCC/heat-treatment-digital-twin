import { computed, nextTick } from 'vue'
import * as THREE from 'three'
import { fitCameraBox } from '../../../utils/cameraBoxFit.js'
import { transformValues } from '../utils/workshopTransform.js'
import { deviceTransformPayload } from '../../../../../shared/deviceAuthoring.mjs'
import { normalizeDeviceGround } from '../../../../../shared/industrialGround.mjs'
import { lineSceneUnitsPerMeter } from '../../../../../shared/lineRailSpacing.mjs'
import { normalizeWorkshopLayout } from '../../../utils/spatialLayout.js'
import {
    sortByOrder,
    numberOrDefault,
    parseInstanceConfig,
    stringifyInstanceConfigForEdit,
    isAuxiliaryDeviceConfig
} from '../utils/common.js'

export function useSiteComposer({
    workshops,
    lines,
    placedLines,
    devices,
    models,
    activeTab,
    arrangementLayer,
    arrangementView,
    selectedWorkshopEditor,
    savedWorkshopLayoutSnapshots,
    composerGroundPreviews,
    composerGroundWarning,
    composerPreviewShellRef,
    composerLayoutPanelRef,
    selectedComposerLineId,
    selectedComposerDeviceId,
    composerPreviewMode,
    composerPreviewStatus,
    composerTool,
    composerSpatial,
    composerSnap,
    composerGesture,
    composerHistoryVersion,
    composerHistory,
    arrangementComposerBaseline,
    composerBulkSaving,
    isComposerPreviewWide,
    composerLayoutPanelPosition,
    composerDraft,
    isArrangementBusy,
    getComposerRuntime,
    getComposerTransform,
    setComposerPreviewFailureCount,
    getWorkshopLayout,
    getLineLayout,
    getLineBaseZ,
    resolveDeviceLayoutTarget,
    stageArrangementDevice,
    scheduleComposerPreview,
    sendNativePreviewCameraAction,
    reloadSavedNativeScenePreview,
    loadDevices,
    openAppDialog,
    alert,
    confirm,
    snapshotJson,
    canAdminPage,
    adminApi,
    normalizePlcProtocol,
    normalizePlcOptions
}) {
    let composerResizeObserver = null
    let composerLayoutPanelDrag = null
    let composerGestureBefore = null

    function getDeviceDefaultInstanceConfig(device = {}) {
        const config = parseInstanceConfig(device.instance_config)
        const modelType = device.model_type || 'builtin_furnace'
        const caption = device.name || device.id || ''

        if (modelType === 'transfer_cart' || config.role === 'transfer_cart') {
            return {
                role: 'transfer_cart',
                workshop_id: getDeviceWorkshopId(device) || workshops.value[0]?.id || '',
                caption: caption || '料车',
                animationProfile: 'transfer_cart',
                scaleMultiplier: 1
            }
        }

        if (modelType === 'builtin_furnace' || modelType === 'box_atmosphere_furnace' || modelType.includes('furnace')) {
            return {
                caption: caption || '多用炉',
                animationProfile: 'furnace',
                dataProfile: 'heat_treatment',
                scaleMultiplier: 1,
                labelY: 3.3,
                statusLightY: 2.8
            }
        }

        return {
            caption,
            animationProfile: 'static',
            scaleMultiplier: 1
        }
    }

    function getDeviceWorkshopId(device) {
        const config = parseInstanceConfig(device?.instance_config)
        return config.workshop_id
            || config.workshopId
            || lines.value.find(line => line.id === device?.line_id)?.workshop_id
            || ''
    }

    function buildDevicePayloadForSave(device, workshopId) {
        const payload = { ...device }
        payload.plc_protocol = normalizePlcProtocol(payload.plc_protocol || 'S7')
        payload.plc_options = normalizePlcOptions(payload.plc_protocol, payload.plc_options)
        const isAuxiliary = isAuxiliaryDeviceConfig(payload)
        const config = parseInstanceConfig(payload.instance_config)

        if (isAuxiliary) {
            config.role = payload.model_type === 'transfer_cart' ? 'transfer_cart' : (config.role || 'auxiliary')
            config.workshop_id = workshopId || getDeviceWorkshopId(payload) || workshops.value[0]?.id || ''
            payload.line_id = payload.line_id || null
        } else {
            delete config.workshop_id
            delete config.workshopId
            if (config.role === 'auxiliary' || config.role === 'transfer_cart') delete config.role
        }

        payload.coordinate_space = payload.line_id ? 'line_local' : 'workshop_local'
        payload.instance_config = JSON.stringify(config, null, 2)
        return payload
    }

    function normalizeDeviceConfig(device) {
        const defaultInstanceConfig = getDeviceDefaultInstanceConfig(device)
        return {
            ...device,
            pos_x: numberOrDefault(device.pos_x, 0),
            pos_y: numberOrDefault(device.pos_y, 0),
            pos_z: numberOrDefault(device.pos_z, 0),
            rotation_y: numberOrDefault(device.rotation_y, 0),
            scale: numberOrDefault(device.scale, 1),
            coordinate_space: device.coordinate_space || (device.line_id ? 'line_local' : 'workshop_local'),
            sort_order: numberOrDefault(device.sort_order, 0),
            plc_protocol: normalizePlcProtocol(device.plc_protocol || 'S7'),
            plc_options: normalizePlcOptions(device.plc_protocol || 'S7', device.plc_options),
            instance_config: stringifyInstanceConfigForEdit(device.instance_config, defaultInstanceConfig)
        }
    }

    const selectedComposerLine = computed(() => placedLines.value.find(line => line.id === selectedComposerLineId.value))
    const selectedComposerDevice = computed(() => devices.value.find(device => device.id === selectedComposerDeviceId.value))
    const composerLayoutPanelStyle = computed(() => composerLayoutPanelPosition.left === null
        ? { right: '18px', top: `${composerLayoutPanelPosition.top}px` }
        : { left: `${composerLayoutPanelPosition.left}px`, top: `${composerLayoutPanelPosition.top}px` })
    const composerPreviewDevices = computed(() => devices.value.map(device => {
        const source = device.id === composerDraft.id ? { ...device, ...composerDraft } : device
        return normalizeDeviceConfig(source)
    }))
    const selectedComposerWorkshop = computed(() => selectedWorkshopEditor.value || workshops.value.find(ws => ws.id === selectedComposerLine.value?.workshop_id))
    const selectedComposerDevices = computed(() => sortByOrder(composerPreviewDevices.value.filter(device => {
        return device.line_id === selectedComposerLineId.value && !isAuxiliaryDeviceConfig(device)
    })))
    const selectedComposerAuxDevices = computed(() => sortByOrder(composerPreviewDevices.value.filter(device => {
        return isAuxiliaryDeviceConfig(device) && getDeviceWorkshopId(device) === selectedComposerWorkshop.value?.id
    })))
    const composerRotationDegrees = computed(() => formatComposerRotationDegrees(composerDraft.rotation_y))

    function effectiveGroundWorkshopLayout(workshop) {
        const layout = normalizeWorkshopLayout(getWorkshopLayout(workshop))
        const ground = composerGroundPreviews.value[workshop.id]
        return ground ? { ...layout, ground } : layout
    }

    function previewComposerGround({ id, ground }) {
        if (ground) composerGroundPreviews.value[id] = ground
        else delete composerGroundPreviews.value[id]
        const composerRuntime = getComposerRuntime()
        composerRuntime?.updateGround?.(composerWorkshops.value)
        composerGroundWarning.value = composerRuntime?.groundRenderer?.warning || ''
    }

    function composerGroundSaved({ id, ground, revision }) {
        const workshop = workshops.value.find(ws => ws.id === id)
        if (!workshop) return
        getWorkshopLayout(workshop).ground = ground
        workshop.layout_json = JSON.stringify(getWorkshopLayout(workshop)); workshop.groundRevision = revision
        const saved = JSON.parse(savedWorkshopLayoutSnapshots.value[id] || '{}'); saved.ground = ground
        savedWorkshopLayoutSnapshots.value[id] = JSON.stringify(saved)
    }

    function confirmGroundLeave() {
        return openAppDialog({ title: '地面尚未保存', message: '是否保存当前地面修改？', type: 'warning', showCancel: true, cancelText: '取消', secondaryText: '不保存并切换', confirmText: '保存并切换' })
    }

    const composerDeviceElevation = computed({
        get() {
            const y = numberOrDefault(composerDraft.pos_y, 0)
            if (composerDraft.coordinate_space === 'line_local') return y + numberOrDefault(getLineLayout(lines.value.find(l => l.id === composerDraft.line_id)).transform?.y, 0)
            if (composerDraft.coordinate_space === 'workshop_local') return y
            return y - numberOrDefault(getWorkshopLayout(selectedComposerWorkshop.value).transform?.y, 0)
        },
        set(value) {
            const y = numberOrDefault(value, 0)
            if (composerDraft.coordinate_space === 'line_local') composerDraft.pos_y = y - numberOrDefault(getLineLayout(lines.value.find(l => l.id === composerDraft.line_id)).transform?.y, 0)
            else if (composerDraft.coordinate_space === 'workshop_local') composerDraft.pos_y = y
            else composerDraft.pos_y = y + numberOrDefault(getWorkshopLayout(selectedComposerWorkshop.value).transform?.y, 0)
        }
    })
    const composerDeviceGround = computed(() => normalizeDeviceGround(parseInstanceConfig(composerDraft.instance_config).ground))

    function setComposerDeviceGround(patch) {
        if (!canAdminPage('composer', 'edit')) return
        const config = parseInstanceConfig(composerDraft.instance_config)
        config.ground = normalizeDeviceGround({ ...composerDeviceGround.value, ...patch })
        composerDraft.instance_config = JSON.stringify(config, null, 2)
    }

    function fitComposerGround() {
        const root = getComposerRuntime()?.furnaces.get(composerDraft.id)
        if (!root) return
        root.updateWorldMatrix(true, true)
        const inverse = root.matrixWorld.clone().invert(), bounds = new THREE.Box3()
        root.traverse(node => {
            if (!node.isMesh || !node.geometry) return
            node.geometry.computeBoundingBox()
            const box = node.geometry.boundingBox
            if (!box) return
            for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) bounds.expandByPoint(new THREE.Vector3(x, y, z).applyMatrix4(node.matrixWorld).applyMatrix4(inverse))
        })
        if (bounds.isEmpty()) return
        const size = bounds.getSize(new THREE.Vector3()), scale = Math.abs(root.scale.x) / Math.max(.001, numberOrDefault(composerDraft.scale, 1))
        setComposerDeviceGround({ width: Math.max(.2, roundComposerNumber(size.x * scale, 2)), depth: Math.max(.2, roundComposerNumber(size.z * scale, 2)) })
    }

    function ensureComposerDeviceGround() {
        if (!Object.prototype.hasOwnProperty.call(parseInstanceConfig(composerDraft.instance_config), 'ground')) { setComposerDeviceGround({ enabled: true }); fitComposerGround() }
    }

    function nudgeComposerHeight(delta) {
        composerDeviceElevation.value = roundComposerNumber(composerDeviceElevation.value + delta, 2)
        ensureComposerDeviceGround()
    }

    const composerWorkshops = computed(() => sortByOrder(workshops.value).map(workshop => ({
        ...workshop,
        layout: effectiveGroundWorkshopLayout(workshop),
        devices: sortByOrder(composerPreviewDevices.value.filter(device => {
            return isAuxiliaryDeviceConfig(device) && getDeviceWorkshopId(device) === workshop.id
        })),
        lines: sortByOrder(placedLines.value.filter(line => line.workshop_id === workshop.id)).map(line => ({
            ...line,
            devices: sortByOrder(composerPreviewDevices.value.filter(device => {
                return device.line_id === line.id && !isAuxiliaryDeviceConfig(device)
            }))
        }))
    })))

    function getComposerLineIndex(lineId) {
        let index = 0
        for (const ws of composerWorkshops.value) {
            for (const line of ws.lines || []) {
                if (line.id === lineId) return index
                index += 1
            }
        }
        return -1
    }

    function getComposerWorkshopIndex(workshopId) {
        return composerWorkshops.value.findIndex(ws => ws.id === workshopId)
    }

    function ensureComposerSelection() {
        if (!placedLines.value.length) {
            selectedComposerLineId.value = ''
            selectedComposerDeviceId.value = ''
            return
        }
        if (!selectedComposerLineId.value || !placedLines.value.some(line => line.id === selectedComposerLineId.value)) {
            selectedComposerLineId.value = sortByOrder(placedLines.value)[0]?.id || ''
        }
        const selectableDevices = [...selectedComposerDevices.value, ...selectedComposerAuxDevices.value]
        if (!selectableDevices.some(device => device.id === selectedComposerDeviceId.value)) {
            selectedComposerDeviceId.value = ''
        }
    }

    function syncComposerDraftFromSelection() {
        const device = selectedComposerDevice.value
        if (!device) {
            Object.assign(composerDraft, {
                id: '',
                name: '',
                line_id: selectedComposerLineId.value || '',
                model_type: 'builtin_furnace',
                model_file: '',
                template_id: '',
                instance_config: '{}',
                pos_x: 0,
                pos_y: 0,
                pos_z: 0,
                rotation_y: 0,
                scale: 1,
                coordinate_space: 'line_local',
                sort_order: 0
            })
            return
        }
        Object.assign(composerDraft, normalizeDeviceConfig(device))
        arrangementComposerBaseline.value = snapshotJson(deviceTransformPayload(composerDraft))
    }

    function selectComposerDeviceFromPreview(deviceId) {
        if (activeTab.value === 'composer') stageArrangementDevice()
        if (!devices.value.some(device => device.id === deviceId)) return
        selectedComposerDeviceId.value = deviceId
        composerPreviewMode.value = arrangementLayer.value === 'line' ? 'line' : 'workshop'
    }

    function clearComposerDeviceSelection() {
        selectedComposerDeviceId.value = ''
        if (composerPreviewMode.value === 'device') composerPreviewMode.value = 'line'
        composerPreviewStatus.value = '已取消设备选择'
    }

    function moveComposerLayoutPanel(event) {
        if (!composerLayoutPanelDrag) return
        event.preventDefault()
        const shell = composerPreviewShellRef.value
        const panel = composerLayoutPanelRef.value
        if (!shell || !panel) return
        const shellRect = shell.getBoundingClientRect()
        const panelRect = panel.getBoundingClientRect()
        const minimumTop = 66
        const maximumLeft = Math.max(8, shellRect.width - panelRect.width - 8)
        const maximumTop = Math.max(minimumTop, shellRect.height - panelRect.height - 46)
        composerLayoutPanelPosition.left = Math.max(8, Math.min(maximumLeft, event.clientX - shellRect.left - composerLayoutPanelDrag.offsetX))
        composerLayoutPanelPosition.top = Math.max(minimumTop, Math.min(maximumTop, event.clientY - shellRect.top - composerLayoutPanelDrag.offsetY))
    }

    function finishComposerLayoutPanelDrag() {
        composerLayoutPanelDrag = null
        window.removeEventListener('pointermove', moveComposerLayoutPanel)
        window.removeEventListener('pointerup', finishComposerLayoutPanelDrag)
        window.removeEventListener('pointercancel', finishComposerLayoutPanelDrag)
    }

    function startComposerLayoutPanelDrag(event) {
        if (event.button !== 0) return
        const shell = composerPreviewShellRef.value
        const panel = composerLayoutPanelRef.value
        if (!shell || !panel) return
        event.preventDefault()
        event.stopPropagation()
        const shellRect = shell.getBoundingClientRect()
        const panelRect = panel.getBoundingClientRect()
        composerLayoutPanelPosition.left = panelRect.left - shellRect.left
        composerLayoutPanelPosition.top = panelRect.top - shellRect.top
        composerLayoutPanelDrag = {
            offsetX: event.clientX - panelRect.left,
            offsetY: event.clientY - panelRect.top
        }
        window.addEventListener('pointermove', moveComposerLayoutPanel, { passive: false })
        window.addEventListener('pointerup', finishComposerLayoutPanelDrag)
        window.addEventListener('pointercancel', finishComposerLayoutPanelDrag)
    }

    function nudgeComposerDevice(dx, dz) {
        if (isComposerTransferCart(composerDraft.id)) {
            snapComposerTransferCartToRail({
                x: numberOrDefault(composerDraft.pos_x, 0) + dx,
                y: composerDraft.pos_y,
                z: numberOrDefault(composerDraft.pos_z, 0) + dz
            })
            return
        }
        composerDraft.pos_x = numberOrDefault(composerDraft.pos_x, 0) + dx
        composerDraft.pos_z = numberOrDefault(composerDraft.pos_z, 0) + dz
    }

    function radiansToDegrees(value) {
        const degrees = numberOrDefault(value, 0) * 180 / Math.PI
        const normalized = ((degrees % 360) + 360) % 360
        return Math.abs(normalized - 360) < 0.0001 ? 0 : normalized
    }

    function degreesToRadians(value) {
        return normalizeComposerAngle(numberOrDefault(value, 0) * Math.PI / 180)
    }

    function formatComposerRotationDegrees(value) {
        const degrees = radiansToDegrees(value)
        return Number.isInteger(Number(degrees.toFixed(1)))
            ? `${Math.round(degrees)}°`
            : `${degrees.toFixed(1)}°`
    }

    function setComposerRotationDegrees(degrees) {
        composerDraft.rotation_y = degreesToRadians(degrees)
    }

    function nudgeComposerRotationDegrees(delta) {
        setComposerRotationDegrees(radiansToDegrees(composerDraft.rotation_y) + delta)
    }

    function isComposerTransferCart(deviceId) {
        const device = composerPreviewDevices.value.find(item => item.id === deviceId)
        const config = parseInstanceConfig(device?.instance_config)
        return device?.model_type === 'transfer_cart' || config.role === 'transfer_cart'
    }

    function roundComposerNumber(value, digits = 3) {
        const next = Number(value)
        if (!Number.isFinite(next)) return 0
        return Number(next.toFixed(digits))
    }

    function normalizeComposerAngle(value) {
        const fullTurn = Math.PI * 2
        const angle = ((numberOrDefault(value, 0) % fullTurn) + fullTurn) % fullTurn
        return roundComposerNumber(angle > Math.PI ? angle - fullTurn : angle, 4)
    }

    async function flipSelectedComposerLine() {
        const lineDevices = selectedComposerDevices.value
        if (!lineDevices.length) return alert('当前产线没有设备可调转')
        const lineName = selectedComposerLine.value?.name || selectedComposerLineId.value
        if (!(await confirm(`确定调转 ${lineName} 的整体朝向吗？这会镜像位置、旋转设备并反转排序。修改进入编排草稿，点击顶部保存后生效。`))) return

        const xValues = lineDevices.map(device => numberOrDefault(device.pos_x, 0))
        const zValues = lineDevices.map(device => numberOrDefault(device.pos_z, 0))
        const spreadX = Math.max(...xValues) - Math.min(...xValues)
        const spreadZ = Math.max(...zValues) - Math.min(...zValues)
        const mirrorAxis = spreadX >= spreadZ ? 'pos_x' : 'pos_z'
        const mirrorCenter = mirrorAxis === 'pos_x'
            ? (Math.min(...xValues) + Math.max(...xValues)) / 2
            : (Math.min(...zValues) + Math.max(...zValues)) / 2
        const sortedDevices = sortByOrder(lineDevices)
        const sortOrders = sortedDevices
            .map(device => numberOrDefault(device.sort_order, 0))
            .sort((a, b) => a - b)

        if (activeTab.value === 'composer') {
            stageArrangementDevice()
            const patches = new Map(sortedDevices.map((device, index) => [device.id, {
                [mirrorAxis]: roundComposerNumber((mirrorCenter * 2) - numberOrDefault(device[mirrorAxis], 0)),
                rotation_y: normalizeComposerAngle(numberOrDefault(device.rotation_y, 0) + Math.PI),
                sort_order: sortOrders[sortOrders.length - 1 - index] ?? device.sort_order
            }]))
            devices.value = devices.value.map(d => patches.has(d.id) ? { ...d, ...patches.get(d.id) } : d)
            composerPreviewMode.value = 'line'; scheduleComposerPreview(0)
            return
        }
        composerBulkSaving.value = true
        try {
            const results = await Promise.all(sortedDevices.map((device, index) => {
                const nextDevice = normalizeDeviceConfig(device)
                nextDevice[mirrorAxis] = roundComposerNumber((mirrorCenter * 2) - numberOrDefault(nextDevice[mirrorAxis], 0))
                nextDevice.rotation_y = normalizeComposerAngle(numberOrDefault(nextDevice.rotation_y, 0) + Math.PI)
                nextDevice.sort_order = sortOrders[sortOrders.length - 1 - index] ?? nextDevice.sort_order
                return adminApi.updateDeviceTransform(nextDevice.id, nextDevice)
            }))
            const failed = results.find(result => result?.error || !result?.success)
            if (failed) {
                return alert(failed.error || '产线调转失败：后端没有返回成功状态', { title: '产线调转失败', type: 'danger' })
            }
            await loadDevices()
            composerPreviewMode.value = 'line'
            composerPreviewStatus.value = `${lineName} 已完成整体反向`
            await reloadSavedNativeScenePreview('composer')
            await alert(`${lineName} 已完成整体反向`, { title: '调转成功', type: 'success' })
        } finally {
            composerBulkSaving.value = false
        }
    }

    function resizeComposerPreview(delay = 0) {
        if (delay > 0) {
            setTimeout(() => resizeComposerPreview(), delay)
            return
        }
        nextTick(() => {
            getComposerRuntime()?.sceneManager?.onWindowResize?.()
        })
    }

    function resizeComposerPreviewAfterLayout() {
        resizeComposerPreview()
        resizeComposerPreview(160)
        resizeComposerPreview(320)
    }

    function toggleComposerPreviewWide() {
        isComposerPreviewWide.value = !isComposerPreviewWide.value
        resizeComposerPreviewAfterLayout()
        setTimeout(() => focusComposerPreview(), 180)
    }

    function controlComposerCamera(action) {
        getComposerRuntime()?.controlCamera(action)
        sendNativePreviewCameraAction(action)
    }

    function fitComposerPreview() {
        if (!getComposerRuntime()?.isRenderSurfaceHealthy?.()) {
            setComposerPreviewFailureCount(0)
            scheduleComposerPreview(0)
            return
        }
        resizeComposerPreviewAfterLayout()
        focusComposerPreview()
        sendNativePreviewCameraAction('fit')
    }

    function disconnectComposerResizeObserver() {
        if (!composerResizeObserver) return
        composerResizeObserver.disconnect()
        composerResizeObserver = null
    }

    function connectComposerResizeObserver(container) {
        disconnectComposerResizeObserver()
        if (!container || typeof ResizeObserver === 'undefined') return
        composerResizeObserver = new ResizeObserver(() => resizeComposerPreview())
        composerResizeObserver.observe(container)
    }

    function focusComposerPreview() {
        const composerRuntime = getComposerRuntime()
        if (!composerRuntime) return
        if (composerPreviewMode.value === 'factory') {
            composerRuntime.flyToFactory()
            return
        }
        if (composerPreviewMode.value === 'workshop') {
            const workshopIndex = getComposerWorkshopIndex(selectedComposerWorkshop.value?.id)
            if (workshopIndex >= 0) composerRuntime.flyToWorkshop(workshopIndex)
            return
        }
        if (composerPreviewMode.value === 'device' && selectedComposerDeviceId.value) {
            const model = composerRuntime.furnaces.get(selectedComposerDeviceId.value)
            if (model) {
                // Dashboard flyToDevice calls onDeviceSelect, hides peers and enables
                // X-ray. An editor focus must not trigger that navigation cycle.
                const index = getComposerLineIndex(selectedComposerLineId.value)
                if (index >= 0) composerRuntime.flyToLine(index)
                const manager = composerRuntime.sceneManager
                manager.stopCameraTransition(); model.updateWorldMatrix(true, true)
                const box = new THREE.Box3().setFromObject(model)
                if (box.isEmpty()) return
                const fit = fitCameraBox({ minX: box.min.x, maxX: box.max.x, minY: box.min.y, maxY: box.max.y, minZ: box.min.z, maxZ: box.max.z }, { fov: manager.camera.fov, aspect: manager.camera.aspect, direction: [.6,.55,1] })
                manager.camera.position.fromArray(fit.position); manager.controls.target.fromArray(fit.target); manager.controls.update()
            }
            return
        }
        const lineIndex = getComposerLineIndex(selectedComposerLineId.value)
        if (lineIndex >= 0) composerRuntime.flyToLine(lineIndex)
    }

    function updateComposerPreviewFromDraft() {
        if (activeTab.value !== 'composer') return
        const composerRuntime = getComposerRuntime()
        const updated = composerRuntime?.updateDeviceLayout?.(
            composerWorkshops.value,
            composerDraft.id,
            models.value || []
        )
        composerGroundWarning.value = composerRuntime?.groundRenderer?.warning || ''
        if (updated && composerRuntime?.isRenderSurfaceHealthy?.()) {
            getComposerTransform()?.sync()
            composerPreviewStatus.value = '预览已同步'
            return
        }
        scheduleComposerPreview()
    }

    function composerTransformContext() {
        const device = composerDraft.id ? { ...composerDraft } : null
        const line = device && lines.value.find(l => l.id === (device.line_id || parseInstanceConfig(device.instance_config).railLineId))
        const workshop = device && workshops.value.find(w => w.id === getDeviceWorkshopId(device))
        const binding = line && resolveDeviceLayoutTarget(device, line, { allowFallback: false })
        return { device, line, workshop, binding, model: models.value.find(m => m.id === device?.model_type),
            cart: binding?.type === 'rail', mode: composerTool.value, spatial: composerSpatial.value,
            units: line ? lineSceneUnitsPerMeter(getLineLayout(line)) : 1, step: composerSnap.value,
            active: activeTab.value === 'composer' && arrangementView.value === 'three',
            editable: canAdminPage('composer', 'edit') && !isArrangementBusy() }
    }

    function composerGestureSnapshot(device = composerDraft) {
        return { ...transformValues(device), ground: parseInstanceConfig(device.instance_config).ground ?? null }
    }

    function composerGesturePatch(device, value) {
        const { ground, ...transform } = value, config = { ...parseInstanceConfig(device.instance_config) }
        if (ground === null) delete config.ground; else config.ground = ground
        return { ...transform, instance_config: JSON.stringify(config) }
    }

    function beginComposerGesture(id) {
        if (composerDraft.id !== id || !composerTransformContext().editable) return
        composerGestureBefore = composerGestureSnapshot(); composerGesture.value = true
    }

    function applyComposerGesture(id, patch) {
        if (composerDraft.id !== id || !composerGestureBefore) return
        const movedHeight = Math.abs(composerDraft.pos_y - patch.pos_y) > 1e-9
        Object.assign(composerDraft, patch)
        if (movedHeight) ensureComposerDeviceGround()
        const before = composerGestureBefore
        composerPreviewStatus.value = composerTool.value === 'rotate' ? `正在转向 · ${composerRotationDegrees.value}`
            : `移动中 · 沿产线 ${((patch.pos_x - before.pos_x) / composerTransformContext().units).toFixed(2)} 米 · Esc 取消`
    }

    function endComposerGesture(id, cancelled = false) {
        const before = composerGestureBefore; composerGestureBefore = null; composerGesture.value = false
        if (!before || composerDraft.id !== id) return
        if (cancelled) Object.assign(composerDraft, composerGesturePatch(composerDraft, before))
        else composerHistory.push(id, before, composerGestureSnapshot())
        composerHistoryVersion.value++; composerPreviewStatus.value = cancelled ? '已取消本次拖动' : '已加入布局草稿，可撤销；保存布局后同步大屏'
    }

    function undoComposerGesture(redo = false) {
        if (isArrangementBusy() || composerGesture.value || !canAdminPage('composer', 'edit')) return
        const entry = composerHistory.take(redo, id => {
            const device = id === composerDraft.id ? composerDraft : devices.value.find(d => d.id === id)
            return device && composerGestureSnapshot(device)
        })
        if (entry) {
            if (entry.id === composerDraft.id) Object.assign(composerDraft, composerGesturePatch(composerDraft, entry.value))
            else { devices.value = devices.value.map(d => d.id === entry.id ? { ...d, ...composerGesturePatch(d, entry.value) } : d); nextTick(() => getComposerRuntime()?.updateDeviceLayout(composerWorkshops.value, entry.id, models.value)) }
            composerPreviewStatus.value = redo ? '已重做本次摆放' : '已撤销本次摆放'
        }
        composerHistoryVersion.value++
    }

    const composerCanUndo = computed(() => (composerHistoryVersion.value, composerHistory.undo.length > 0))
    const composerCanRedo = computed(() => (composerHistoryVersion.value, composerHistory.redo.length > 0))

    function turnComposerDevice(degrees) {
        if (!composerDraft.id || !composerTransformContext().editable) return
        beginComposerGesture(composerDraft.id); setComposerRotationDegrees(radiansToDegrees(composerDraft.rotation_y) + degrees); endComposerGesture(composerDraft.id)
    }

    function getWorkshopRailOptions(workshopId) {
        return sortByOrder(lines.value)
            .filter(line => line.workshop_id === workshopId)
            .flatMap(line => getLineLayout(line).rails.map(rail => ({
                ...rail,
                lineId: line.id,
                lineName: line.name,
                workshopId: line.workshop_id,
                worldZ: getLineBaseZ(line.id) + numberOrDefault(rail.offsetZ, 0)
            })))
    }

    const composerRailOptions = computed(() => {
        const workshopId = selectedComposerWorkshop.value?.id || getDeviceWorkshopId(composerDraft)
        return workshopId ? getWorkshopRailOptions(workshopId) : []
    })

    function updateComposerDraftInstanceConfig(patch) {
        const config = {
            ...getDeviceDefaultInstanceConfig(composerDraft),
            ...parseInstanceConfig(composerDraft.instance_config),
            ...patch
        }
        if (config.mirrorX === false) delete config.mirrorX
        composerDraft.instance_config = JSON.stringify(config, null, 2)
    }

    const composerDraftMirrorX = computed({
        get: () => !!parseInstanceConfig(composerDraft.instance_config).mirrorX,
        set: (value) => updateComposerDraftInstanceConfig({ mirrorX: !!value })
    })

    function toggleComposerMirrorX() {
        composerDraftMirrorX.value = !composerDraftMirrorX.value
    }

    function railOptionKey(rail) {
        return `${rail.lineId}::${rail.id}`
    }

    function findRailOptionByKey(key) {
        return composerRailOptions.value.find(rail => railOptionKey(rail) === key) || null
    }

    function applyRailBindingToComposerDraft(rail) {
        if (!rail) return
        const halfLength = numberOrDefault(rail.length, 60) / 2
        const nextX = Math.min(halfLength, Math.max(-halfLength, numberOrDefault(composerDraft.pos_x, 0)))
        composerDraft.pos_x = roundComposerNumber(nextX, 2)
        composerDraft.pos_z = roundComposerNumber(rail.worldZ, 2)
        composerDraft.line_id = rail.lineId
        updateComposerDraftInstanceConfig({
            role: 'transfer_cart',
            workshop_id: rail.workshopId,
            railLineId: rail.lineId,
            railId: rail.id,
            railName: rail.name
        })
    }

    const composerDraftRailKey = computed({
        get: () => {
            const config = parseInstanceConfig(composerDraft.instance_config)
            if (!config.railLineId || !config.railId) return ''
            return `${config.railLineId}::${config.railId}`
        },
        set: (value) => {
            const rail = findRailOptionByKey(value)
            if (rail) applyRailBindingToComposerDraft(rail)
        }
    })

    function findNearestComposerRail(position) {
        if (!composerRailOptions.value.length) return null
        const config = parseInstanceConfig(composerDraft.instance_config)
        const selectedRail = config.railLineId && config.railId
            ? findRailOptionByKey(`${config.railLineId}::${config.railId}`)
            : null
        if (selectedRail) return selectedRail
        const z = numberOrDefault(position?.z, numberOrDefault(composerDraft.pos_z, 0))
        return [...composerRailOptions.value].sort((a, b) => Math.abs(a.worldZ - z) - Math.abs(b.worldZ - z))[0] || null
    }

    function snapComposerTransferCartToRail(position = {}) {
        const config = parseInstanceConfig(composerDraft.instance_config)
        if (composerDraft.model_type !== 'transfer_cart' && config.role !== 'transfer_cart') return
        const rail = findNearestComposerRail(position)
        if (!rail) return
        const halfLength = numberOrDefault(rail.length, 60) / 2
        const x = numberOrDefault(position.x, numberOrDefault(composerDraft.pos_x, 0))
        composerDraft.pos_x = roundComposerNumber(Math.min(halfLength, Math.max(-halfLength, x)), 2)
        composerDraft.pos_y = roundComposerNumber(position.y ?? composerDraft.pos_y, 2)
        composerDraft.pos_z = roundComposerNumber(rail.worldZ, 2)
        if (composerDraft.line_id !== rail.lineId) composerDraft.line_id = rail.lineId
        updateComposerDraftInstanceConfig({
            role: 'transfer_cart',
            workshop_id: rail.workshopId,
            railLineId: rail.lineId,
            railId: rail.id,
            railName: rail.name
        })
    }

    return {
        getDeviceDefaultInstanceConfig,
        getDeviceWorkshopId,
        buildDevicePayloadForSave,
        normalizeDeviceConfig,
        selectedComposerLine,
        selectedComposerDevice,
        composerLayoutPanelStyle,
        composerPreviewDevices,
        selectedComposerWorkshop,
        selectedComposerDevices,
        selectedComposerAuxDevices,
        composerRotationDegrees,
        effectiveGroundWorkshopLayout,
        previewComposerGround,
        composerGroundSaved,
        confirmGroundLeave,
        composerDeviceElevation,
        composerDeviceGround,
        setComposerDeviceGround,
        fitComposerGround,
        ensureComposerDeviceGround,
        nudgeComposerHeight,
        composerWorkshops,
        getComposerLineIndex,
        getComposerWorkshopIndex,
        ensureComposerSelection,
        syncComposerDraftFromSelection,
        selectComposerDeviceFromPreview,
        clearComposerDeviceSelection,
        moveComposerLayoutPanel,
        finishComposerLayoutPanelDrag,
        startComposerLayoutPanelDrag,
        nudgeComposerDevice,
        radiansToDegrees,
        degreesToRadians,
        formatComposerRotationDegrees,
        setComposerRotationDegrees,
        nudgeComposerRotationDegrees,
        isComposerTransferCart,
        roundComposerNumber,
        normalizeComposerAngle,
        flipSelectedComposerLine,
        resizeComposerPreview,
        resizeComposerPreviewAfterLayout,
        toggleComposerPreviewWide,
        controlComposerCamera,
        fitComposerPreview,
        disconnectComposerResizeObserver,
        connectComposerResizeObserver,
        focusComposerPreview,
        updateComposerPreviewFromDraft,
        composerTransformContext,
        composerGestureSnapshot,
        composerGesturePatch,
        beginComposerGesture,
        applyComposerGesture,
        endComposerGesture,
        undoComposerGesture,
        composerCanUndo,
        composerCanRedo,
        turnComposerDevice,
        getWorkshopRailOptions,
        composerRailOptions,
        updateComposerDraftInstanceConfig,
        composerDraftMirrorX,
        toggleComposerMirrorX,
        railOptionKey,
        findRailOptionByKey,
        applyRailBindingToComposerDraft,
        composerDraftRailKey,
        findNearestComposerRail,
        snapComposerTransferCartToRail
    }
}
