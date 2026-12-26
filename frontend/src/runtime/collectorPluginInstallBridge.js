// Fixed native actions for in-app collector plugin install, pause/resume/cancel and uninstall.
// Never sends paths, URLs or commands across the WebView bridge.
export const COLLECTOR_INSTALL_FAILURE_MESSAGES = Object.freeze({
  COLLECTOR_PACKAGE_NOT_FOUND: '本地安装目录下未找到采集插件安装包（不支持联网下载），请重新运行大屏安装程序勾选“展示＋本机采集”，或将采集插件包放入本地安装目录后重试。',
  COLLECTOR_INSTALL_INVALID_SOURCE: '本地采集插件安装包不完整或校验未通过，请使用完整的官方采集插件包。',
  COLLECTOR_INSTALL_CANCELLED: '已取消操作。',
  COLLECTOR_INSTALL_NOT_FOUND: '当前操作状态已结束，请刷新查看最新结果。',
  COLLECTOR_NOT_INSTALLED: '本机当前未安装采集插件。',
  COLLECTOR_UNINSTALL_FAILED: '采集插件卸载未完成，请检查权限与日志后重试。',
  COLLECTOR_INSTALL_FAILED: '采集插件安装未完成，请检查权限与日志后重试。',
  BUSY: '已有采集插件操作正在执行，请稍候。',
  AUTH_REQUIRED: '当前后台会话已失效，请重新解锁后台后再试。',
  PERMISSION_DENIED: '当前账户没有采集配置编辑权限。',
  DESKTOP_CONTROL_UNCONFIRMED: '本机桌面控制通道未就绪，请在大屏客户端中重试。',
  NON_NATIVE_CLIENT: '请在现场电脑的大屏客户端中执行安装或卸载操作。'
})

export function resolveCollectorInstallErrorMessage(code) {
  return typeof code === 'string' && Object.hasOwn(COLLECTOR_INSTALL_FAILURE_MESSAGES, code)
    ? COLLECTOR_INSTALL_FAILURE_MESSAGES[code]
    : COLLECTOR_INSTALL_FAILURE_MESSAGES.COLLECTOR_INSTALL_FAILED
}

function parseOperationStatus(data) {
  return {
    success: true,
    action: data.action === 'uninstall' ? 'uninstall' : 'install',
    state: data.state,
    progress: typeof data.progress === 'number' ? Math.max(0, Math.min(100, Math.round(data.progress))) : 0,
    stage: typeof data.stage === 'string' ? data.stage : '',
    canPause: Boolean(data.canPause),
    canCancel: Boolean(data.canCancel),
    code: typeof data.code === 'string' ? data.code : null
  }
}

export function createCollectorPluginInstallBridge({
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
    if (data?.type !== 'collector_plugin_install_result' || !pending.has(data.requestId)) return
    const item = pending.get(data.requestId)
    pending.delete(data.requestId)
    cancel(item.timer)
    if (data.success === true) {
      if (['status', 'pause', 'resume', 'cancel'].includes(item.mode)) {
        item.resolve(parseOperationStatus(data))
      } else if (data.accepted === true && typeof data.operationId === 'string' && /^[a-f0-9]{32}$/.test(data.operationId)) {
        item.resolve({ success: true, accepted: true, operationId: data.operationId })
      } else {
        item.reject(Object.assign(new Error(COLLECTOR_INSTALL_FAILURE_MESSAGES.COLLECTOR_INSTALL_FAILED), { code: 'COLLECTOR_INSTALL_FAILED' }))
      }
    } else {
      const code = typeof data.code === 'string' && Object.hasOwn(COLLECTOR_INSTALL_FAILURE_MESSAGES, data.code)
        ? data.code : 'COLLECTOR_INSTALL_FAILED'
      item.reject(Object.assign(new Error(COLLECTOR_INSTALL_FAILURE_MESSAGES[code]), { code }))
    }
  }

  if (native) listen(receive)

  function send(mode, extra = {}, timeoutMs = 35000) {
    if (disposed) return Promise.reject(Object.assign(new Error('页面已关闭'), { code: 'COLLECTOR_INSTALL_FAILED' }))
    if (!native) {
      return Promise.reject(Object.assign(
        new Error(COLLECTOR_INSTALL_FAILURE_MESSAGES.NON_NATIVE_CLIENT),
        { code: 'NON_NATIVE_CLIENT' }
      ))
    }
    const requestId = `ci-${prefix}-${++sequence}`
    return new Promise((resolve, reject) => {
      const timer = later(() => {
        pending.delete(requestId)
        reject(Object.assign(new Error('操作状态响应超时，请稍后重试。'), { code: 'COLLECTOR_INSTALL_FAILED' }))
      }, timeoutMs)
      pending.set(requestId, { mode, resolve, reject, timer })
      try {
        post({ type: 'collector_plugin_install_action', mode, requestId, ...extra })
      } catch {
        pending.delete(requestId)
        cancel(timer)
        reject(Object.assign(
          new Error(COLLECTOR_INSTALL_FAILURE_MESSAGES.DESKTOP_CONTROL_UNCONFIRMED),
          { code: 'DESKTOP_CONTROL_UNCONFIRMED' }
        ))
      }
    })
  }

  function controlOperation(mode, operationId, timeoutMs = 15000) {
    if (!/^[a-f0-9]{32}$/.test(String(operationId || ''))) {
      return Promise.reject(Object.assign(new Error(COLLECTOR_INSTALL_FAILURE_MESSAGES.COLLECTOR_INSTALL_NOT_FOUND), { code: 'COLLECTOR_INSTALL_NOT_FOUND' }))
    }
    return send(mode, { operationId }, timeoutMs)
  }

  return {
    native,
    requestInstall({ timeoutMs = 35000 } = {}) {
      return send('start', {}, timeoutMs)
    },
    requestUninstall({ timeoutMs = 35000 } = {}) {
      return send('uninstall', {}, timeoutMs)
    },
    getInstallStatus(operationId, { timeoutMs = 15000 } = {}) {
      return controlOperation('status', operationId, timeoutMs)
    },
    pauseInstall(operationId, { timeoutMs = 15000 } = {}) {
      return controlOperation('pause', operationId, timeoutMs)
    },
    resumeInstall(operationId, { timeoutMs = 15000 } = {}) {
      return controlOperation('resume', operationId, timeoutMs)
    },
    cancelInstall(operationId, { timeoutMs = 15000 } = {}) {
      return controlOperation('cancel', operationId, timeoutMs)
    },
    dispose() {
      disposed = true
      if (native) unlisten(receive)
      for (const item of pending.values()) {
        cancel(item.timer)
        item.reject(Object.assign(new Error('页面已关闭'), { code: 'COLLECTOR_INSTALL_FAILED' }))
      }
      pending.clear()
    }
  }
}

export function createBrowserCollectorPluginInstallBridge() {
  const webview = typeof window !== 'undefined' ? window.chrome?.webview : null
  const isNativeAdmin = typeof window !== 'undefined'
    && window.location?.pathname === '/admin'
    && Boolean(webview?.postMessage)
  if (!isNativeAdmin) return createCollectorPluginInstallBridge()
  return createCollectorPluginInstallBridge({
    post: message => webview.postMessage(message),
    listen: handler => webview.addEventListener?.('message', handler),
    unlisten: handler => webview.removeEventListener?.('message', handler)
  })
}
