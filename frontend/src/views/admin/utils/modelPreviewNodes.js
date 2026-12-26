import * as THREE from 'three'

const modelNodeNameTranslations = {
    complex_box_atmosphere_multipurpose_furnace_low_poly_merged_by_material: '箱式气氛多用炉低模（按材质合并）',
    merged_warm_light_gray_shell: '浅灰炉体外壳',
    merged_dark_heat_resistant_panel: '深色耐热面板',
    merged_hot_rear_chamber_glow: '后室高温发光区',
    merged_amber_observation_glass: '琥珀色观察窗',
    merged_safety_yellow_gas_pipe: '安全黄色气体管路',
    merged_black_lift_door: '黑色升降炉门',
    merged_brushed_steel_motor: '拉丝钢电机',
    merged_industrial_blue_quench_tank: '工业蓝淬火油槽',
    merged_dark_quench_oil: '深色淬火油',
    merged_dark_steel_rail: '深色钢轨',
    merged_active_green_components: '绿色运行部件'
}
const modelNodeTokenTranslations = {
    complex: '复杂',
    box: '箱式',
    atmosphere: '气氛',
    multipurpose: '多用',
    furnace: '炉',
    low: '低',
    poly: '多边形',
    merged: '合并',
    by: '按',
    material: '材质',
    warm: '暖色',
    light: '浅',
    gray: '灰',
    shell: '外壳',
    dark: '深色',
    heat: '热',
    resistant: '耐',
    panel: '面板',
    hot: '高温',
    rear: '后室',
    chamber: '炉室',
    glow: '发光区',
    amber: '琥珀色',
    observation: '观察',
    glass: '玻璃',
    safety: '安全',
    yellow: '黄色',
    gas: '气体',
    pipe: '管路',
    black: '黑色',
    lift: '升降',
    door: '门',
    brushed: '拉丝',
    steel: '钢',
    motor: '电机',
    industrial: '工业',
    blue: '蓝色',
    quench: '淬火',
    tank: '油槽',
    oil: '油',
    rail: '轨道',
    active: '运行',
    green: '绿色',
    components: '部件'
}
const modelNodeTypeTranslations = {
    Object3D: '对象组',
    Group: '分组',
    Mesh: '网格',
    SkinnedMesh: '蒙皮网格',
    Bone: '骨骼',
    Scene: '场景',
    PerspectiveCamera: '透视相机',
    OrthographicCamera: '正交相机'
}

function stripModelNodeIndex(name) {
    return String(name || '').replace(/#\d+$/, '')
}

export function translateModelNodeName(rawName) {
    const cleanName = stripModelNodeIndex(rawName)
    if (!cleanName) return '未命名节点'
    if (modelNodeNameTranslations[cleanName]) return modelNodeNameTranslations[cleanName]

    const words = cleanName
        .replace(/([a-z])([A-Z])/g, '$1_$2')
        .split(/[_\-\s]+/)
        .filter(Boolean)
    const translated = words.map(word => modelNodeTokenTranslations[word.toLowerCase()] || word)
    return translated.join('')
}

export function formatModelNodeType(type) {
    return modelNodeTypeTranslations[type] || type || '节点'
}

export function formatMeshCount(count) {
    const nextCount = Number(count) || 0
    return nextCount > 0 ? `${nextCount} 个网格` : '无网格'
}

function modelNodeSegment(object, index) {
    const rawName = object.name || object.type || 'Object3D'
    return `${String(rawName).replace(/\//g, '_')}#${index}`
}

export function collectModelPreviewNodes(root) {
    const nodes = []
    const map = new Map()
    root.updateMatrixWorld(true)
    const inverseRoot = root.matrixWorld.clone().invert()
    const walk = (object, parentPath) => {
        let count = object.isMesh ? 1 : 0
        object.children.forEach((child, index) => {
            const path = parentPath ? `${parentPath}/${modelNodeSegment(child, index)}` : modelNodeSegment(child, index)
            const rawName = child.name || child.type || `Node ${nodes.length + 1}`
            const bounds = new THREE.Box3().setFromObject(child).applyMatrix4(inverseRoot)
            const node = {
                path,
                parentPath,
                name: rawName,
                displayName: translateModelNodeName(rawName),
                type: child.type || 'Object3D',
                isMesh: !!child.isMesh,
                meshCount: 0,
                bounds: bounds.isEmpty() ? null : {
                    min: bounds.min.toArray(), max: bounds.max.toArray(),
                    center: bounds.getCenter(new THREE.Vector3()).toArray(),
                    size: bounds.getSize(new THREE.Vector3()).toArray()
                }
            }
            nodes.push(node)
            map.set(path, child)
            node.meshCount = walk(child, path)
            count += node.meshCount
        })
        return count
    }
    walk(root, '')
    return { nodes, map }
}
