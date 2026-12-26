import { ref, reactive, computed } from 'vue'
import {
    DEFAULT_DEVICE_LABEL_CONFIG,
    DEFAULT_DIAGNOSTIC_CONFIG,
    DEFAULT_LINE_OVERVIEW_CONFIG,
    buildDiagnosticGroups,
    normalizeDeviceLabelConfig
} from '../../../runtime/uiConfig.js'

export function usePlatformEditor({
    storedAdminUiState,
    adminApi,
    alert,
    confirm,
    snapshotJson,
    clampNumber
}) {
    const platform = ref({ scenes: [], widgets: [], activeScene: null, activeProject: null })
    const savedSceneSnapshot = ref('')
    const savedWidgetSnapshots = ref({})
    const selectedWidgetPreviewId = ref(storedAdminUiState.selectedWidgetPreviewId || '')
    const widgetPreviewHover = reactive({
        visible: false,
        id: '',
        x: 0,
        y: 0
    })
    const widgetTypeOptions = [
        { value: 'navigation', label: '导航' },
        { value: 'metrics', label: '指标' },
        { value: 'trend', label: '趋势' },
        { value: 'alarm_list', label: '报警列表' },
        { value: 'marquee', label: '跑马灯' },
        { value: 'text', label: '文本' },
        { value: 'device_label', label: '设备浮标配置' },
        { value: 'diagnostics', label: '诊断面板配置' },
        { value: 'line_overview_cards', label: '产线设备卡片配置' }
    ]
    const showCreateWidgetModal = ref(false)
    const newWidget = reactive({
        id: '',
        widget_type: 'text',
        title: '自定义文本',
        x: 8,
        y: 1,
        w: 6,
        h: 2,
        sort_order: 10,
        visible: true,
        configText: '{\n  "text": "现场提示 {value}",\n  "tone": "normal"\n}',
        bindingText: '{\n  "path": "metrics.current_output"\n}'
    })

    function openCreateWidgetModal() {
        newWidget.widget_type = 'text'
        newWidget.id = `widget_${Date.now().toString(36)}`
        newWidget.title = '自定义组件'
        newWidget.x = 8
        newWidget.y = 1
        newWidget.w = 6
        newWidget.h = 2
        newWidget.sort_order = (platform.value.widgets?.length || 0) + 1
        newWidget.visible = true
        applyNewWidgetDefaults()
        showCreateWidgetModal.value = true
    }

    async function handleCreateWidgetSubmit() {
        await createWidget()
        showCreateWidgetModal.value = false
    }

    function formatJsonForEditor(value) {
        return JSON.stringify(value || {}, null, 2)
    }

    function parseJsonText(value) {
        if (!value) return {}
        if (typeof value === 'object') return value
        return JSON.parse(value)
    }

    function safeParseJsonText(value, fallback = {}) {
        try {
            return parseJsonText(value || '{}')
        } catch (e) {
            return fallback
        }
    }

    function isEmptyJson(value) {
        try {
            const parsed = parseJsonText(value)
            return !parsed || (typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length === 0)
        } catch (e) {
            return false
        }
    }

    function getWidgetDefaultConfig(type) {
        const presets = {
            navigation: { mode: 'hierarchy' },
            metrics: {
                chart: 'oee',
                chartLabel: 'OEE',
                chartPath: 'metrics.overall_oee',
                items: [
                    { label: '今日产出', path: 'metrics.current_output' },
                    { label: '完成进度', path: 'metrics.progress_percent', unit: '%' },
                    { label: '能耗估算', path: 'metrics.energy_consumption' },
                    { label: '在线设备', path: 'metrics.online_devices', suffixPath: 'metrics.total_devices', separator: '/' }
                ]
            },
            trend: { seriesName: '平均温度', timeField: 'time', valueField: 'value', lineColor: '#f0b35a' },
            alarm_list: { limit: 5 },
            marquee: { speed: 30, limit: 20, eventWindowHours: 24 },
            text: { text: '现场提示 {value}', tone: 'normal' },
            device_label: DEFAULT_DEVICE_LABEL_CONFIG,
            diagnostics: DEFAULT_DIAGNOSTIC_CONFIG,
            line_overview_cards: DEFAULT_LINE_OVERVIEW_CONFIG
        }
        return presets[type] || {}
    }

    function getWidgetDefaultBinding(type) {
        const presets = {
            navigation: { source: 'workshops' },
            metrics: { source: 'metrics' },
            trend: { source: 'trendPoints' },
            alarm_list: { source: 'events' },
            marquee: { source: 'events' },
            text: { path: 'metrics.current_output' },
            device_label: {},
            diagnostics: {},
            line_overview_cards: {}
        }
        return presets[type] || {}
    }

    function normalizeWidgetEditor(widget) {
        const config = {
            ...getWidgetDefaultConfig(widget.widget_type),
            ...(parseJsonText(widget.config || {}) || {})
        }
        const binding = {
            ...getWidgetDefaultBinding(widget.widget_type),
            ...(isEmptyJson(widget.binding) ? {} : (parseJsonText(widget.binding || {}) || {}))
        }
        return {
            ...widget,
            visible: !!widget.visible,
            configText: formatJsonForEditor(config),
            bindingText: formatJsonForEditor(binding)
        }
    }

    const widgetPreviewMetrics = reactive({
        current_output: null, daily_target: null, overall_oee: null, energy_consumption: null,
        online_devices: 9,
        total_devices: 10,
        running_devices: 7,
        alarm_devices: 1
    })
    const widgetPreviewDeviceData = reactive({
        furnace_id: 'Furnace_01',
        name: '1# 多用炉',
        analog: {
            actual_temp: 836,
            setpoint_temp: 880,
            actual_carbon: 0.88,
            setpoint_carbon: 0.9
        },
        motors: {
            rear_fan: true,
            front_fan: true,
            rear_fan_speed: 960,
            front_fan_speed: 720,
            oil_stir_1: true,
            oil_stir_2: true,
            oil_stir_3: false,
            oil_stir_4: true,
            oil_stir_1_speed: 520,
            oil_stir_2_speed: 536,
            oil_stir_3_speed: 0,
            oil_stir_4_speed: 580
        },
        doors: {
            front_door_open: true,
            middle_door_open: false
        },
        status: {
            running: true,
            alarm: false
        },
        gas: {
            valve_1_on: true,
            valve_1_flow: 12.5,
            valve_2_on: false,
            valve_2_flow: 0,
            valve_3_on: true,
            valve_3_flow: 8.2
        },
        quality: {
            analog: { actual_temp: 'good', setpoint_temp: 'good', actual_carbon: 'good', setpoint_carbon: 'good' },
            motors: { rear_fan: 'good', front_fan: 'good' },
            doors: { front_door_open: 'good', middle_door_open: 'good' },
            status: { running: 'good', alarm: 'good' }
        }
    })
    const widgetPreviewEvents = ref([
        { id: 'preview_alarm_1', time: '09:42:18', title: '2# 多用炉前门未到位', level: 'warning' },
        { id: 'preview_alarm_2', time: '09:38:06', title: '油槽搅拌转速偏低', level: 'critical' },
        { id: 'preview_alarm_3', time: '09:30:11', title: '后室温度进入保温段', level: 'info' }
    ])
    const widgetPreviewTrendPoints = ref([
        { time: '09:00', value: 760 },
        { time: '09:05', value: 782 },
        { time: '09:10', value: 801 },
        { time: '09:15', value: 816 },
        { time: '09:20', value: 806 },
        { time: '09:25', value: 823 }
    ])
    const previewableWidgetTypes = new Set(['metrics', 'trend', 'alarm_list', 'marquee', 'text'])
    const standalonePreviewWidgetTypes = new Set(['diagnostics', 'device_label', 'line_overview_cards'])
    const widgetTypeLabelMap = computed(() => Object.fromEntries(widgetTypeOptions.map(item => [item.value, item.label])))
    const widgetPreviewGrid = computed(() => ({
        columns: Number(platform.value.activeScene?.layout?.grid?.columns || 24),
        rows: Number(platform.value.activeScene?.layout?.grid?.rows || 12)
    }))
    const livePreviewWidgets = computed(() => {
        const widgets = Array.isArray(platform.value.widgets) ? platform.value.widgets : []
        return widgets
            .map(widget => ({
                ...widget,
                visible: widget.visible !== 0 && widget.visible !== false,
                config: {
                    ...getWidgetDefaultConfig(widget.widget_type),
                    ...safeParseJsonText(widget.configText, {})
                },
                binding: {
                    ...getWidgetDefaultBinding(widget.widget_type),
                    ...safeParseJsonText(widget.bindingText, {})
                }
            }))
            .sort((a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0))
    })
    const dashboardPreviewWidgets = computed(() => livePreviewWidgets.value.filter(widget => !standalonePreviewWidgetTypes.has(widget.widget_type)))
    const hoveredPreviewWidget = computed(() => livePreviewWidgets.value.find(widget => widget.id === widgetPreviewHover.id) || null)
    const widgetPreviewPopoverStyle = computed(() => ({
        left: `${widgetPreviewHover.x}px`,
        top: `${widgetPreviewHover.y}px`
    }))
    const widgetPreviewDiagnosticGroups = computed(() => {
        const config = hoveredPreviewWidget.value?.widget_type === 'diagnostics'
            ? hoveredPreviewWidget.value.config
            : DEFAULT_DIAGNOSTIC_CONFIG
        return buildDiagnosticGroups(widgetPreviewDeviceData, config).slice(0, 4)
    })

    function getAdminWidgetGridStyle(widget) {
        const columns = widgetPreviewGrid.value.columns || 24
        const rows = widgetPreviewGrid.value.rows || 12
        const x = Number.isFinite(Number(widget.x)) ? Number(widget.x) : 0
        const y = Number.isFinite(Number(widget.y)) ? Number(widget.y) : 0
        const w = Number.isFinite(Number(widget.w)) ? Number(widget.w) : 4
        const h = Number.isFinite(Number(widget.h)) ? Number(widget.h) : 2
        return {
            left: `${Math.max(0, Math.min(columns, x)) / columns * 100}%`,
            top: `${Math.max(0, Math.min(rows, y)) / rows * 100}%`,
            width: `${Math.max(1, Math.min(columns, w)) / columns * 100}%`,
            height: `${Math.max(1, Math.min(rows, h)) / rows * 100}%`
        }
    }

    function selectWidgetPreview(widget) {
        selectedWidgetPreviewId.value = widget?.id || ''
    }

    function moveWidgetPreviewPopover(event) {
        if (shouldSuppressWidgetPreview(event)) {
            hideWidgetPreview()
            return
        }
        const width = 560
        const height = 420
        const margin = 16
        const viewportWidth = window.innerWidth || 1280
        const viewportHeight = window.innerHeight || 720
        const nextX = event.clientX + 18 + width > viewportWidth
            ? event.clientX - width - 18
            : event.clientX + 18
        let nextY = event.clientY - height - 18
        if (nextY < margin) nextY = margin
        if (nextY + height > viewportHeight - margin) nextY = viewportHeight - height - margin
        widgetPreviewHover.x = Math.max(margin, nextX)
        widgetPreviewHover.y = Math.max(margin, nextY)
    }

    function showWidgetPreview(widget, event) {
        if (shouldSuppressWidgetPreview(event)) {
            hideWidgetPreview()
            return
        }
        widgetPreviewHover.visible = true
        widgetPreviewHover.id = widget?.id || ''
        moveWidgetPreviewPopover(event)
    }

    function hideWidgetPreview() {
        widgetPreviewHover.visible = false
        widgetPreviewHover.id = ''
    }

    function shouldSuppressWidgetPreview(event) {
        return !!event?.target?.closest?.('.widget-action-cell')
    }

    function isDashboardGridPreview(widget) {
        return !!widget && !standalonePreviewWidgetTypes.has(widget.widget_type)
    }

    function getWidgetFocusCanvasStyle(widget) {
        const columns = widgetPreviewGrid.value.columns || 24
        const rows = widgetPreviewGrid.value.rows || 12
        const x = Number.isFinite(Number(widget?.x)) ? Number(widget.x) : 0
        const y = Number.isFinite(Number(widget?.y)) ? Number(widget.y) : 0
        const w = Math.max(1, Number.isFinite(Number(widget?.w)) ? Number(widget.w) : 4)
        const h = Math.max(1, Number.isFinite(Number(widget?.h)) ? Number(widget.h) : 2)
        const centerX = clampNumber((x + w / 2) / columns, 0, 1)
        const centerY = clampNumber((y + h / 2) / rows, 0, 1)
        const scale = clampNumber(Math.min((columns * 0.58) / w, (rows * 0.58) / h), 1.1, 2.2)
        const translateX = 50 - centerX * 100 * scale
        const translateY = 50 - centerY * 100 * scale
        return {
            transform: `translate(${translateX}%, ${translateY}%) scale(${scale})`
        }
    }

    function getWidgetPreviewModeLabel(widget) {
        if (!widget) return ''
        if (widget.widget_type === 'diagnostics') return '设备详情态：点击设备后出现'
        if (widget.widget_type === 'device_label') return '3D 设备浮标态'
        if (widget.widget_type === 'line_overview_cards') return '产线视角态'
        return '大屏总览网格态'
    }

    function formatPreviewTemplate(template, data = {}) {
        return String(template || '').replace(/\{(\w+)\}/g, (_, key) => data[key] ?? '')
    }

    function getDeviceLabelPreviewConfig(widget) {
        return normalizeDeviceLabelConfig(widget?.config || DEFAULT_DEVICE_LABEL_CONFIG)
    }

    function getDeviceLabelPreviewTitle(widget) {
        const config = getDeviceLabelPreviewConfig(widget)
        if (config.showTitle === false) return ''
        return formatPreviewTemplate(config.titleTemplate || '{name}', { name: '1# 多用炉', id: 'Furnace_01' }) || '1# 多用炉'
    }

    function getDeviceLabelPreviewStyle(widget) {
        const style = getDeviceLabelPreviewConfig(widget).style || {}
        return {
            minWidth: style.minWidth,
            padding: style.padding,
            fontSize: style.fontSize,
            background: style.background,
            borderColor: style.borderColor,
            '--device-label-title-color': style.titleColor,
            '--device-label-text-color': style.textColor,
            '--device-label-value-color': style.valueColor
        }
    }

    function getWidgetPlacementText(widget) {
        if (!widget) return ''
        return `位置 ${widget.x ?? 0},${widget.y ?? 0} / 尺寸 ${widget.w ?? 1}x${widget.h ?? 1}`
    }

    function getWidgetPreviewDescription(widget) {
        if (!widget) return '未选择组件'
        if (previewableWidgetTypes.has(widget.widget_type)) return '该组件会显示在大屏总览网格中'
        if (widget.widget_type === 'navigation') return '导航组件在大屏左侧显示层级结构'
        if (widget.widget_type === 'device_label') return '设备浮标配置影响 3D 模型上方铭牌，不属于面板网格'
        if (widget.widget_type === 'diagnostics') return '诊断面板在点击设备后出现，不属于总览画面'
        if (widget.widget_type === 'line_overview_cards') return '产线设备卡片在产线视角出现，不属于工厂总览面板'
        return '当前组件暂无专用预览'
    }

    function applyWidgetDefaults(widget) {
        widget.configText = formatJsonForEditor(getWidgetDefaultConfig(widget.widget_type))
        widget.bindingText = formatJsonForEditor(getWidgetDefaultBinding(widget.widget_type))
    }

    function applyNewWidgetDefaults() {
        newWidget.configText = formatJsonForEditor(getWidgetDefaultConfig(newWidget.widget_type))
        newWidget.bindingText = formatJsonForEditor(getWidgetDefaultBinding(newWidget.widget_type))
    }

    async function loadPlatform() {
        const data = await adminApi.getPlatform()
        if (!data || data.error) throw new Error(data?.error || '场景配置读取失败')
        platform.value = {
            ...data,
            widgets: (data.widgets || []).map(normalizeWidgetEditor)
        }
        savedSceneSnapshot.value = platform.value.activeScene ? snapshotJson(platform.value.activeScene) : ''
        savedWidgetSnapshots.value = Object.fromEntries(platform.value.widgets.map(widget => [widget.id, snapshotJson(widget)]))
        if (!selectedWidgetPreviewId.value || !platform.value.widgets.some(widget => widget.id === selectedWidgetPreviewId.value)) {
            selectedWidgetPreviewId.value = platform.value.widgets[0]?.id || ''
        }
    }

    async function saveActiveScene() {
        const scene = platform.value.activeScene
        if (!scene) return
        if (!scene.camera || typeof scene.camera !== 'object') scene.camera = {}
        if (!scene.theme || typeof scene.theme !== 'object') scene.theme = {}
        const result = await adminApi.updateScene(scene.id, {
            name: scene.name,
            scene_type: scene.scene_type,
            layout: scene.layout,
            camera: scene.camera,
            theme: scene.theme,
            sort_order: scene.sort_order
        })
        if (result?.error) return alert(result.error, { title: '场景保存失败', type: 'danger' })
        if (!result?.success) return alert('场景保存失败：后端没有返回成功状态', { title: '场景保存失败', type: 'danger' })
        await alert('场景名称已保存', { title: '保存成功', type: 'success' })
        await loadPlatform()
    }

    async function saveWidget(widget) {
        if (!widget) return alert('没有选中可保存的组件', { title: '保存组件失败', type: 'danger' })
        let parsedConfig = {}
        let parsedBinding = {}
        try {
            parsedConfig = parseJsonText(widget.configText || '{}')
            parsedBinding = parseJsonText(widget.bindingText || '{}')
        } catch (e) {
            return alert('组件配置或绑定 JSON 格式不正确')
        }
        const result = await adminApi.updateWidget(widget.id, {
            widget_type: widget.widget_type,
            title: widget.title,
            config: parsedConfig,
            binding: parsedBinding,
            x: widget.x,
            y: widget.y,
            w: widget.w,
            h: widget.h,
            sort_order: widget.sort_order,
            visible: !!widget.visible
        })
        if (result?.error) return alert(result.error)
        if (!result?.success) return alert('组件保存失败，请检查后端服务状态')
        alert('组件布局已保存')
        await loadPlatform()
    }

    async function createWidget() {
        if (!platform.value.activeScene) return alert('当前没有可用场景')
        if (!newWidget.id || !newWidget.widget_type) return alert('请填写组件 ID 和类型')
        let parsedConfig = {}
        let parsedBinding = {}
        try {
            parsedConfig = parseJsonText(newWidget.configText || '{}')
            parsedBinding = parseJsonText(newWidget.bindingText || '{}')
        } catch (e) {
            return alert('组件配置或绑定 JSON 格式不正确')
        }
        const result = await adminApi.createWidget({
            id: newWidget.id,
            scene_id: platform.value.activeScene.id,
            widget_type: newWidget.widget_type,
            title: newWidget.title,
            config: parsedConfig,
            binding: parsedBinding,
            x: newWidget.x,
            y: newWidget.y,
            w: newWidget.w,
            h: newWidget.h,
            sort_order: newWidget.sort_order,
            visible: !!newWidget.visible
        })
        if (result?.error) return alert(result.error, { title: '新增组件失败', type: 'danger' })
        if (!result?.success) return alert('新增组件失败：后端没有返回成功状态', { title: '新增组件失败', type: 'danger' })
        newWidget.id = `widget_text_${Date.now()}`
        await loadPlatform()
        await alert('组件已新增', { title: '新增成功', type: 'success' })
    }

    async function deleteWidget(id) {
        if (!(await confirm(`确定删除组件 ${id}？`))) return
        const result = await adminApi.deleteWidget(id)
        if (result?.error) return alert(result.error, { title: '删除组件失败', type: 'danger' })
        if (!result?.success) return alert('删除组件失败：后端没有返回成功状态', { title: '删除组件失败', type: 'danger' })
        await loadPlatform()
        await alert(`组件「${id}」已删除`, { title: '删除成功', type: 'success' })
    }

    return {
        platform,
        savedSceneSnapshot,
        savedWidgetSnapshots,
        selectedWidgetPreviewId,
        widgetPreviewHover,
        widgetTypeOptions,
        showCreateWidgetModal,
        newWidget,
        openCreateWidgetModal,
        handleCreateWidgetSubmit,
        formatJsonForEditor,
        parseJsonText,
        safeParseJsonText,
        isEmptyJson,
        getWidgetDefaultConfig,
        getWidgetDefaultBinding,
        normalizeWidgetEditor,
        widgetPreviewMetrics,
        widgetPreviewDeviceData,
        widgetPreviewEvents,
        widgetPreviewTrendPoints,
        previewableWidgetTypes,
        standalonePreviewWidgetTypes,
        widgetTypeLabelMap,
        widgetPreviewGrid,
        livePreviewWidgets,
        dashboardPreviewWidgets,
        hoveredPreviewWidget,
        widgetPreviewPopoverStyle,
        widgetPreviewDiagnosticGroups,
        getAdminWidgetGridStyle,
        selectWidgetPreview,
        moveWidgetPreviewPopover,
        showWidgetPreview,
        hideWidgetPreview,
        shouldSuppressWidgetPreview,
        isDashboardGridPreview,
        getWidgetFocusCanvasStyle,
        getWidgetPreviewModeLabel,
        formatPreviewTemplate,
        getDeviceLabelPreviewConfig,
        getDeviceLabelPreviewTitle,
        getDeviceLabelPreviewStyle,
        getWidgetPlacementText,
        getWidgetPreviewDescription,
        applyWidgetDefaults,
        applyNewWidgetDefaults,
        loadPlatform,
        saveActiveScene,
        saveWidget,
        createWidget,
        deleteWidget
    }
}
