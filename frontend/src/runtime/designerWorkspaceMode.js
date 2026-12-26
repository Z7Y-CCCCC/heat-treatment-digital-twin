export const DESIGNER_EDIT_TIER_KEY = 'digital_twin_designer_edit_tier_v1'

export function normalizeDesignerEditTier(value, fallback = 'advanced') {
  return value === 'standard' || value === 'advanced' ? value : fallback
}

export function readDesignerEditTier(storage = typeof localStorage !== 'undefined' ? localStorage : null, fallback = 'advanced') {
  try {
    return normalizeDesignerEditTier(storage?.getItem?.(DESIGNER_EDIT_TIER_KEY), fallback)
  } catch {
    return fallback
  }
}

export function saveDesignerEditTier(value, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  const tier = normalizeDesignerEditTier(value)
  try {
    storage?.setItem?.(DESIGNER_EDIT_TIER_KEY, tier)
  } catch { /* ignore unavailable storage */ }
  return tier
}
