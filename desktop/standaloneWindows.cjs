'use strict';
/**
 * Loopback HTTP handlers and native WebView2 standalone dialog orchestrator
 * for the Rust desktop launcher (Deployment & Connection + Offline Activation).
 *
 * Reuses `desktop/assets/deployment.html`, `desktop/assets/deployment.js`,
 * `desktop/assets/startup.html`, and `desktop/activation.cjs` verbatim without
 * requiring Electron.
 */
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { deploymentFile, resolveDeployment, saveDeployment } = require('./deployment.cjs');
const { probeCollectorConnection } = require('./connectionHealth.cjs');
const { createActivationClient } = require('./activation.cjs');

function isLoopbackAddress(address = '') {
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function readJsonBody(request, maxBytes = 64 * 1024) {
    return new Promise((resolve, reject) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', chunk => {
            body += chunk;
            if (body.length > maxBytes) {
                reject(new Error('请求体过大'));
                request.destroy();
            }
        });
        request.on('end', () => {
            try { resolve(body ? JSON.parse(body) : {}); }
            catch { reject(new Error('请求 JSON 格式无效')); }
        });
        request.on('error', reject);
    });
}

function sendStandalonePipeCommand(windowKey, command, timeout = 1200) {
    const pipePath = `\\\\.\\pipe\\HeatTreatmentStandalone_${windowKey}`;
    return new Promise(resolve => {
        let settled = false;
        const finish = value => { if (!settled) { settled = true; resolve(value); } };
        let socket;
        try { socket = net.createConnection(pipePath); }
        catch { finish(false); return; }
        const timer = setTimeout(() => { try { socket.destroy(); } catch {} finish(false); }, timeout);
        socket.once('connect', () => socket.end(`${command}\n`, 'utf8', () => { clearTimeout(timer); finish(true); }));
        socket.once('error', () => { clearTimeout(timer); finish(false); });
        socket.once('close', () => { clearTimeout(timer); finish(false); });
    });
}

function createStandaloneWindowsController({
    userDataDir,
    isPackaged,
    desktopAssetsDir,
    emitHost,
    launchStandaloneWindow
}) {
    const deploymentUiToken = crypto.randomBytes(24).toString('hex');
    const activationUiToken = crypto.randomBytes(24).toString('hex');
    let activeActivation = null;

    function handleRequest(request, response, parsedUrl) {
        const pathname = parsedUrl.pathname;
        if (pathname.startsWith('/deployment/')) {
            return handleDeploymentRequest(request, response, parsedUrl);
        }
        if (pathname.startsWith('/activation/')) {
            return handleActivationRequest(request, response, parsedUrl);
        }
        return false;
    }

    function reject(response, status, error) {
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end(JSON.stringify({ success: false, error }));
    }

    function sendJson(response, status, payload) {
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end(JSON.stringify(payload));
    }

    function handleDeploymentRequest(request, response, parsedUrl) {
        const pathname = parsedUrl.pathname;
        if (!isLoopbackAddress(request.socket.remoteAddress)) {
            reject(response, 403, '拒绝访问');
            return true;
        }
        const supplied = parsedUrl.searchParams.get('token') || String(request.headers['x-deployment-token'] || '');
        if (supplied !== deploymentUiToken) {
            reject(response, 403, '无效的窗口令牌');
            return true;
        }
        const assetsDir = desktopAssetsDir();
        if (request.method === 'GET' && pathname === '/deployment/index.html') {
            let html = fs.readFileSync(path.join(assetsDir, 'deployment.html'), 'utf8');
            html = html.replace(
                "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'",
                "default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'"
            );
            const tokenParam = encodeURIComponent(deploymentUiToken);
            html = html.replace(
                '<script src="./deployment.js"></script>',
                `<script src="./bridge.js?token=${tokenParam}"></script>\n  <script src="./deployment.js?token=${tokenParam}"></script>`
            );
            response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            response.end(html);
            return true;
        }
        if (request.method === 'GET' && pathname === '/deployment/deployment.js') {
            response.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
            response.end(fs.readFileSync(path.join(assetsDir, 'deployment.js'), 'utf8'));
            return true;
        }
        if (request.method === 'GET' && pathname === '/deployment/bridge.js') {
            const bridge = `'use strict';
(function () {
  const token = new URLSearchParams(window.location.search).get('token') || '';
  const postJson = async (url, payload) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-deployment-token': token },
      body: JSON.stringify(payload || {})
    });
    return await res.json();
  };
  window.deployment = {
    load: async () => {
      const res = await fetch('/deployment/api/load', { headers: { 'x-deployment-token': token } });
      return await res.json();
    },
    probe: value => postJson('/deployment/api/probe', value),
    save: value => postJson('/deployment/api/save', value)
  };
})();
`;
            response.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
            response.end(bridge);
            return true;
        }
        if (request.method === 'GET' && pathname === '/deployment/api/load') {
            try {
                const config = resolveDeployment(userDataDir, { packaged: isPackaged });
                sendJson(response, 200, { config });
            } catch (error) {
                sendJson(response, 200, { config: { mode: 'client', backendOrigin: 'http://127.0.0.1:3001' }, error: error.message });
            }
            return true;
        }
        if (request.method === 'POST' && pathname === '/deployment/api/probe') {
            readJsonBody(request).then(raw => probeCollectorConnection(raw)).then(result => {
                sendJson(response, 200, result);
            }).catch(() => {
                sendJson(response, 200, {
                    state: 'invalid',
                    checkedAt: Date.now(),
                    transport: '地址格式无效',
                    collection: '未检测',
                    display: null,
                    message: '请填写完整的 http:// 或 https:// 服务地址和端口，不含账号、路径或查询参数。'
                });
            });
            return true;
        }
        if (request.method === 'POST' && pathname === '/deployment/api/save') {
            readJsonBody(request).then(async raw => {
                await saveDeployment(deploymentFile(userDataDir), raw);
                sendJson(response, 200, { success: true });
                setTimeout(() => emitHost({ type: 'relaunch' }), 150);
            }).catch(error => {
                sendJson(response, 200, { success: false, error: error.message });
            });
            return true;
        }
        return false;
    }

    function handleActivationRequest(request, response, parsedUrl) {
        const pathname = parsedUrl.pathname;
        if (!isLoopbackAddress(request.socket.remoteAddress)) {
            reject(response, 403, '拒绝访问');
            return true;
        }
        const supplied = parsedUrl.searchParams.get('token') || String(request.headers['x-activation-token'] || '');
        if (supplied !== activationUiToken) {
            reject(response, 403, '无效的激活令牌');
            return true;
        }
        const assetsDir = desktopAssetsDir();
        if (request.method === 'GET' && pathname === '/activation/icon.png') {
            const iconFile = path.join(assetsDir, 'icon.png');
            if (!fs.existsSync(iconFile)) { response.writeHead(404); response.end(); return true; }
            response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
            response.end(fs.readFileSync(iconFile));
            return true;
        }
        if (request.method === 'GET' && pathname === '/activation/index.html') {
            let html = fs.readFileSync(path.join(assetsDir, 'startup.html'), 'utf8');
            const tokenParam = encodeURIComponent(activationUiToken);
            html = html.replace('./icon.png', `./icon.png?token=${tokenParam}`);
            html = html.replace(
                '</body>',
                `<script src="./bridge.js?token=${tokenParam}"></script>\n</body>`
            );
            response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            response.end(html);
            return true;
        }
        if (request.method === 'GET' && pathname === '/activation/bridge.js') {
            const bridge = `'use strict';
(function () {
  const token = new URLSearchParams(window.location.search).get('token') || '';
  const api = async (url, method, body) => {
    const res = await fetch(url, {
      method: method || 'GET',
      headers: Object.assign({ 'x-activation-token': token }, body ? { 'content-type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined
    });
    return await res.json();
  };
  window.startupActivation = {
    copyFingerprint: async () => {
      try {
        const status = await api('/activation/api/status', 'GET');
        if (!status.machineId) return { success: false, error: '暂时无法读取指纹，请重试' };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(status.machineId);
        } else {
          const input = document.getElementById('fingerprint');
          if (input) { input.select(); document.execCommand('copy'); }
        }
        return { success: true };
      } catch (err) {
        return { success: false, error: err && err.message ? err.message : '复制失败，请手动选中复制' };
      }
    },
    activate: code => api('/activation/api/activate', 'POST', { code })
  };
  document.querySelectorAll('[data-action="exit"]').forEach(btn => {
    btn.addEventListener('click', ev => {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      api('/activation/api/exit', 'POST', {}).finally(() => window.close());
    }, true);
  });
  api('/activation/api/status', 'GET').then(status => {
    window.updateStartup && window.updateStartup({
      status: 'running',
      title: '等待软件激活',
      detail: '复制本机指纹给厂商，粘贴返回的激活码后点击“激活并继续”'
    });
    window.showActivation && window.showActivation(status);
  }).catch(() => {});
})();
`;
            response.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
            response.end(bridge);
            return true;
        }
        if (request.method === 'GET' && pathname === '/activation/api/status') {
            if (!activeActivation) { sendJson(response, 409, { success: false, error: '当前未处于激活流程' }); return true; }
            activeActivation.client.status()
                .then(status => sendJson(response, 200, status))
                .catch(error => sendJson(response, 200, { success: false, error: error.message }));
            return true;
        }
        if (request.method === 'POST' && pathname === '/activation/api/activate') {
            if (!activeActivation) { sendJson(response, 409, { success: false, error: '当前未处于激活流程' }); return true; }
            readJsonBody(request).then(async body => {
                const res = await activeActivation.activate(String(body?.code || ''));
                sendJson(response, 200, res);
            }).catch(error => sendJson(response, 200, { success: false, error: error.message }));
            return true;
        }
        if (request.method === 'POST' && pathname === '/activation/api/exit') {
            sendJson(response, 200, { success: true });
            if (activeActivation) activeActivation.cancel(new Error('用户取消了软件激活'));
            return true;
        }
        return false;
    }

    async function runStandaloneActivation({ origin, controlOrigin, onWaiting }) {
        const client = createActivationClient(origin);
        let initial;
        for (let attempt = 0; attempt < 3; attempt += 1) {
            try { initial = await client.status(); break; }
            catch (error) {
                if (!error.retryable || attempt === 2) throw error;
                await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
            }
        }
        if (!initial.required) return;
        onWaiting?.();

        let busy = false;
        let pollTimer = null;
        let watching = true;
        let settled = false;
        let resolveDone, rejectDone;
        const completed = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
        const finishOk = () => { if (!settled) { settled = true; resolveDone(); } };
        const finishErr = err => { if (!settled) { settled = true; rejectDone(err); } };

        activeActivation = {
            client,
            activate: async code => {
                if (busy) return { success: false, error: '正在激活' };
                busy = true;
                try {
                    const result = await client.activate(code);
                    if ((!result.valid && result.required !== false) || (await client.status()).required) {
                        throw new Error('激活状态未确认，请重试');
                    }
                    setImmediate(finishOk);
                    return { success: true };
                } finally { busy = false; }
            },
            cancel: err => finishErr(err)
        };

        const url = `${controlOrigin}/activation/index.html?token=${encodeURIComponent(activationUiToken)}`;
        const child = launchStandaloneWindow({
            windowKey: 'activation',
            title: '热处理数字孪生大屏 - 软件激活',
            width: 720,
            height: 590,
            url,
            onExit: () => {
                if (!settled) finishErr(new Error('激活窗口已关闭，程序未激活'));
            }
        });

        const watch = async () => {
            try {
                if (!(await client.status()).required && watching) { finishOk(); return; }
            } catch { /* preserve user input during transient backend recovery */ }
            if (watching) pollTimer = setTimeout(watch, 2000);
        };
        pollTimer = setTimeout(watch, 2000);

        try {
            await completed;
        } finally {
            watching = false;
            clearTimeout(pollTimer);
            activeActivation = null;
            await sendStandalonePipeCommand('activation', 'close').catch(() => {});
            if (child && child.exitCode === null && !child.killed) {
                try { child.kill(); } catch {}
            }
        }
    }

    return {
        deploymentUiToken,
        activationUiToken,
        handleRequest,
        runStandaloneActivation
    };
}

module.exports = { createStandaloneWindowsController, sendStandalonePipeCommand };
