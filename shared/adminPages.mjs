// The single page registration point for navigation AND authorization.
// New destinations belong here, never in a second permission-only list.
export const PAGE_ACTIONS = { view: '查看', edit: '新增 / 修改 / 导入', delete: '删除', publish: '发布 / 启用版本' }
const page = (key, label, options = {}) => ({ key, label, actions: ['view', 'edit'], ownerOnly: false, ...options })
export const ADMIN_PAGES = [
  page('factories', '工厂与区域', { navGroup: 'factory', icon: 'factories', menuOrder: 10 }),
  page('workshops', '车间管理', { navGroup: 'factory', icon: 'workshops', actions: ['view', 'edit', 'delete'] }),
  page('lines', '车间编排 · 产线布局', { navGroup: 'legacy', icon: 'lines', actions: ['view', 'edit', 'delete'] }),
  page('devices', '设备管理', { navGroup: 'factory', icon: 'devices', actions: ['view', 'edit', 'delete'] }),
  page('composer', '车间编排', { navGroup: 'factory', icon: 'composer' }),
  page('mobile-devices', '设备运动配置', { navGroup: 'factory', icon: 'mobile' }),
  page('models', '模型资产 · 模型管理', { navGroup: 'models', navLabel: '模型管理', icon: 'models', actions: ['view', 'edit', 'delete'] }),
  page('disassembly-layout', '模型资产 · 拆解布局', { navGroup: 'models', navLabel: '拆解布局', icon: 'disassembly-layout' }),
  page('model-animations', '模型资产 · 动作动画', { navGroup: 'models', navLabel: '动作动画', icon: 'animation' }),
  page('points', '数据与采集 · 点位映射', { icon: 'points', container: 'points', subpage: 'mapping', tabLabel: '点位映射', destinations: [{ container: 'data-center', subpage: 'mapping', tabLabel: '点位映射' }], actions: ['view', 'edit', 'delete'] }),
  // Retain the old permission key/API for existing integrations, not a second editor.
  page('points.alarms', '报警文本（旧接口）', { retired: true }),
  page('point-monitor', '数据与采集 · 点位监视', { icon: 'point-monitor', destinations: [{ container: 'data-center', subpage: 'monitor', tabLabel: '点位监视' }], actions: ['view'] }),
  page('platform.designer', '大屏画面 · 大屏设计器', { container: 'platform', subpage: 'designer', tabLabel: '大屏设计器', description: '多级视角、图层与场景组件', actions: ['view', 'edit', 'delete', 'publish'] }),
  page('platform.map', '大屏画面 · 地图底图与主题', { container: 'platform', subpage: 'map', tabLabel: '地图底图与主题', description: '地图底图、品牌默认值与配色', migratedFrom: 'platform.designer' }),
  page('platform.loading', '大屏画面 · 加载画面', { container: 'platform', subpage: 'loading', tabLabel: '加载画面', description: '启动图片、配色与加载文案', migratedFrom: 'platform.designer' }),
  page('platform.scene', '大屏画面 · 场景名称（旧入口）', { container: 'platform', subpage: 'scene', retired: true }),
  page('platform.environment', '大屏画面 · 场景与光效', { container: 'platform', subpage: 'environment', tabLabel: '场景与光效', description: 'Unity 灯光、后处理、围墙与空间' }),
  page('settings.plugins', '系统与扩展 · 扩展插件', { container: 'settings', subpage: 'plugins', tabLabel: '扩展插件', description: '按需安装与卸载现场采集、电视投屏等离线插件', migratedFrom: 'settings.runtime' }),
  page('settings.runtime', '系统与扩展 · 运行与画质', { container: 'settings', subpage: 'runtime', tabLabel: '运行与画质', description: '开机自启、画质档位与局域网电视投屏', viewPages: ['settings.runtime', 'settings.performance'] }),
  page('settings.database', '数据与采集及系统维护 · 数据源 / 数据表 / 备份', { container: 'settings', subpage: 'database', tabLabel: '数据库与备份', description: '主业务数据库、备份与恢复；数据接入已迁至数据与采集', destinations: [{ container: 'data-center', subpage: 'tables', tabLabel: '数据表', viewPages: ['settings.database', 'points', 'points.alarms', 'point-monitor', 'platform.designer'] }, { container: 'data-center', subpage: 'sources', tabLabel: '数据源' }], actions: ['view', 'edit', 'delete'] }),
  page('settings.migration', '系统与扩展 · 项目迁移（仅管理员）', { container: 'settings', subpage: 'migration', tabLabel: '项目迁移', description: '项目包与引用资产的导入、导出', ownerOnly: true }),
  page('settings.security', '用户与安全（仅管理员）', { container: 'settings', subpage: 'security', tabLabel: '用户与安全', description: '平台账户权限、后台密码与无操作自动锁定', ownerOnly: true }),
  page('settings.performance', '系统与扩展 · 客户端画质', { container: 'settings-runtime', subpage: 'performance', tabLabel: '客户端画质', description: 'Unity 画质（已并入运行与画质）' }),
  page('settings.data', '数据与采集 · 采集与来源', { container: 'data-center', subpage: 'collector', tabLabel: '采集与来源', description: '进程健康、设备状态与数据来源' }),
  page('settings.license', '系统与扩展 · 授权与版本', { container: 'settings', subpage: 'license', tabLabel: '授权与版本', description: '离线许可证、有效期与发布信息', actions: ['view'] }),
  page('users', '用户与权限（仅管理员）', { container: 'settings-security', subpage: 'users', navLabel: '用户与权限', icon: 'users', actions: ['view', 'edit', 'delete'], ownerOnly: true })
]
const groups = [
  { key: 'models', label: '模型资产', icon: 'models', menuOrder: 20 },
  { key: 'data-center', label: '数据与采集', icon: 'data', menuOrder: 30 },
  { key: 'platform', label: '大屏画面', icon: 'platform', menuOrder: 40 },
  { key: 'settings', label: '系统与扩展', icon: 'settings', menuOrder: 50 }
]
export const getAdminPageCatalog = () => JSON.parse(JSON.stringify(ADMIN_PAGES))
function normalizeClientPage(p) {
  if (p.key === 'factories') return { ...p, navGroup: 'factory' }
  if (p.key === 'composer') return { ...p, navGroup: 'factory', label: '车间编排', navLabel: '车间编排' }
  if (p.key === 'users') return { ...p, navGroup: undefined, container: 'settings-security', subpage: 'users' }
  if (p.key === 'settings.data') return { ...p, container: 'data-center', subpage: 'collector', tabLabel: '采集与来源' }
  if (p.key === 'settings.performance') return { ...p, container: 'settings-runtime', subpage: 'performance' }
  if (p.key === 'settings.runtime') return { ...p, tabLabel: '运行与画质', viewPages: ['settings.runtime', 'settings.performance'] }
  if (p.key === 'settings.security') return { ...p, tabLabel: '用户与安全' }
  return p
}
export const adminNavPages = (group, pages = ADMIN_PAGES) => {
  // Older services may still publish factories/users at top level or composer
  // outside factory. Present them in the unified 5-trunk hierarchy without
  // altering stored permission keys.
  const items = pages.map(normalizeClientPage)
    .filter(p => p.navGroup === group && p.key !== 'lines')
    .map(p => ({ ...p, label: p.navLabel || p.label }))
  if (group === 'factory') {
    const order = ['factories', 'workshops', 'devices', 'composer', 'mobile-devices']
    items.sort((a, b) => {
      const ia = order.indexOf(a.key), ib = order.indexOf(b.key)
      return (ia < 0 ? 100 : ia) - (ib < 0 ? 100 : ib)
    })
  }
  return items
}
export const adminMainTabs = (pages = ADMIN_PAGES) => [...adminNavPages('main', pages), ...groups].sort((a, b) => (a.menuOrder || 100) - (b.menuOrder || 100))
export const adminSubpages = (container, pages = ADMIN_PAGES) => pages.filter(p => !p.retired).map(normalizeClientPage).flatMap(p => [p, ...(p.destinations || []).map(destination => ({ ...p, ...destination }))].filter(destination => destination.container === container).map(destination => ({ ...destination, permissionKey: p.key, key: destination.subpage, label: destination.tabLabel || p.label })))

export function mergeAdminPageCatalog(pages) {
  if (!Array.isArray(pages) || !pages.length || pages.length > 256) throw new TypeError('页面目录无效')
  const keys = new Set()
  for (const p of pages) {
    if (!p || !/^[a-z][a-z0-9.-]{0,100}$/.test(p.key) || typeof p.label !== 'string' || !p.label || p.label.length > 160
      || !Array.isArray(p.actions) || !p.actions.includes('view') || p.actions.some(a => !Object.hasOwn(PAGE_ACTIONS, a))
      || new Set(p.actions).size !== p.actions.length || typeof p.ownerOnly !== 'boolean' || keys.has(p.key)) throw new TypeError('页面目录格式无效')
    if (ADMIN_PAGES.find(old => old.key === p.key)?.ownerOnly && !p.ownerOnly) throw new TypeError('管理员专属页面不可降级')
    keys.add(p.key)
  }
  const before = JSON.stringify(ADMIN_PAGES)
  for (const source of pages) {
    const value = JSON.parse(JSON.stringify(source)), index = ADMIN_PAGES.findIndex(p => p.key === value.key)
    if (index >= 0 && ADMIN_PAGES[index].retired) value.retired = true
    if (index < 0) ADMIN_PAGES.push(value)
    else ADMIN_PAGES[index] = value
  }
  return before !== JSON.stringify(ADMIN_PAGES)
}
