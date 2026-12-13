'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { webFrame, ipcRenderer, contextBridge } = require('electron');

const FLASH_SHIM = require('./flash-shim');
const { buildPre: buildPerfGuard, buildPost: buildInputGuard } = require('./mole-guard');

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
    onDownloads: (cb) => on('downloads:update', cb),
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

  /* ---- 1. 最早时机：伪装 Flash 存在性 ----
     必须**同步**落在主世界，且早于页面任何内联脚本：官服入口页第一件事就是
     new SWFObject(...)/swfobject.embedSWF(...)，探测不到 Flash 就直接不插影片。
     webFrame.executeJavaScript 是投递任务，与页面 <script> 的先后不保证，
     所以优先走 contextBridge.executeInMainWorld（Electron 28+，同步求值）。 */
  if (getFlashConfig().stealth !== false) {
    let done = false;
    try {
      const cb = require('electron').contextBridge;
      if (cb && typeof cb.executeInMainWorld === 'function') {
        cb.executeInMainWorld({
          func: (src) => {
            (0, eval)(src);
          },
          args: [FLASH_SHIM]
        });
        done = true;
      }
    } catch (err) {
      console.warn('[ink] flash shim (sync) failed:', err.message);
    }
    if (!done) {
      try {
        webFrame.executeJavaScript(FLASH_SHIM);
      } catch (err) {
        console.warn('[ink] flash shim failed:', err.message);
      }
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
        logLevel: 'error',

        /* ---- 字体：跟随系统 ----
           Ruffle 两档设备字体渲染器：
             'embedded'（默认）—— 只认自带字体集。web 版拿不到系统字体，
                                未知字体名一律回退到无 CJK 字形的 Noto Sans，
                                SimSun / 宋体 / SimHei / Tahoma 全报
                                "Unknown device font"，中文整段消失。
             'canvas'        —— 把设备字体绘制交给浏览器 canvas，字体解析
                                走系统字体栈，未知字体名由系统 fallback 到
                                自带中文字体。零字体文件、零体积增长。
           所以「跟随系统」就等于 canvas 这一档，不是往里塞字体文件
           （实测无效：Ruffle 只按字体内部 family 名注册，URL 文件名不参与匹配）。 */
        deviceFontRenderer: cfg.deviceFontRenderer || 'canvas',

        /* ---- 后台继续跑 ----
           切标签时若走 pause，回来会一次性补帧并补跑积压 timer，游戏把积压
           逻辑全做一遍 → 一串时间戳跳变的数据包发出去 → 服务器判定时序错乱
           直接踢下线。'mainThread' 让后台用 Worker 按影片帧率继续 tick。
           取值只有 'none' | 'mainThread'，写错会静默回落成 none。 */
        backgroundExecutionMode: 'mainThread',

        /* ---- TCP 桥 ----
           Ruffle 的 web 版开不了原生 TCP，Socket 只能把字节流塞进
           WebSocket 由本地进程转发（见 main/socketbridge.js）。
           不配这一项，登录服 123.206.131.236:1863 的握手直接失败，
           表现就是「密码没错但登不上去、进不了场景」。 */
        socketProxy: Array.isArray(cfg.socketProxy) ? cfg.socketProxy : []
      };
      // 帧率：不写会让 Ruffle 按屏幕刷新率推进逻辑（高刷屏直接双倍速）
      if (cfg.frameRate && cfg.frameRate > 0) options.frameRate = cfg.frameRate;

      /* ---- 降载层（第一段）：必须早于 ruffle.js ----
         Ruffle 在创建播放器时读 window.devicePixelRatio 决定 canvas 后备
         缓冲大小，晚了就等于没装。这一段做三件事：
           1. 钳制 devicePixelRatio（渲染分辨率预算，消除高分屏超采样）
           2. 记忆化 measureText（砍掉 kerning 的 3N 次字体测量）
           3. 静音 log/info/debug（warn/error 全留）
         对应安卓 shell.html 的 0.2 / 0.3 / 0.5 三段。 */
      try {
        await webFrame.executeJavaScript(buildPerfGuard(cfg));
      } catch (err) {
        console.warn('[ink] perf guard (pre) failed:', err.message);
      }

      await webFrame.executeJavaScript(`
        window.RufflePlayer = window.RufflePlayer || {};
        window.RufflePlayer.config = Object.assign(${JSON.stringify(options)}, window.RufflePlayer.config || {});
      `);
      await webFrame.executeJavaScript(code);
      const ok = await webFrame.executeJavaScript('!!(window.RufflePlayer && window.RufflePlayer.newest)');
      if (!ok) throw new Error('Ruffle 加载失败');

      /* ---- 守卫层（第二段）：必须在 ruffle.js 之后 ----
         键盘守卫要包装 RufflePlayer 原型的 openVirtualKeyboard；
         纹理回收要等播放器元素出现。对应安卓 4.5 / 0.4 两段。 */
      try {
        await webFrame.executeJavaScript(buildInputGuard(cfg));
      } catch (err) {
        console.warn('[ink] guard install failed:', err.message);
      }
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

  /* 主进程内存看护 → 触发纹理回收（见 main.js 的 purge watchdog）。
     只在需要时执行，回收本身有 4 分钟冷却，不会成为负担。 */
  ipcRenderer.on('ink:purge-tex', (_e, minGapMs) => {
    const gap = Number(minGapMs) || 0;
    webFrame
      .executeJavaScript(`window.__inkPurgeTex && window.__inkPurgeTex(${gap})`)
      .catch(() => {});
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootPage, { once: true });
  } else {
    bootPage();
  }
}
