// Fixed native bridge for the unified Extension Plugins Center (collector & screen-cast).
// Never sends file paths, URLs, or commands across the WebView bridge.

export const EXTENSION_PLUGIN_ERROR_MESSAGES = Object.freeze({
  COLLECTOR_PACKAGE_NOT_FOUND: '本地安装目录下未找到采集插件安装包（不支持联网下载），请将官方采集插件包放入本地安装目录后重试。',
  COLLECTOR_INSTALL_INVALID_SOURCE: '本地采集插件安装包不完整或校验未通过，请使用完整的官方采集插件包。',
  COLLECTOR_INSTALL_CANCELLED: '已取消采集插件操作。',
  COLLECTOR_INSTALL_NOT_FOUND: '当前采集插件操作已结束，请刷新查看最新状态。',
  COLLECTOR_NOT_INSTALLED: '本机当前未安装现场采集插件。',
  COLLECTOR_UNINSTALL_FAILED: '现场采集插件卸载未完成，请检查权限与日志后重试。',
  COLLECTOR_INSTALL_FAILED: '现场采集插件安装未完成，请检查权限与日志后重试。',
  SCREEN_CAST_PACKAGE_NOT_FOUND: '本地目录未找到局域网电视投屏插件包（不支持联网下载），请放入官方离线投屏包后重试。',
  SCREEN_CAST_INSTALL_INVALID_SOURCE: '本地电视投屏插件包不完整或已损坏，请检查后重试。',
  SCREEN_CAST_INSTALL_CANCELLED: '已取消投屏插件操作。',
  SCREEN_CAST_NOT_INSTALLED: '本机当前未安装局域网电视投屏插件。',
  SCREEN_CAST_INSTALL_FAILED: '电视投屏插件安装未完成，请稍后重试。',
  SCREEN_CAST_UNINSTALL_FAILED: '电视投屏插件卸载未完成，请确认当前未在投屏后重试。',
  PLUGIN_OPERATION_NOT_FOUND: '当前插件操作状态已结束，请刷新查看最新结果。',
  PLUGIN_CATALOG_FAILED: '读取本地扩展插件列表失败，请稍后重试。',
  PLUGIN_FOLDER_UNAVAILABLE: '未能打开本地 plugins 插件目录，请手动前往安装目录查看。',
  PLUGIN_OPERATION_FAILED: '扩展插件操作未完成，请稍后重试。',
  BUSY: '已有插件正在安装或卸载中，请等待当前操作完成。',
  AUTH_REQUIRED: '当前后台会话已失效，请重新解锁后台后再试。',
  PERMISSION_DENIED: '当前账户没有此插件的管理权限。',
  DESKTOP_CONTROL_UNCONFIRMED: '本机桌面控制通道未就绪，请在大屏客户端中重试。',
  NON_NATIVE_CLIENT: '请在现场电脑的大屏客户端中安装或卸载扩展插件。'
})

export function resolveExtensionPluginErrorMessage(code) {
  return typeof code === 'string' && Object.hasOwn(EXTENSION_PLUGIN_ERROR_MESSAGES, code)
    ? EXTENSION_PLUGIN_ERROR_MESSAGES[code]
    : EXTENSION_PLUGIN_ERROR_MESSAGES.PLUGIN_OPERATION_FAILED
}

function parseOperationStatus(data) {
  return {
    success: true,
    pluginId: typeof data.pluginId === 'string' ? data.pluginId : '',
    action: data.action === 'uninstall' ? 'uninstall' : 'install',
    state: data.state,
    progress: typeof data.progress === 'number' ? Math.max(0, Math.min(100, Math.round(data.progress))) : 0,
    stage: typeof data.stage === 'string' ? data.stage : '',
    canPause: Boolean(data.canPause),
    canCancel: Boolean(data.canCancel),
    code: typeof data.code === 'string' ? data.code : null
  }
}

export function createExtensionPluginBridge({
  post,
  listen,
  unlisten,
  later = setTimeout,
  cancel = clearTimeout
} = {}) {
  const pending = new Map()
  let sequence = 0
  let disposed = false
  const prefix = Math.random().toString(36).slice(2)
  const native = typeof post === 'function' && typeof listen === 'function' && typeof unlisten === 'function'

  const receive = event => {
    const data = event?.data
    if (data?.type !== 'extension_plugin_result' || !pending.has(data.requestId)) return
    const item = pending.get(data.requestId)
    pending.delete(data.requestId)
    cancel(item.timer)
    if (data.success === true) {
      if (item.mode === 'catalog') {
        item.resolve({ success: true, plugins: Array.isArray(data.plugins) ? data.plugins : [] })
      } else if (item.mode === 'open_folder') {
        item.resolve({ success: true })
      } else if (['status', 'pause', 'resume', 'cancel'].includes(item.mode)) {
        item.resolve(parseOperationStatus(data))
      } else if (data.accepted === true && typeof data.operationId === 'string' && /^[a-f0-9]{32}$/.test(data.operationId)) {
        item.resolve({ success: true, accepted: true, pluginId: data.pluginId || item.pluginId || '', operationId: data.operationId })
      } else {
        item.reject(Object.assign(new Error(EXTENSION_PLUGIN_ERROR_MESSAGES.PLUGIN_OPERATION_FAILED), { code: 'PLUGIN_OPERATION_FAILED' }))
      }
    } else {
      const code = typeof data.code === 'string' && Object.hasOwn(EXTENSION_PLUGIN_ERROR_MESSAGES, data.code)
        ? data.code : 'PLUGIN_OPERATION_FAILED'
      item.reject(Object.assign(new Error(EXTENSION_PLUGIN_ERROR_MESSAGES[code]), { code }))
    }
  }

  if (native) listen(receive)

  function send(mode, extra = {}, timeoutMs = 35000) {
    if (disposed) return Promise.reject(Object.assign(new Error('页面已关闭'), { code: 'PLUGIN_OPERATION_FAILED' }))
    if (!native) {
      return Promise.reject(Object.assign(
        new Error(EXTENSION_PLUGIN_ERROR_MESSAGES.NON_NATIVE_CLIENT),
        { code: 'NON_NATIVE_CLIENT' }
      ))
    }
    const requestId = `ep-${prefix}-${++sequence}`
    return new Promise((resolve, reject) => {
      const timer = later(() => {
        pending.delete(requestId)
        reject(Object.assign(new Error('插件控制响应超时，请稍后重试。'), { code: 'PLUGIN_OPERATION_FAILED' }))
      }, timeoutMs)
      pending.set(requestId, { mode, pluginId: extra.pluginId || '', resolve, reject, timer })
      try {
        post({ type: 'extension_plugin_action', mode, requestId, ...extra })
      } catch {
        pending.delete(requestId)
        cancel(timer)
        reject(Object.assign(
          new Error(EXTENSION_PLUGIN_ERROR_MESSAGES.DESKTOP_CONTROL_UNCONFIRMED),
          { code: 'DESKTOP_CONTROL_UNCONFIRMED' }
        ))
      }
    })
  }

  function controlOperation(mode, pluginId, operationId, timeoutMs = 15000) {
    if (!/^[a-f0-9]{32}$/.test(String(operationId || ''))) {
      return Promise.reject(Object.assign(new Error(EXTENSION_PLUGIN_ERROR_MESSAGES.PLUGIN_OPERATION_NOT_FOUND), { code: 'PLUGIN_OPERATION_NOT_FOUND' }))
    }
    return send(mode, { pluginId, operationId }, timeoutMs)
  }

  return {
    native,
    listCatalog({ timeoutMs = 15000 } = {}) {
      return send('catalog', {}, timeoutMs)
    },
    openPluginsFolder({ timeoutMs = 15000 } = {}) {
      return send('open_folder', {}, timeoutMs)
    },
    installPlugin(pluginId, { timeoutMs = 35000 } = {}) {
      return send('install', { pluginId }, timeoutMs)
    },
    uninstallPlugin(pluginId, { removeLocalConfig = false, timeoutMs = 35000 } = {}) {
      return send('uninstall', { pluginId, removeLocalConfig: Boolean(removeLocalConfig) }, timeoutMs)
    },
    getOperationStatus(pluginId, operationId, { timeoutMs = 15000 } = {}) {
      return controlOperation('status', pluginId, operationId, timeoutMs)
    },
    pauseOperation(pluginId, operationId, { timeoutMs = 15000 } = {}) {
      return controlOperation('pause', pluginId, operationId, timeoutMs)
    },
    resumeOperation(pluginId, operationId, { timeoutMs = 15000 } = {}) {
      return controlOperation('resume', pluginId, operationId, timeoutMs)
    },
    cancelOperation(pluginId, operationId, { timeoutMs = 15000 } = {}) {
      return controlOperation('cancel', pluginId, operationId, timeoutMs)
    },
    dispose() {
      disposed = true
      if (native) unlisten(receive)
      for (const item of pending.values()) {
        cancel(item.timer)
        item.reject(Object.assign(new Error('页面已关闭'), { code: 'PLUGIN_OPERATION_FAILED' }))
      }
      pending.clear()
    }
  }
}

export function createBrowserExtensionPluginBridge() {
  const webview = typeof window !== 'undefined' ? window.chrome?.webview : null
  const isNativeAdmin = typeof window !== 'undefined'
    && window.location?.pathname === '/admin'
    && Boolean(webview?.postMessage)
  if (!isNativeAdmin) return createExtensionPluginBridge()
  return createExtensionPluginBridge({
    post: message => webview.postMessage(message),
    listen: handler => webview.addEventListener?.('message', handler),
    unlisten: handler => webview.removeEventListener?.('message', handler)
  })
}
