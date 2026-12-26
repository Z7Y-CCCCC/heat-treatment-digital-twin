import test from 'node:test'
import assert from 'node:assert/strict'
import { Group, Mesh, BoxGeometry, MeshStandardMaterial } from 'three'
import { collectModelPreviewNodes } from '../src/views/admin/utils/modelPreviewNodes.js'
import {
  highlightPreviewMaterials, restorePreviewHighlight, previewMaterialEntries,
  restorePreviewMaterials, updateModelPreviewBinding
} from '../src/views/admin/utils/modelPreviewEffects.js'

test('preview preserves path order, root-relative bounds and nested mesh counts without subtree recounts', () => {
  const root = new Group(), group = new Group(), empty = new Group()
  root.position.set(10, 2, 3)
  group.name = 'arm/left'
  const parent = new Mesh(new BoxGeometry(2, 2, 2))
  const child = parent.clone()
  child.position.x = 4
  parent.add(child)
  group.add(parent)
  root.add(group, empty)
  group.traverse = () => assert.fail('mesh counting should not rescan descendants')
  const { nodes, map } = collectModelPreviewNodes(root)
  assert.deepEqual(nodes.map(n => n.path), ['arm_left#0', 'arm_left#0/Mesh#0', 'arm_left#0/Mesh#0/Mesh#0', 'Group#1'])
  assert.deepEqual(nodes.map(n => n.meshCount), [2, 2, 1, 0])
  assert.equal(map.get(nodes[2].path), child)
  assert.equal(nodes[2].parentPath, nodes[1].path)
  assert.deepEqual(nodes[0].bounds.center, [2, 0, 0])
  assert.deepEqual(nodes[0].bounds.size, [6, 2, 2])
  assert.equal(nodes[3].bounds, null)
})

test('highlight isolates shared materials, disposes clones and restores original appearance', () => {
  const shared = new MeshStandardMaterial({ color: 0x123456, opacity: 0.7, transparent: true })
  const root = new Group(), left = new Mesh(new BoxGeometry(), [shared]), right = new Mesh(left.geometry, shared)
  root.add(left, right)
  const original = left.material
  assert.equal(previewMaterialEntries(root).length, 1)
  const selection = highlightPreviewMaterials(root, left)
  assert.equal(left.material[0].color.getHex(), 0xf0b000)
  assert.equal(right.material.opacity, 0.16)
  let disposed = 0
  left.material[0].addEventListener('dispose', () => disposed++)
  restorePreviewHighlight(selection)
  assert.equal(disposed, 1)
  assert.equal(left.material, original)
  assert.equal(shared.opacity, 0.7)
  assert.equal(shared.transparent, true)
  assert.equal(shared.depthWrite, true)
  assert.equal(shared.color.getHex(), 0x123456)
})

test('preview endpoints override looping motion including explicit zero, and color changes roll back', () => {
  const target = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
  target.position.x = 3
  const state = { target, basePosition: target.position.clone(), baseRotation: target.rotation.clone(),
    elapsed: 0, axis: 'x', binding: { action: 'translate', transition_duration: 2, output_max: 4 } }
  updateModelPreviewBinding(state, 1)
  assert.equal(target.position.x, 5)
  updateModelPreviewBinding(state, 0, 1)
  assert.equal(target.position.x, 7)
  updateModelPreviewBinding(state, 0, 0)
  assert.equal(target.position.x, 3)
  state.binding = { action: 'rotate_angle' }
  updateModelPreviewBinding(state, 0, 1)
  assert.equal(target.rotation.x, Math.PI / 2)
  const entries = previewMaterialEntries(target)
  state.binding = { action: 'color' }
  updateModelPreviewBinding(state, 0)
  assert.equal(target.material.color.getHex(), 0x00ff88)
  restorePreviewMaterials(entries)
  assert.equal(target.material.color.getHex(), 0xffffff)
})
