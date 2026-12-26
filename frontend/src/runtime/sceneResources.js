// Private previews own a whole tree. Cached GLTF clones, on the other hand,
// can share buffers and texture objects across several live devices.
function collectResources(roots) {
    const resources = new Set()
    const materials = new Set()
    for (const root of Array.isArray(roots) ? roots : [roots]) {
        root?.traverse(node => {
            if (node.isInstancedMesh) resources.add(node)
            if (node.skeleton) resources.add(node.skeleton)
            if (node.shadow?.dispose) resources.add(node.shadow)
            if (node.geometry) resources.add(node.geometry)
            if (Array.isArray(node.material)) node.material.forEach(item => materials.add(item))
            else if (node.material) materials.add(node.material)
        })
    }
    for (const material of materials) {
        if (!material) continue
        for (const value of Object.values(material)) if (value?.isTexture) resources.add(value)
        resources.add(material)
    }
    return resources
}

const users = new WeakMap()

export function disposeSceneObject(roots) {
    for (const resource of collectResources(roots)) {
        if (!users.has(resource)) resource.dispose()
    }
}

export function retainResources(resources) {
    for (const resource of resources) users.set(resource, (users.get(resource) || 0) + 1)
    return () => {
        if (!resources) return
        const owned = resources
        resources = null
        for (const resource of owned) {
            const remaining = users.get(resource) - 1
            if (remaining) users.set(resource, remaining)
            else {
                users.delete(resource)
                resource.dispose()
            }
        }
    }
}

export function retainSceneResources(root) {
    // Capture before offline visuals temporarily remove material maps.
    return retainResources(collectResources(root))
}
