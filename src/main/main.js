'use strict';

// 启动探针：打包后如果启动即退出，先看这个文件有没有写出来
try {
  const os = require('node:os');
  require('node:fs').appendFileSync(
    require('node:path').join(os.tmpdir(), 'ink-boot.log'),
    `[${new Date().toISOString()}] boot argv=${process.argv.join(' ')}\n`
  );
} catch {}

const path = require('node:path');
const fs = require('node:fs');
const {
  app,
  BrowserWindow,
  Menu,
  ipcMain,
  dialog,
  session,
  protocol,
  shell,
  nativeTheme
} = require('electron');

const { Settings } = require('./settings');
const { NetworkAccelerator, applyCommandLineSwitches } = require('./network');
const { DownloadManager } = require('./downloads');
const { ExtensionManager } = require('./extensions');
const { Shell, CHROME_H } = require('./shell');
const { engineList } = require('./search');
const { SocketBridge } = require('./socketbridge');

const RENDERER = path.join(__dirname, '..', 'renderer');

/* ---------- 必须在 app ready 之前完成的事 ---------- */

const settings = new Settings();
applyCommandLineSwitches(settings.get('acceleration.level'));

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('enable-features', 'VaapiVideoDecoder');

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'ink',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      allowServiceWorkers: false,
      stream: true
    }
  }
]);

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

/* ---------- 运行时状态 ---------- */

const shells = new Set();
let activeShell = null;
let ses = null;
let accelerator = null;
let downloads = null;
let extensions = null;
let bridge = null;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm'
};

function safeJoin(base, rel) {
  const target = path.normalize(path.join(base, rel));
  if (!target.startsWith(path.normalize(base))) return null;
  return target;
}

function registerInkProtocol() {
  ses.protocol.handle('ink', async (request) => {
    const url = new URL(request.url);
    const host = url.hostname;

    // 本地 SWF 直出：播放器页面用 ink://player/swf?path=... 同源拉取，避免 file:// 跨源限制
    if (host === 'player' && url.pathname === '/swf') {
      const p = url.searchParams.get('path') || '';
      if (!p || !/\.swf$/i.test(p)) return new Response('Bad request', { status: 400 });
      try {
        const buf = fs.readFileSync(p);
        return new Response(new Uint8Array(buf), {
          headers: {
            'content-type': 'application/x-shockwave-flash',
            'cache-control': 'no-store',
            'access-control-allow-origin': '*'
          }
        });
      } catch (err) {
        return new Response('Cannot read file: ' + err.message, { status: 404 });
      }
    }

    let rel = decodeURIComponent(url.pathname || '/');
    if (rel === '/' || rel === '') rel = '/index.html';

    let base;
    if (rel.startsWith('/vendor/')) {
      base = path.join(RENDERER, 'vendor');
      rel = rel.slice('/vendor'.length);
    } else if (['newtab', 'settings', 'player', 'chrome'].includes(host)) {
      base = path.join(RENDERER, host);
    } else {
      return new Response('Not found', { status: 404 });
    }

    const file = safeJoin(base, rel);
    if (!file || !fs.existsSync(file)) return new Response('Not found', { status: 404 });

    // 自己读文件并显式给 MIME：net.fetch 对 file:// 的类型推断不可靠，
    // wasm 拿不到 application/wasm 时 WebAssembly.instantiateStreaming 会直接失败。
    try {
      if (fs.statSync(file).isDirectory()) return new Response('Not found', { status: 404 });
      const data = fs.readFileSync(file);
      const ext = path.extname(file).toLowerCase();
      return new Response(new Uint8Array(data), {
        headers: {
          'content-type': MIME[ext] || 'application/octet-stream',
          'cache-control': 'no-cache',
          'access-control-allow-origin': '*'
        }
      });
    } catch (err) {
      return new Response('Read error: ' + err.message, { status: 500 });
    }
  });
}

/* ---------- 窗口 ---------- */

function createShell({ bounds, initialTab = true } = {}) {
  const sh = new Shell(
    {
      settings,
      accelerator,
      downloads,
      extensions,
      ses,
      hooks: { newWindow: () => createShell(), openSwf: () => openLocalSwf() }
    },
    { bounds, initialTab }
  );
  shells.add(sh);
  activeShell = sh;
  sh.win.on('focus', () => {
    activeShell = sh;
  });
  sh.win.on('closed', () => {
    shells.delete(sh);
    if (activeShell === sh) activeShell = Array.from(shells).pop() || null;
  });
  return sh;
}

function eachWindow(fn) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) fn(win);
  }
}

function broadcast(channel, payload) {
  eachWindow((win) => win.webContents.send(channel, payload));
}

/* ---------- 菜单 / 快捷键 ---------- */

/**
 * 无边框窗口在 Windows 上仍会把应用菜单画进客户区，所以这里直接不挂菜单，
 * 快捷键全部由 Shell.bindShortcuts 接管（见 shell.js）。
 * macOS 需要一个最小应用菜单，否则连 Cmd+Q 都没有。
 */
function installMenu() {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      { role: 'windowMenu' }
    ])
  );
}

/* ---------- 本地 SWF ---------- */

async function openLocalSwf(filePath) {
  let target = filePath;
  if (!target) {
    const res = await dialog.showOpenDialog(activeShell?.win, {
      title: '打开 Flash 文件',
      properties: ['openFile'],
      filters: [{ name: 'Flash 影片', extensions: ['swf', 'spl'] }]
    });
    if (res.canceled || !res.filePaths.length) return;
    target = res.filePaths[0];
  }
  const url = `ink://player/?file=${encodeURIComponent(target)}&name=${encodeURIComponent(path.basename(target))}`;
  activeShell?.openTab(url);
}

/* ---------- IPC ---------- */

function currentShell(event) {
  const win = BrowserWindow.fromWebContents(event.sender);
  for (const sh of shells) if (sh.win === win) return sh;
  return activeShell;
}

function registerIpc() {
  // 页面 preload 同步取预连接目标
  ipcMain.on('ink:preconnect-targets', (e) => {
    e.returnValue = accelerator ? accelerator.preconnectTargets() : [];
  });

  // 页面 preload 同步取 Ruffle 运行参数（帧率按站点决定）
  ipcMain.on('ink:ruffle-config', (e) => {
    let url = '';
    try {
      url = (e.senderFrame && e.senderFrame.url) || e.sender.getURL() || '';
    } catch {}
    const isMole = /(^|\.)mole|61\.com|61player|kuro-smc/i.test(url);
    const configured = Number(settings.get('flash.frameRate')) || 0;
    const useBridge = settings.get('flash.socketBridge') !== false && Boolean(bridge && bridge.port);
    e.returnValue = {
      stealth: settings.get('flash.stealth') !== false,
      // 摩尔庄园的 SWF 是 24fps，显式声明可避免 Ruffle 按屏幕刷新率推逻辑
      frameRate: isMole ? 24 : configured,
      wmode: settings.get('flash.wmode') || 'opaque',
      allowNetworking: settings.get('flash.allowNetworking') || 'all',
      // 设备字体渲染器：canvas = 跟随系统字体（见 preload/content.js 的说明）
      deviceFontRenderer: settings.get('flash.deviceFontRenderer') || 'canvas',
      // 渲染分辨率预算（像素）：钳制 devicePixelRatio，砍掉高分屏超采样。
      // 0 = 关闭。移植自安卓 shell.html 0.2 段，见 preload/mole-guard.js。
      dprBudget: Number(settings.get('flash.dprBudget')) || 0,
      // 文本度量记忆化 / 静音 log·info·debug（安卓 0.5 与 1.1.4 段）
      textCache: settings.get('flash.textCache') !== false,
      consoleQuiet: settings.get('flash.consoleQuiet') !== false,
      // 纹理回收冷却时间（毫秒）
      purgeGapMs: Number(settings.get('flash.purgeGapMs')) || 240000,
      // TCP 桥条目：让 SWF 里的 Socket 能连到登录服 / 对局服
      socketProxy: useBridge ? bridge.entries() : []
    };
  });

  // 窗口
  ipcMain.on('win:minimize', (e) => BrowserWindow.fromWebContents(e.sender)?.minimize());
  ipcMain.on('win:maximize', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return;
    win.isMaximized() ? win.unmaximize() : win.maximize();
  });
  ipcMain.on('win:close', (e) => BrowserWindow.fromWebContents(e.sender)?.close());

  // 外壳状态
  ipcMain.handle('shell:state', (e) => {
    const sh = currentShell(e);
    return sh ? sh.stateSnapshot() : { tabs: [], activeId: null, nav: null, chromeHeight: CHROME_H };
  });
  ipcMain.handle('shell:bootstrap', (e) => {
    const sh = currentShell(e);
    return {
      settings: settings.all(),
      engines: engineList(),
      extensions: extensions.snapshot(),
      downloads: downloads.snapshot(),
      theme: extensions.activeTheme,
      state: sh ? sh.stateSnapshot() : null,
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch
    };
  });

  // 标签页
  ipcMain.on('tab:new', (e, { url } = {}) => currentShell(e)?.openTab(url || 'ink://newtab'));
  ipcMain.on('tab:close', (e, { id }) => currentShell(e)?.closeTab(id));
  ipcMain.on('tab:select', (e, { id }) => currentShell(e)?.selectTab(id));
  ipcMain.on('tab:reorder', (e, { id, index }) => currentShell(e)?.reorderTab(id, index));
  ipcMain.on('tab:navigate', (e, { input, id }) => currentShell(e)?.navigate(input, { tabId: id }));
  ipcMain.on('tab:back', (e) => currentShell(e)?.goBack());
  ipcMain.on('tab:forward', (e) => currentShell(e)?.goForward());
  ipcMain.on('tab:reload', (e) => currentShell(e)?.reload());
  ipcMain.on('tab:stop', (e) => currentShell(e)?.stop());
  ipcMain.on('tab:reset-zoom', (e) => currentShell(e)?.activeTab()?.view.webContents.setZoomFactor(1));
  ipcMain.on('tab:drag-state', (e, { dragging }) => currentShell(e)?.setDragState(dragging));

  // 标签拖出成新窗口
  ipcMain.on('tab:detach', (e, { id, x, y }) => {
    const sh = currentShell(e);
    if (!sh) return;
    const tab = sh.detachTab(id);
    if (!tab) return;
    const win = createShell({ bounds: { x: Math.round(x), y: Math.round(y), width: 1100, height: 760 }, initialTab: false });
    win.adoptTab(tab.view);
    win.win.focus();
  });

  ipcMain.on('window:new', () => createShell());

  // 弹层
  ipcMain.on('popover:open', (e, { type, anchor, size }) => {
    currentShell(e)?.openPopover(type, anchor, size || {});
  });
  ipcMain.on('popover:close', (e) => {
    for (const sh of shells) if (sh.popover && sh.popover.webContents === e.sender) sh.closePopover();
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w && w.getParentWindow()) w.close();
  });
  ipcMain.handle('popover:context', (e) => {
    const type = new URL(e.sender.getURL()).searchParams.get('type');
    const sh = activeShell;
    return {
      type,
      settings: settings.all(),
      engines: engineList(),
      downloads: downloads.snapshot(),
      extensions: extensions.snapshot(),
      theme: extensions.activeTheme
    };
  });

  // 设置
  ipcMain.handle('settings:get', () => settings.all());
  ipcMain.handle('settings:patch', (e, patch) => {
    const next = settings.patch(patch);
    if (patch?.acceleration) accelerator.warmAll();
    broadcast('settings:changed', next);
    return next;
  });
  ipcMain.handle('settings:reset', () => {
    const next = settings.reset();
    broadcast('settings:changed', next);
    return next;
  });
  ipcMain.handle('settings:choose-download-dir', async (e) => {
    const res = await dialog.showOpenDialog(currentShell(e)?.win, {
      title: '选择下载目录',
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths.length) return null;
    return settings.patch({ downloadDir: res.filePaths[0] }).downloadDir;
  });
  ipcMain.handle('settings:network-stats', () => accelerator.statsSnapshot());
  ipcMain.on('settings:open', (e, hash) => currentShell(e)?.openTab('ink://settings' + (hash ? '#' + hash : '')));

  // 下载
  ipcMain.handle('downloads:list', () => downloads.snapshot());
  ipcMain.on('downloads:pause', (e, { id }) => downloads.pause(id));
  ipcMain.on('downloads:resume', (e, { id }) => downloads.resume(id));
  ipcMain.on('downloads:cancel', (e, { id }) => downloads.cancel(id));
  ipcMain.on('downloads:open', (e, { id }) => downloads.open(id));
  ipcMain.on('downloads:reveal', (e, { id }) => downloads.reveal(id));
  ipcMain.on('downloads:remove', (e, { id }) => downloads.remove(id));
  ipcMain.on('downloads:clear', () => downloads.clearFinished());
  ipcMain.on('downloads:open-folder', () => shell.openPath(downloads.defaultDir()));

  // 扩展
  ipcMain.handle('ext:list', () => extensions.snapshot());
  ipcMain.handle('ext:install-file', async (e) => {
    const r = await extensions.pickAndInstall(currentShell(e)?.win);
    broadcast('ext:changed', extensions.snapshot());
    return r;
  });
  ipcMain.handle('ext:install-unpacked', async (e) => {
    const res = await dialog.showOpenDialog(currentShell(e)?.win, {
      title: '选择已解压的扩展目录',
      properties: ['openDirectory']
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, cancelled: true };
    const r = await extensions.installUnpacked(res.filePaths[0]);
    broadcast('ext:changed', extensions.snapshot());
    return r;
  });
  ipcMain.handle('ext:toggle', async (e, { id, enabled }) => {
    const snap = await extensions.setEnabled(id, enabled);
    broadcast('ext:changed', snap);
    return snap;
  });
  ipcMain.handle('ext:remove', async (e, { id }) => {
    const snap = await extensions.remove(id);
    broadcast('ext:changed', snap);
    return snap;
  });
  ipcMain.on('ext:open-store', (e, { store }) => {
    const url =
      store === 'firefox'
        ? 'https://addons.mozilla.org/zh-CN/firefox/extensions/'
        : 'https://chromewebstore.google.com/';
    currentShell(e)?.openTab(url);
  });

  // 其它
  ipcMain.handle('app:engines', () => engineList());
  ipcMain.handle('app:info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    chromium: process.versions.chrome,
    node: process.versions.node
  }));
  ipcMain.handle('app:open-swf', async (e) => {
    await openLocalSwf();
  });
  ipcMain.on('app:open-external', (e, { url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });
  ipcMain.handle('app:clear-data', async (e) => {
    const res = await dialog.showMessageBox(currentShell(e)?.win, {
      type: 'warning',
      buttons: ['取消', '清除'],
      defaultId: 0,
      cancelId: 0,
      title: '清除浏览数据',
      message: '将清除缓存、Cookie 与站点数据，扩展与设置会保留。'
    });
    if (res.response !== 1) return false;
    await ses.clearStorageData();
    await ses.clearCache();
    return true;
  });
  ipcMain.handle('app:memory', () => {
    const m = process.memoryUsage();
    const metrics = app.getAppMetrics();
    const total = metrics.reduce((sum, p) => sum + (p.memory?.workingSetSize || 0), 0);
    return { main: Math.round(m.rss / 1048576), processes: metrics.length, workingSetMB: Math.round(total / 1024) };
  });
  // Flash 网络桥状态（排障用：能看到隧道计数与白名单条目数）
  ipcMain.handle('app:bridge', () => ({
    enabled: settings.get('flash.socketBridge') !== false,
    running: Boolean(bridge && bridge.port),
    port: bridge ? bridge.port : 0,
    entries: bridge ? bridge.entries().length : 0,
    stats: bridge ? { ...bridge.stats } : null
  }));
}

/* ---------- 纹理回收看护 ---------- */

/**
 * 移植自安卓微端的「回收机制」的触发端。
 *
 * 安卓由 Java 侧轮询 GPU 显存闸位（getProcessMemoryInfo.summary.graphics）；
 * 桌面这里没有等价的、无副作用的口径，退一步用渲染进程的
 * workingSetSize —— 它包含 GPU 侧映射，涨到阈值时说明画面长跑的
 * 纹理一直在堆。只对**当前可见的游戏标签**、且只发信号，真正的重建
 * 由页面里的 __inkPurgeTex() 做（带 4 分钟冷却，绝不连发）。
 *
 * 刻意不碰任何渲染/GPU 开关：这里只读指标、只发一个 IPC。
 */
function startPurgeWatchdog() {
  const timer = setInterval(() => {
    if (settings.get('flash.texPurge') === false) return;
    const limit = Number(settings.get('flash.purgeThresholdMB')) || 900;

    const targets = new Map(); // pid -> webContents
    for (const sh of shells) {
      if (!sh.win || sh.win.isDestroyed() || !sh.win.isVisible()) continue;
      for (const t of sh.tabs) {
        if (t.id !== sh.activeId || !t.view) continue;
        try {
          const wc = t.view.webContents;
          if (!wc || wc.isDestroyed()) continue;
          if (!sh.isGameUrl(t.url)) continue;
          targets.set(wc.getOSProcessId(), wc);
        } catch {}
      }
    }
    if (!targets.size) return;

    let metrics;
    try {
      metrics = app.getAppMetrics();
    } catch {
      return;
    }
    for (const m of metrics) {
      const wc = targets.get(m.pid);
      if (!wc) continue;
      const mb = Math.round((m.memory?.workingSetSize || 0) / 1024);
      if (mb >= limit) {
        const gap = Number(settings.get('flash.purgeGapMs')) || 240000;
        console.log(`[purge] 游戏页占用 ${mb}MB ≥ ${limit}MB，通知页面回收纹理（冷却 ${Math.round(gap / 1000)}s）`);
        try {
          wc.send('ink:purge-tex', gap);
        } catch {}
      }
    }
  }, 60_000);
  if (typeof timer.unref === 'function') timer.unref();
}

/* ---------- 启动 ---------- */

app.on('second-instance', () => {
  if (activeShell) {
    if (activeShell.win.isMinimized()) activeShell.win.restore();
    activeShell.win.focus();
  }
});

app.whenReady().then(async () => {
  app.setAppUserModelId('moe.ink.browser');
  nativeTheme.themeSource = settings.get('theme') || 'system';

  ses = session.fromPartition('persist:ink');
  ses.setSpellCheckerEnabled(false);

  // 去掉 UA 里的 Electron 标记，避免站点识别为"非浏览器"
  const ua = ses
    .getUserAgent()
    .replace(/\sElectron\/[\d.]+/g, '')
    .replace(new RegExp(`\\s${app.getName()}\\/[\\d.]+`, 'g'), '');
  ses.setUserAgent(ua);

  registerInkProtocol();

  accelerator = new NetworkAccelerator(settings, ses);
  downloads = new DownloadManager(ses, settings, (snap) => broadcast('downloads:update', snap));
  downloads.attach();
  extensions = new ExtensionManager(settings, ses, (snap) => broadcast('ext:changed', snap));
  await extensions.loadAll();

  /* TCP ↔ WebSocket 桥。Ruffle 的 web 版不能开原生 TCP，SWF 里的 Socket
     只能经这一层转发；没有它，登录服（123.206.131.236:1863）握手必失败。
     只绑 127.0.0.1、只转发白名单 host:port，页面拿不到通用中继能力。 */
  if (settings.get('flash.socketBridge') !== false) {
    bridge = new SocketBridge({ onLog: (m) => console.log('[bridge]', m) });
    try {
      await bridge.start();
    } catch (err) {
      console.error('[bridge] 启动失败，Flash 网络功能将不可用:', err.message);
      bridge = null;
    }
  }

  // 白名单域名的 CSP 放宽：让 Ruffle 能加载本地 wasm（仅限加速白名单，其它站点不动）
  ses.webRequest.onHeadersReceived((details, callback) => {
    const relax = accelerator.isWhitelisted(details.url);
    if (!relax) return callback({ responseHeaders: details.responseHeaders });
    const headers = { ...details.responseHeaders };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-security-policy') delete headers[key];
    }
    callback({ responseHeaders: headers });
  });

  registerIpc();
  installMenu();
  startPurgeWatchdog();

  settings.onChange((next) => {
    if (next.theme) nativeTheme.themeSource = next.theme;
    broadcast('settings:changed', next);
  });

  createShell();

  // 开发辅助：直接打开某个地址 / 弹层，便于截图核对（不设环境变量时完全不生效）
  if (process.env.INK_START_URL) {
    setTimeout(() => activeShell?.openTab(process.env.INK_START_URL), 400);
  }
  if (process.env.INK_POPOVER) {
    setTimeout(() => {
      const [w] = activeShell.win.getContentSize();
      activeShell.openPopover(process.env.INK_POPOVER, { x: w, y: 40, width: 0, height: 0 }, {
        width: process.env.INK_POPOVER === 'extensions' ? 400 : 420,
        height: 520
      });
    }, 700);
  }
  if (process.env.INK_INSTALL_EXT) {
    setTimeout(async () => {
      const r = await extensions.installUnpacked(process.env.INK_INSTALL_EXT);
      console.log('[dev] install ext:', JSON.stringify(r));
    }, 1200);
  }
  if (process.env.INK_CAPTURE) {
    require('../../scripts/capture')(process.env.INK_CAPTURE, Number(process.env.INK_CAPTURE_DELAY) || 3500);
  }

  if (accelerator.enabled && settings.get('acceleration.preconnectOnStartup')) {
    setTimeout(() => accelerator.warmAll(), 1200);
  }

  app.on('activate', () => {
    if (!shells.size) createShell();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

process.on('uncaughtException', (err) => {
  console.error('[ink] uncaught:', err);
});

app.on('before-quit', () => {
  try {
    if (bridge) bridge.stop();
  } catch {}
});
