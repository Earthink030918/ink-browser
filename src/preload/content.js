'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { webFrame, ipcRenderer, contextBridge } = require('electron');

const FLASH_SHIM = require('./flash-shim');

/**
 * 页面侧 preload。
 *
 * 内部页面（ink://）→ 暴露受限的浏览器 API（设置、扩展、下载、加速诊断）
 * 普通网页      → ① document-start 注入 Flash 存在性伪装
 *                 ② 预连接加速白名单
 *                 ③ Ruffle 接管 Flash（优先走 polyfill，失败才 createPlayer）
 *
 * Ruffle 从本地 vendor 读取，wasm 走 ink:// 协议，全程不访问外部 CDN。
 */

const RUFFLE_ENTRY = path.join(__dirname, '..', 'renderer', 'vendor', 'ruffle', 'ruffle.js');
const isInternal = location.protocol === 'ink:';

/* ============ 内部页面 API ============ */

if (isInternal) {
  const on = (channel, cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  };

  contextBridge.exposeInMainWorld('inkInternal', {
    engines: () => ipcRenderer.invoke('app:engines'),
    info: () => ipcRenderer.invoke('app:info'),
    settings: {
      get: () => ipcRenderer.invoke('settings:get'),
      patch: (p) => ipcRenderer.invoke('settings:patch', p),
      reset: () => ipcRenderer.invoke('settings:reset'),
      chooseDownloadDir: () => ipcRenderer.invoke('settings:choose-download-dir'),
      networkStats: () => ipcRenderer.invoke('settings:network-stats')
    },
    downloads: {
      list: () => ipcRenderer.invoke('downloads:list'),
      pause: (id) => ipcRenderer.send('downloads:pause', { id }),
      resume: (id) => ipcRenderer.send('downloads:resume', { id }),
      cancel: (id) => ipcRenderer.send('downloads:cancel', { id }),
      open: (id) => ipcRenderer.send('downloads:open', { id }),
      reveal: (id) => ipcRenderer.send('downloads:reveal', { id }),
      clear: () => ipcRenderer.send('downloads:clear'),
      openFolder: () => ipcRenderer.send('downloads:open-folder')
    },
    ext: {
      list: () => ipcRenderer.invoke('ext:list'),
      installFile: () => ipcRenderer.invoke('ext:install-file'),
      installUnpacked: () => ipcRenderer.invoke('ext:install-unpacked'),
      toggle: (id, enabled) => ipcRenderer.invoke('ext:toggle', { id, enabled }),
      remove: (id) => ipcRenderer.invoke('ext:remove', { id }),
      openStore: (store) => ipcRenderer.send('ext:open-store', { store })
    },
    app: {
      openSwf: () => ipcRenderer.invoke('app:open-swf'),
      openExternal: (url) => ipcRenderer.send('app:open-external', { url }),
      clearData: () => ipcRenderer.invoke('app:clear-data'),
      memory: () => ipcRenderer.invoke('app:memory')
    },
    navigate: (input) => ipcRenderer.send('tab:navigate', { input }),
    onSettings: (cb) => on('settings:changed', cb),
    onDownloads: (cb) => on('downloads:updated', cb),
    onExtensions: (cb) => on('ext:changed', cb)
  });
}

/* ============ 普通网页 ============ */

if (!isInternal) {
  let flashConfig = null;
  const getFlashConfig = () => {
    if (flashConfig) return flashConfig;
    try {
      flashConfig = ipcRenderer.sendSync('ink:ruffle-config') || {};
    } catch {
      flashConfig = {};
    }
    return flashConfig;
  };

  /* ---- 1. 最早时机：伪装 Flash 存在性 ---- */
  if (getFlashConfig().stealth !== false) {
    try {
      webFrame.executeJavaScript(FLASH_SHIM);
    } catch (err) {
      console.warn('[ink] flash shim failed:', err.message);
    }
  }

  let ruffleReady = null;

  function flashElements() {
    const nodes = [];
    for (const el of document.querySelectorAll('object,embed')) {
      const type = (el.getAttribute('type') || '').toLowerCase();
      const src = el.getAttribute('data') || el.getAttribute('src') || '';
      if (type.includes('shockwave') || type.includes('flash') || /\.swf(\?|$)/i.test(src)) {
        nodes.push(el);
      }
    }
    return nodes;
  }

  function elementUrl(el) {
    const raw = el.getAttribute('data') || el.getAttribute('src') || '';
    try {
      return new URL(raw, location.href).toString();
    } catch {
      return raw;
    }
  }

  function sizeOf(el) {
    const rect = el.getBoundingClientRect();
    const w = parseInt(el.getAttribute('width'), 10) || Math.round(rect.width) || 640;
    const h = parseInt(el.getAttribute('height'), 10) || Math.round(rect.height) || 480;
    return { w, h };
  }

  async function ensureRuffle() {
    if (ruffleReady) return ruffleReady;
    ruffleReady = (async () => {
      if (!fs.existsSync(RUFFLE_ENTRY)) throw new Error('Ruffle 未安装（缺少 vendor/ruffle/ruffle.js）');
      const cfg = getFlashConfig();
      const code = fs.readFileSync(RUFFLE_ENTRY, 'utf8');

      const options = {
        publicPath: 'ink://player/vendor/ruffle/',
        autoplay: 'on',
        unmuteOverlay: 'hidden',
        splashScreen: false,
        letterbox: 'on',
        scale: 'showAll',
        quality: 'high',
        // 让 Ruffle 尽量按 Flash 的语义行事：这直接影响 Capabilities /
        // isPlaying / wmode 这类可被游戏探测到的行为差异
        favorFlash: true,
        wmode: cfg.wmode || 'opaque',
        allowScriptAccess: true,
        allowNetworking: cfg.allowNetworking || 'all',
        openUrlMode: 'allow',
        // http 站点的资源不要被强升 https，否则老资源 404
        upgradeToHttps: false,
        warnOnUnsupportedContent: false,
        contextMenu: 'on',
        logLevel: 'error'
      };
      // 帧率：不写会让 Ruffle 按屏幕刷新率推进逻辑（高刷屏直接双倍速）
      if (cfg.frameRate && cfg.frameRate > 0) options.frameRate = cfg.frameRate;

      await webFrame.executeJavaScript(`
        window.RufflePlayer = window.RufflePlayer || {};
        window.RufflePlayer.config = Object.assign(${JSON.stringify(options)}, window.RufflePlayer.config || {});
      `);
      await webFrame.executeJavaScript(code);
      const ok = await webFrame.executeJavaScript('!!(window.RufflePlayer && window.RufflePlayer.newest)');
      if (!ok) throw new Error('Ruffle 加载失败');
      return true;
    })();
    return ruffleReady;
  }

  /** 兜底路径：polyfill 没接管时自己换元素 */
  async function fallbackPlayer(el, url, w, h) {
    const id = 'ink-ruffle-' + Math.random().toString(36).slice(2, 9);
    const host = document.createElement('div');
    host.id = id;
    host.style.cssText = `width:${w}px;height:${h}px;max-width:100%;display:block;position:relative;background:#000`;
    el.replaceWith(host);

    await webFrame.executeJavaScript(`
      (function(){
        const host = document.getElementById(${JSON.stringify(id)});
        if (!host) return;
        try {
          const player = window.RufflePlayer.newest().createPlayer();
          player.style.width = '100%';
          player.style.height = '100%';
          host.appendChild(player);
          player.load({ url: ${JSON.stringify(url)} });
        } catch (e) {
          host.textContent = 'Ruffle 播放失败：' + e.message;
          host.style.cssText += ';color:#fff;font:13px system-ui;padding:12px';
        }
      })();
    `);
  }

  const handled = new WeakSet();

  async function mount(el) {
    if (handled.has(el)) return;
    handled.add(el);

    const url = elementUrl(el);
    if (!url) return;
    const { w, h } = sizeOf(el);

    // 先把元素规整成标准 flash embed，polyfill 才认
    if (!el.getAttribute('type')) el.setAttribute('type', 'application/x-shockwave-flash');
    if (!el.getAttribute('width') && w) el.setAttribute('width', String(w));
    if (!el.getAttribute('height') && h) el.setAttribute('height', String(h));

    try {
      await ensureRuffle();
    } catch (err) {
      console.warn('[ink] ruffle unavailable:', err.message);
      return;
    }

    // 给 polyfill 一点时间接管；被替换掉说明成功
    const replaced = await new Promise((resolve) => {
      let ticks = 0;
      const timer = setInterval(() => {
        if (!el.isConnected || /^ruffle-/.test(el.tagName.toLowerCase())) {
          clearInterval(timer);
          resolve(true);
          return;
        }
        if (++ticks > 24) {
          clearInterval(timer);
          resolve(false);
        }
      }, 50);
    });

    if (!replaced) await fallbackPlayer(el, url, w, h);
  }

  function injectPreconnect() {
    let targets = [];
    try {
      targets = ipcRenderer.sendSync('ink:preconnect-targets') || [];
    } catch {
      targets = [];
    }
    for (const origin of targets) {
      const link = document.createElement('link');
      link.rel = 'preconnect';
      link.href = origin;
      link.crossOrigin = 'anonymous';
      (document.head || document.documentElement)?.appendChild(link);
    }
  }

  function scan() {
    for (const el of flashElements()) {
      mount(el).catch((err) => console.warn('[ink] ruffle mount failed:', err.message));
    }
  }

  function bootPage() {
    injectPreconnect();
    scan();

    let ticks = 0;
    const observer = new MutationObserver(() => {
      if (ticks++ > 80) return observer.disconnect();
      scan();
    });
    try {
      observer.observe(document.documentElement, { childList: true, subtree: true });
      setTimeout(() => observer.disconnect(), 20000);
    } catch {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootPage, { once: true });
  } else {
    bootPage();
  }
}
