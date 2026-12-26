import * as THREE from 'three'

function toPreviewNumber(value, fallback = 0) {
    if (typeof value === 'boolean') return value ? 1 : 0
    const next = Number(value)
    return Number.isFinite(next) ? next : fallback
}

function clampPreview01(value) {
    return Math.max(0, Math.min(1, value))
}

function mapPreviewRange(value, inMin, inMax, outMin, outMax) {
    const span = inMax - inMin
    const t = Math.abs(span) < 1e-6 ? 0 : clampPreview01((value - inMin) / span)
    return outMin + (outMax - outMin) * t
}

export function normalizePreviewAxis(axis) {
    return ['x', 'y', 'z'].includes(axis) ? axis : 'y'
}

function collectPreviewMeshes(object) {
    const meshes = []
    object?.traverse?.((child) => {
        if (child.isMesh) meshes.push(child)
    })
    return meshes
}

export function previewMaterialEntries(root) {
    const entries = []
    const seen = new Set()
    collectPreviewMeshes(root).forEach((mesh) => {
        const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
        materials.filter(Boolean).forEach((material) => {
            if (seen.has(material.uuid)) return
            seen.add(material.uuid)
            entries.push({
                material,
                color: material.color?.clone?.() || null,
                emissive: material.emissive?.clone?.() || null,
                opacity: material.opacity,
                transparent: material.transparent,
                depthWrite: material.depthWrite
            })
        })
    })
    return entries
}

export function restorePreviewMaterials(entries = []) {
    entries.forEach((entry) => {
        const material = entry.material
        if (!material) return
        if (entry.color && material.color) material.color.copy(entry.color)
        if (entry.emissive && material.emissive) material.emissive.copy(entry.emissive)
        material.opacity = entry.opacity
        material.transparent = entry.transparent
        material.depthWrite = entry.depthWrite
        material.needsUpdate = true
    })
}

function applyPreviewColorToTarget(target, colorValue) {
    const color = new THREE.Color(colorValue)
    collectPreviewMeshes(target).forEach((mesh) => {
        const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
        materials.filter(Boolean).forEach((material) => {
            if (material.color) material.color.copy(color)
            if (material.emissive) material.emissive.copy(color)
            material.needsUpdate = true
        })
    })
}

export function restorePreviewHighlight(state) {
    if (!state) return
    for (const { mesh, original, temporary } of state.meshes || []) {
        mesh.material = original
        temporary.forEach(material => material.dispose())
    }
    restorePreviewMaterials(state.materials)
}

export function highlightPreviewMaterials(root, target) {
    if (!root || !target) return null

    const targetMeshes = new Set(collectPreviewMeshes(target))
    const entries = previewMaterialEntries(root)
    const state = { materials: entries, meshes: [] }
    entries.forEach((entry) => {
        const material = entry.material
        if (!material) return
        material.transparent = true
        material.opacity = 0.16
        material.depthWrite = false
        material.needsUpdate = true
    })
    targetMeshes.forEach((mesh) => {
        // CAD meshes often share one enamel material. Clone only the selected
        // meshes so the frame and aperture cannot turn opaque yellow as well.
        const original = mesh.material
        const materials = (Array.isArray(original) ? original : [original]).map(material => material?.clone()).filter(Boolean)
        if (!materials.length) return
        mesh.material = Array.isArray(original) ? materials : materials[0]
        state.meshes.push({ mesh, original, temporary: materials })
        materials.filter(Boolean).forEach((material) => {
            material.transparent = false
            material.opacity = 1
            material.depthWrite = true
            if (material.color) material.color.set('#f0b000')
            if (material.emissive) material.emissive.set('#6a3b00')
            material.needsUpdate = true
        })
    })
    return state
}

export function updateModelPreviewBinding(state, delta, endpoint) {
    const { binding, target, axis } = state
    state.elapsed += delta
    const action = binding.action || 'rotate_speed'

    if (action === 'rotate_speed') {
        const previewRpm = Math.max(
            12,
            Math.abs(toPreviewNumber(binding.input_max, 100)) || Math.abs(toPreviewNumber(binding.output_max, 90)) || 60
        )
        const factor = Number.isFinite(Number(binding.speed_factor)) ? Number(binding.speed_factor) : (Math.PI * 2 / 60)
        target.rotation[axis] += delta * previewRpm * factor * (state.conveyorPreviewSign ?? 1)
        return
    }

    const phase = (state.elapsed / Math.max(0.1, binding.transition_duration || 1.5)) % 2
    const wave = endpoint ?? (phase <= 1 ? phase : 2 - phase)
    const inputMin = toPreviewNumber(binding.input_min, 0)
    const inputMax = toPreviewNumber(binding.input_max, 100)
    const simulatedValue = inputMin + (inputMax - inputMin) * wave

    if (action === 'rotate_angle') {
        const angleDeg = mapPreviewRange(
            simulatedValue,
            inputMin,
            inputMax,
            toPreviewNumber(binding.output_min, 0),
            toPreviewNumber(binding.output_max, 90)
        )
        target.rotation[axis] = state.baseRotation[axis] + THREE.MathUtils.degToRad(angleDeg)
        return
    }

    if (action === 'translate') {
        const offset = mapPreviewRange(
            simulatedValue,
            inputMin,
            inputMax,
            toPreviewNumber(binding.output_min, 0),
            toPreviewNumber(binding.output_max, 1)
        )
        target.position[axis] = state.basePosition[axis] + offset
        return
    }

    if (action === 'visibility') {
        const visible = Math.floor(state.elapsed / 0.75) % 2 === 0
        target.visible = binding.invert ? !visible : visible
        return
    }

    if (action === 'color') {
        const on = Math.floor(state.elapsed / 0.75) % 2 !== 0
        applyPreviewColorToTarget(target, on ? (binding.on_color || '#00ff88') : (binding.off_color || '#666666'))
    }
}
