import { ref, nextTick } from 'vue'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { disposeSceneObject } from '../../../runtime/sceneResources.js'
import { createRenderLoop } from '../../../runtime/renderLoop.js'
import { inspectionCameraPose } from '../../../runtime/InspectionPreview.js'
import { createShortModelId } from '../utils/modelIds.js'
import {
    normalizePreviewAxis,
    previewMaterialEntries,
    restorePreviewMaterials,
    highlightPreviewMaterials,
    restorePreviewHighlight,
    updateModelPreviewBinding
} from '../utils/modelPreviewEffects.js'

export function useModelLibrary({
    models,
    activeTab,
    modelLibraryStep,
    selectedPreviewModelId,
    selectedModelFile,
    modelPreviewStatus,
    modelPreviewError,
    modelUploading,
    modelNameSaving,
    isModelPreviewActive,
    modelImportForm,
    modelPreviewNodes,
    modelPartBindings,
    savedModelEditorSnapshot,
    modelInspection,
    modelInspectionDirty,
    selectedModelNodePath,
    selectedModelBindingIndex,
    previewModelBindingIndex,
    canPreviewDoorEndpoints,
    motionBindingPage,
    motionBindingPageSize,
    motionBindingSearch,
    motionInlineProcess,
    canPreviewCleanerProcesses,
    cleanerProcessActions,
    cadPreviewActions,
    modelBindingSaving,
    modelBindingStatus,
    modelBindingForm,
    modelPlacementDraft,
    modelPlacementSaving,
    modelFileInputRef,
    modelPlacementMenuRef,
    activePreviewModel,
    modelAssetLocked,
    modelLevelLabels,
    modelFullscreen,
    adminApi,
    canAdminPage,
    alert,
    confirm,
    snapshotJson,
    manualDisassemblyPage,
    createDefaultModelMetadata,
    defaultModelMetadataText,
    parseModelMetadata,
    normalizeModelInspection,
    loadModelInspectionState,
    resolveModelBindingTarget,
    isEnvironmentModel,
    modelLibraryStepRequiresModel,
    formatModelBindingPartName,
    getModelBindingPreviewLabel,
    loadModels,
    renderSelectedModelPreview,
    previewExistingModel,
    getPreviewRuntime,
    setPreviewRuntime,
    setPreviewSource,
    getPreviewModel,
    setPreviewModel,
    getSelectedModelObjectUrl,
    setSelectedModelObjectUrl,
    getPreviewNodeMap,
    setPreviewNodeMap,
    getPreviewRootObject,
    setPreviewRootObject,
    getPreviewAnimationState,
    setPreviewAnimationState,
    getPreviewSource
}) {
    let modelPreviewSelectionBox = null
    let modelPreviewHighlightState = null
    const modelPlacementFeedback = ref('')

    function disposeModelPreview(options = {}) {
        setPreviewSource(null)
        modelFullscreen.exit()
        clearModelPreviewAnimation()
        restorePreviewHighlight(modelPreviewHighlightState)
        const modelPreviewRuntime = getPreviewRuntime()
        if (modelPreviewRuntime) {
            modelPreviewRuntime.probe.abort()
            modelPreviewRuntime.loop.dispose()
            modelPreviewRuntime.resizeObserver?.disconnect?.()
            modelPreviewRuntime.controls?.dispose?.()
            disposeSceneObject(modelPreviewRuntime.scene)
            modelPreviewRuntime.renderer?.dispose?.()
            modelPreviewRuntime.renderer?.forceContextLoss?.()
            const canvas = modelPreviewRuntime.renderer?.domElement
            if (canvas?.parentNode) canvas.parentNode.removeChild(canvas)
            setPreviewRuntime(null)
        }
        isModelPreviewActive.value = false
        modelPreviewNodes.value = []
        const selectedModelObjectUrl = getSelectedModelObjectUrl()
        if (options.revokeObjectUrl && selectedModelObjectUrl) {
            URL.revokeObjectURL(selectedModelObjectUrl)
            setSelectedModelObjectUrl('')
        }
        setPreviewNodeMap(new Map())
        modelPreviewSelectionBox = null
        modelPreviewHighlightState = null
        setPreviewRootObject(null)
        previewModelBindingIndex.value = -1
    }

    function fitPreviewCamera(camera, controls, object, box) {
        if (box.isEmpty()) {
            camera.position.set(4, 3, 6)
            controls.target.set(0, 0, 0)
            controls.update()
            return
        }

        const center = box.getCenter(new THREE.Vector3())
        const size = box.getSize(new THREE.Vector3())
        const maxDim = Math.max(size.x, size.y, size.z, 1)
        if (activeTab.value === 'model-animations') {
            object.updateMatrixWorld(true)
            const localBounds = box.clone().applyMatrix4(object.matrixWorld.clone().invert())
            const cameraConfig = parseModelMetadata(activePreviewModel.value).inspection?.solid?.camera || { distance_scale: 1.02 }
            const pose = inspectionCameraPose(camera, localBounds, cameraConfig, object.matrixWorld)
            camera.near = Math.max(0.001, maxDim / 1000)
            camera.far = Math.max(1000, maxDim * 100)
            camera.position.copy(pose.position)
            controls.target.copy(pose.target)
            camera.lookAt(pose.target)
            camera.updateProjectionMatrix()
            controls.update()
            return
        }
        const distance = maxDim * 1.75
        camera.near = Math.max(0.01, maxDim / 100)
        camera.far = Math.max(1000, maxDim * 20)
        camera.position.set(center.x + distance * 0.72, center.y + distance * 0.58, center.z + distance)
        camera.lookAt(center)
        camera.updateProjectionMatrix()
        controls.target.copy(center)
        controls.update()
    }

    function clearModelPreviewSelectionBox() {
        const modelPreviewRuntime = getPreviewRuntime()
        if (!modelPreviewSelectionBox || !modelPreviewRuntime?.scene) return
        modelPreviewRuntime.scene.remove(modelPreviewSelectionBox)
        modelPreviewSelectionBox.geometry?.dispose?.()
        modelPreviewSelectionBox.material?.dispose?.()
        modelPreviewSelectionBox = null
    }

    function updateModelInspectionDraft(value) {
        for (const key of Object.keys(modelInspection)) if (!(key in value)) delete modelInspection[key]
        Object.assign(modelInspection, value)
    }

    function clearModelPreviewAnimation() {
        const modelPreviewAnimationState = getPreviewAnimationState()
        if (!modelPreviewAnimationState) return
        for (const { target, basePosition, baseRotation, baseVisible, materials } of modelPreviewAnimationState.entries) {
            if (target) {
                target.position.copy(basePosition)
                target.rotation.copy(baseRotation)
                target.visible = baseVisible
            }
            restorePreviewMaterials(materials)
        }
        setPreviewAnimationState(null)
    }

    function startModelPreviewAnimation(binding, target) {
        clearModelPreviewAnimation()
        if (!binding || !target) return
        // Door mechanisms share one PLC signal. Preview their individual bindings
        // together, just as the native runtime does, instead of moving only a plate.
        const linked = binding.source_group === 'doors' && ['translate', 'rotate_angle'].includes(binding.action)
            ? modelPartBindings.value.filter(item => item.source_group === binding.source_group && item.source_key === binding.source_key
                && ['translate', 'rotate_angle'].includes(item.action)) : []
        const entries = (linked.length ? linked : [binding]).map(item => {
            const node = item === binding ? target : resolveModelBindingTarget(item)
            if (!node) return null
            return { binding: normalizeModelBinding(item), target: node, axis: normalizePreviewAxis(item.axis),
                basePosition: node.position.clone(), baseRotation: node.rotation.clone(), baseVisible: node.visible,
                materials: previewMaterialEntries(node), elapsed: 0 }
        }).filter(Boolean)
        setPreviewAnimationState({ entries, endpoint: null })
    }

    function updateModelPreviewAnimation(delta) {
        const modelPreviewAnimationState = getPreviewAnimationState()
        if (!modelPreviewAnimationState) return
        for (const state of modelPreviewAnimationState.entries) updateModelPreviewBinding(state, delta, modelPreviewAnimationState.endpoint)
        modelPreviewSelectionBox?.update()
    }

    function previewDoorEndpoint(open) {
        if (!canPreviewDoorEndpoints.value) return
        previewModelBinding(previewModelBindingIndex.value)
        const modelPreviewAnimationState = getPreviewAnimationState()
        if (!modelPreviewAnimationState) return
        modelPreviewAnimationState.endpoint = open ? 1 : 0
        updateModelPreviewAnimation(0)
        const target = resolveModelBindingTarget(modelPartBindings.value[previewModelBindingIndex.value])
        if (target) focusPreviewCameraOnNode(target)
        modelBindingStatus.value = open ? '开门到位：门板让开炉门口，联动机构同步就位' : '关门到位：门板覆盖炉门口，联动机构同步就位'
    }

    function focusPreviewCameraOnNode(target) {
        const modelPreviewRuntime = getPreviewRuntime()
        if (!target || !modelPreviewRuntime?.camera || !modelPreviewRuntime?.controls) return
        const targetBox = new THREE.Box3().setFromObject(target)
        if (targetBox.isEmpty()) return

        const modelPreviewRootObject = getPreviewRootObject()
        const rootBox = modelPreviewRootObject ? new THREE.Box3().setFromObject(modelPreviewRootObject) : targetBox
        const targetCenter = targetBox.getCenter(new THREE.Vector3())
        const targetSize = targetBox.getSize(new THREE.Vector3())
        const rootSize = rootBox.getSize(new THREE.Vector3())
        const targetDim = Math.max(targetSize.x, targetSize.y, targetSize.z, 0.08)
        const rootDim = Math.max(rootSize.x, rootSize.y, rootSize.z, targetDim)
        const distance = Math.max(targetDim * 4.2, rootDim * 0.18)

        const camera = modelPreviewRuntime.camera
        const controls = modelPreviewRuntime.controls
        const currentDirection = camera.position.clone().sub(controls.target)
        if (currentDirection.lengthSq() < 0.001) currentDirection.set(0.8, 0.55, 1)
        currentDirection.normalize()
        camera.near = Math.max(0.01, targetDim / 100)
        camera.far = Math.max(1000, rootDim * 20)
        camera.position.copy(targetCenter).add(currentDirection.multiplyScalar(distance))
        camera.lookAt(targetCenter)
        camera.updateProjectionMatrix()
        controls.target.copy(targetCenter)
        controls.update()
    }

    function findPreviewNodePathByTarget(target) {
        for (const [path, object] of getPreviewNodeMap().entries()) {
            if (object === target) return path
        }
        return ''
    }

    function highlightPreviewTarget(target, path = findPreviewNodePathByTarget(target)) {
        selectedModelNodePath.value = path
        clearModelPreviewAnimation()
        clearModelPreviewSelectionBox()
        restorePreviewHighlight(modelPreviewHighlightState)
        modelPreviewHighlightState = null
        const modelPreviewRuntime = getPreviewRuntime()
        if (!target || !modelPreviewRuntime?.scene) return
        if (modelPreviewRuntime.controls) modelPreviewRuntime.controls.autoRotate = false
        modelPreviewHighlightState = highlightPreviewMaterials(getPreviewRootObject(), target)
        modelPreviewSelectionBox = new THREE.BoxHelper(target, 0xffb000)
        modelPreviewSelectionBox.name = 'model_preview_selected_part'
        modelPreviewRuntime.scene.add(modelPreviewSelectionBox)
        focusPreviewCameraOnNode(target)
    }

    function createModelPreviewRuntime(container) {
        const rect = container.getBoundingClientRect()
        const width = Math.max(1, Math.round(rect.width || 420))
        const height = Math.max(1, Math.round(rect.height || 320))
        const scene = new THREE.Scene()
        scene.background = new THREE.Color(0xf3f4f5)

        const camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 2000)
        camera.position.set(4, 3, 6)

        const renderer = new THREE.WebGLRenderer({
            antialias: true,
            powerPreference: 'high-performance'
        })
        renderer.setSize(width, height)
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25))
        renderer.outputColorSpace = THREE.SRGBColorSpace
        renderer.domElement.className = 'model-preview-canvas'
        container.appendChild(renderer.domElement)

        const controls = new OrbitControls(camera, renderer.domElement)
        controls.enableDamping = true
        controls.dampingFactor = 0.08
        controls.autoRotate = activeTab.value !== 'model-animations'
        controls.autoRotateSpeed = 0.7

        scene.add(new THREE.HemisphereLight(0xffffff, 0x7d8582, 1.45))
        const keyLight = new THREE.DirectionalLight(0xffffff, 2.1)
        keyLight.position.set(6, 9, 7)
        scene.add(keyLight)
        const fillLight = new THREE.DirectionalLight(0xfff0d6, 0.75)
        fillLight.position.set(-7, 4, -5)
        scene.add(fillLight)

        const grid = new THREE.GridHelper(10, 10, 0xb6bec1, 0xd5dadc)
        grid.position.y = -0.01
        scene.add(grid)

        const runtime = {
            scene,
            camera,
            renderer,
            controls,
            probe: new AbortController(),
            resizeObserver: null,
            lastFrameTime: performance.now()
        }
        runtime.loop = createRenderLoop(() => {
            const now = performance.now()
            const delta = Math.min((now - runtime.lastFrameTime) / 1000, 0.1)
            runtime.lastFrameTime = now
            updateModelPreviewAnimation(delta)
            controls.update()
            renderer.render(scene, camera)
        })

        if (typeof ResizeObserver !== 'undefined') {
            runtime.resizeObserver = new ResizeObserver(() => {
                if (getPreviewRuntime() !== runtime) return
                const nextRect = container.getBoundingClientRect()
                const nextWidth = Math.max(1, Math.round(nextRect.width || width))
                const nextHeight = Math.max(1, Math.round(nextRect.height || height))
                camera.aspect = nextWidth / nextHeight
                camera.updateProjectionMatrix()
                renderer.setSize(nextWidth, nextHeight)
            })
            runtime.resizeObserver.observe(container)
        }

        return runtime
    }

    function buildModelPreviewError(error, source, diagnostic = null) {
        const reason = String(diagnostic?.reason || error?.message || error || '未知模型加载错误')
            .replace(/^Error:\s*/i, '')
        return {
            model: diagnostic?.modelName || source?.label || '未命名模型',
            modelId: diagnostic?.modelId || '',
            reason,
            url: diagnostic?.url || source?.url || ''
        }
    }

    async function probeModelPreviewResource(url, signal) {
        if (!/^https?:\/\//i.test(String(url || ''))) return
        try {
            const response = await fetch(url, { method: 'HEAD', cache: 'no-store', signal })
            if (response.status === 405) return
            if (!response.ok) {
                throw new Error(`模型资源请求失败：HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`)
            }
        } catch (error) {
            if (String(error?.message || '').startsWith('模型资源请求失败')) throw error
            throw new Error(`模型资源无法访问：${error?.message || error}`)
        }
    }

    function normalizeModelBinding(binding = {}) {
        return {
            id: binding.id || `binding_${Date.now()}_${Math.random().toString(16).slice(2)}`,
            name: binding.name || '',
            node_path: binding.node_path || '',
            node_name: binding.node_name || '',
            source_group: binding.source_group || binding.category || 'analog',
            source_key: binding.source_key || binding.value_role || binding.key || '',
            action: binding.action || 'rotate_speed',
            axis: binding.axis || 'y',
            input_min: Number(binding.input_min ?? 0),
            input_max: Number(binding.input_max ?? 100),
            output_min: Number(binding.output_min ?? 0),
            output_max: Number(binding.output_max ?? 90),
            speed_factor: Number(binding.speed_factor ?? 0.10472),
            transition_duration: Math.max(0, Math.min(60, Number(binding.transition_duration ?? 0) || 0)),
            on_color: binding.on_color || '#00ff88',
            off_color: binding.off_color || '#666666',
            invert: !!binding.invert
        }
    }

    function getModelBindingSignature(binding = {}) {
        const normalized = normalizeModelBinding(binding)
        const nodeIdentity = String(normalized.node_path || normalized.node_name || '').trim()
        const sourceIdentity = `${normalized.source_group}.${normalized.source_key}`.trim()
        if (!nodeIdentity || !normalized.source_key) return ''
        return [
            nodeIdentity,
            sourceIdentity,
            normalized.action,
            normalized.axis
        ].join('|').toLowerCase()
    }

    function dedupeModelBindings(bindings = []) {
        const result = []
        const indexBySignature = new Map()
        bindings.map(normalizeModelBinding).forEach((binding) => {
            const signature = getModelBindingSignature(binding)
            if (!signature) {
                result.push(binding)
                return
            }
            if (indexBySignature.has(signature)) {
                result[indexBySignature.get(signature)] = binding
                return
            }
            indexBySignature.set(signature, result.length)
            result.push(binding)
        })
        return result
    }

    function upsertModelBinding(binding, editingIndex = -1) {
        const signature = getModelBindingSignature(binding)
        let duplicateCount = 0
        const nextBindings = modelPartBindings.value
            .map(normalizeModelBinding)
            .filter((item, index) => {
                if (index === editingIndex) return false
                if (signature && getModelBindingSignature(item) === signature) {
                    duplicateCount += 1
                    return false
                }
                return true
            })
        nextBindings.push(binding)
        modelPartBindings.value = dedupeModelBindings(nextBindings)
        return duplicateCount
    }

    function resetModelBindingForm() {
        Object.assign(modelBindingForm, normalizeModelBinding({
            id: '',
            name: '',
            node_path: selectedModelNodePath.value || '',
            source_group: 'analog',
            source_key: '',
            action: 'rotate_speed',
            transition_duration: 1.5,
            axis: 'y'
        }))
        selectedModelBindingIndex.value = -1
    }

    function loadModelBindingState(model) {
        motionBindingSearch.value = ''
        motionBindingPage.value = 1
        loadModelInspectionState(model)
        const metadata = parseModelMetadata(model)
        const rawBindings = Array.isArray(metadata.partBindings)
            ? metadata.partBindings.map(normalizeModelBinding)
            : []
        modelPartBindings.value = dedupeModelBindings(rawBindings)
        selectedModelNodePath.value = ''
        modelBindingStatus.value = model?.file_path
            ? `已读取 ${modelPartBindings.value.length} 条部位绑定${rawBindings.length !== modelPartBindings.value.length ? `，已合并 ${rawBindings.length - modelPartBindings.value.length} 条重复绑定` : ''}`
            : '请先导入模型文件'
        resetModelBindingForm()
        savedModelEditorSnapshot.value = modelEditorSnapshot()
    }

    function modelEditorSnapshot() {
        return snapshotJson({ inspection: modelInspection, partBindings: modelPartBindings.value })
    }

    function previewModelBinding(index) {
        motionInlineProcess.value = ''
        const binding = modelPartBindings.value[index]
        if (!binding) return
        const normalized = normalizeModelBinding(binding)
        const target = resolveModelBindingTarget(normalized)
        previewModelBindingIndex.value = index

        if (!target) {
            clearModelPreviewAnimation()
            modelBindingStatus.value = `无法预览「${formatModelBindingPartName(normalized)}」：模型节点未解析到，请检查节点路径或节点名称`
            return
        }

        highlightPreviewTarget(target)
        startModelPreviewAnimation(normalized, target)
        modelBindingStatus.value = `正在预览「${formatModelBindingPartName(normalized)}」：${getModelBindingPreviewLabel(normalized)}`
    }

    function saveModelBindingDraft() {
        if (!modelBindingForm.node_path) return alert('请先选择模型部位节点')
        if (!modelBindingForm.source_key) return alert('请填写点位字段，例如 rear_fan_rpm / front_door_open / valve_1_flow')

        const binding = normalizeModelBinding({
            ...modelBindingForm,
            id: modelBindingForm.id || `binding_${Date.now()}`
        })
        const duplicateCount = upsertModelBinding(binding, selectedModelBindingIndex.value)
        modelBindingStatus.value = duplicateCount
            ? `绑定已更新，并合并 ${duplicateCount} 条重复项，保存后生效`
            : (selectedModelBindingIndex.value >= 0 ? '绑定已更新，保存后生效' : '绑定已加入，保存后生效')
        resetModelBindingForm()
        if (activeTab.value === 'model-animations') {
            motionBindingSearch.value = ''
            nextTick(() => {
                const index = modelPartBindings.value.findIndex(item => item.id === binding.id)
                if (index >= 0) motionBindingPage.value = Math.floor((index + (canPreviewCleanerProcesses.value ? cleanerProcessActions.length : 0) + cadPreviewActions.value.length) / motionBindingPageSize) + 1
            })
        }
    }

    async function saveModelPartBindings(options = {}) {
        const model = activePreviewModel.value
        const showAlert = options.showAlert !== false
        if (!model?.id || !(!!activePreviewModel.value?.file_path && !isEnvironmentModel(activePreviewModel.value))) return false

        modelBindingSaving.value = true
        modelBindingStatus.value = '正在保存部位绑定...'
        try {
            modelPartBindings.value = dedupeModelBindings(modelPartBindings.value)
            const successMessage = options.successMessage || `已保存 ${modelPartBindings.value.length} 条部位绑定`
            const result = await adminApi.saveModelBindings(model.id, {
                partBindings: modelPartBindings.value,
                expectedBindings: parseModelMetadata(model).partBindings || []
            })
            if (result?.error || !result?.success) throw new Error(result?.error || '后端没有返回成功状态')
            models.value = models.value.map(item => item.id === model.id ? result.model : item)
            setPreviewModel(result.model)
            modelPartBindings.value = dedupeModelBindings(parseModelMetadata(result.model).partBindings || [])
            savedModelEditorSnapshot.value = snapshotJson({
                ...JSON.parse(savedModelEditorSnapshot.value || '{}'), partBindings: modelPartBindings.value
            })
            modelBindingStatus.value = successMessage
            if (showAlert) await alert(successMessage, { title: '保存成功', type: 'success' })
            return true
        } catch (e) {
            const message = `保存失败：${e.message || e}`
            modelBindingStatus.value = message
            if (showAlert) await alert(message, { title: '保存失败', type: 'danger' })
            return false
        } finally {
            modelBindingSaving.value = false
        }
    }

    function resetModelImportForm(file) {
        const modelId = createShortModelId(models.value.map(model => model.id))
        modelImportForm.id = modelId
        modelImportForm.name = file.name.replace(/\.[^.]+$/, '')
        modelImportForm.placement_level = 'device'
        modelImportForm.default_scale = 1
        const metadata = createDefaultModelMetadata()
        Object.assign(modelInspection, normalizeModelInspection(metadata.inspection))
        modelImportForm.metadata = JSON.stringify(metadata, null, 2)
    }

    async function selectModelFile(event) {
        if (modelAssetLocked.value || !await manualDisassemblyPage.canLeave()) { event.target.value = ''; return }
        if (!canAdminPage('models', 'edit') || modelUploading.value || modelNameSaving.value) { event.target.value = ''; return }
        const file = event.target.files[0]
        if (!file) return
        if (modelBindingSaving.value) { modelBindingStatus.value = '正在保存模型，请等待保存完成再切换文件。'; event.target.value = ''; return }
        if (modelInspectionDirty.value && !(await confirm('当前模型有未保存的拆解编排。选择新文件会丢弃这些拆解更改，是否继续？'))) { event.target.value = ''; return }
        modelLibraryStep.value = 'library'
        selectedPreviewModelId.value = ''
        setPreviewModel(null)
        modelPartBindings.value = []
        modelBindingStatus.value = '待上传模型可先预览节点，上传入库后再保存部位绑定'
        resetModelBindingForm()
        selectedModelFile.value = file
        resetModelImportForm(file)
        const previousUrl = getSelectedModelObjectUrl()
        if (previousUrl) URL.revokeObjectURL(previousUrl)
        setSelectedModelObjectUrl(URL.createObjectURL(file))
        await renderSelectedModelPreview()
    }

    function clearSelectedModelFile() {
        selectedModelFile.value = null
        selectedPreviewModelId.value = ''
        setPreviewModel(null)
        modelPartBindings.value = []
        modelBindingStatus.value = ''
        resetModelBindingForm()
        modelImportForm.id = ''
        modelImportForm.name = ''
        modelImportForm.placement_level = 'device'
        modelImportForm.default_scale = 1
        modelImportForm.metadata = defaultModelMetadataText()
        if (modelFileInputRef.value) modelFileInputRef.value.value = ''
        disposeModelPreview({ revokeObjectUrl: true })
        modelPreviewError.value = null
        modelPreviewStatus.value = '选择模型文件后在这里预览'
        setPreviewSource(null)
    }

    function applyModelName({ id, name }) {
        const model = models.value.find(row => row.id === id)
        const previousName = model?.name || id
        if (model) model.name = name
        const modelPreviewModel = getPreviewModel()
        if (modelPreviewModel?.id === id) modelPreviewModel.name = name
        if (selectedPreviewModelId.value === id) {
            const modelPreviewSource = getPreviewSource()
            if (modelPreviewSource) modelPreviewSource.label = name
            modelPreviewStatus.value = modelPreviewStatus.value.replace(`预览：${previousName}`, `预览：${name}`)
        }
    }

    async function openModelPlacementMenu(model, event) {
        if (event.target?.closest?.('input, textarea, select, [contenteditable="true"]')) return
        if (!canAdminPage('models', 'edit') || modelPlacementSaving.value || modelNameSaving.value || modelUploading.value || modelBindingSaving.value) return
        event.preventDefault()
        const point = { clientX: event.clientX, clientY: event.clientY }
        event.currentTarget?.focus?.({ preventScroll: true })
        const pending = previewExistingModel(model)
        await nextTick()
        if (selectedPreviewModelId.value !== model.id) await pending
        if (selectedPreviewModelId.value === model.id) modelPlacementMenuRef.value?.open?.(model, point)
    }

    function openModelMenuFromKeyboard(model, event) {
        if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
        const box = event.currentTarget.getBoundingClientRect()
        openModelPlacementMenu(model, { clientX: box.left + 30, clientY: box.top + box.height, currentTarget: event.currentTarget, preventDefault: () => event.preventDefault() })
    }

    async function saveModelPlacement({ id, level }) {
        const model = models.value.find(row => row.id === id)
        if (!canAdminPage('models', 'edit') || !model || modelPlacementSaving.value || modelNameSaving.value || modelBindingSaving.value || modelUploading.value || !modelLevelLabels[level]) return
        if (isEnvironmentModel(model) && level !== 'factory') return alert('工厂环境模型只能归类为工厂级。')
        if (level === (model.placement_level || 'device')) return
        if (model.factory_id === null && !await confirm('这是集团共享模型，调整适用层级会影响所有工厂。确定继续吗？')) return
        modelPlacementSaving.value = true
        modelPlacementFeedback.value = '正在保存层级…'
        try {
            const result = await adminApi.updateModel(id, { placement_level: level })
            if (result?.error || !result?.success) throw new Error(result?.error || '后端未确认层级保存')
            model.placement_level = result.model?.placement_level || level
            if (selectedPreviewModelId.value === id) modelPlacementDraft.value = model.placement_level
            modelPlacementFeedback.value = `已改为${modelLevelLabels[model.placement_level]}级`
        } catch (error) {
            modelPlacementFeedback.value = ''
            await alert(error.message || '保存失败', { title: '模型层级保存失败', type: 'danger' })
        } finally { modelPlacementSaving.value = false }
    }

    async function deleteModel(id) {
        const target = models.value.find(model => model.id === id) || { id }
        const targetName = target.name || target.id
        if (!(await confirm(`确定删除模型「${targetName}」？\n\n如果已有设备正在使用此模型，系统会拒绝删除。`))) return

        try {
            const result = await adminApi.deleteModel(id)
            if (result?.error) throw new Error(result.error)

            if (selectedPreviewModelId.value === id) {
                selectedPreviewModelId.value = ''
                setPreviewModel(null)
                modelPartBindings.value = []
                resetModelBindingForm()
                disposeModelPreview({ revokeObjectUrl: true })
                modelPreviewError.value = null
                if (modelLibraryStepRequiresModel(modelLibraryStep.value)) modelLibraryStep.value = 'library'
            }

            await loadModels()
            modelPreviewStatus.value = result?.fileDeleted
                ? `已删除模型和文件：${targetName}`
                : `已删除模型记录：${targetName}`
            modelBindingStatus.value = modelPreviewStatus.value
            await alert(modelPreviewStatus.value, { title: '删除成功', type: 'success' })
        } catch (e) {
            const message = `删除失败：${e.message || e}`
            modelPreviewStatus.value = message
            modelBindingStatus.value = message
            alert(message)
        }
    }

    return {
        modelPlacementFeedback,
        disposeModelPreview,
        fitPreviewCamera,
        clearModelPreviewSelectionBox,
        updateModelInspectionDraft,
        clearModelPreviewAnimation,
        startModelPreviewAnimation,
        updateModelPreviewAnimation,
        previewDoorEndpoint,
        focusPreviewCameraOnNode,
        findPreviewNodePathByTarget,
        highlightPreviewTarget,
        createModelPreviewRuntime,
        buildModelPreviewError,
        probeModelPreviewResource,
        normalizeModelBinding,
        getModelBindingSignature,
        dedupeModelBindings,
        upsertModelBinding,
        resetModelBindingForm,
        loadModelBindingState,
        modelEditorSnapshot,
        previewModelBinding,
        saveModelBindingDraft,
        saveModelPartBindings,
        resetModelImportForm,
        selectModelFile,
        clearSelectedModelFile,
        applyModelName,
        openModelPlacementMenu,
        openModelMenuFromKeyboard,
        saveModelPlacement,
        deleteModel
    }
}
