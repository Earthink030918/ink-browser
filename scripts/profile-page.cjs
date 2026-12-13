'use strict';

/**
 * 页面级集成测试（真实 Electron，隐藏窗口）。
 *
 * 目标：把「用户报的两个问题」变成可复现的断言。
 *   问题 2（被判非 Flash）→ 站点自己的 swfobject 能否解析出 Flash 版本、
 *                            官服页面是否真的插入了影片元素
 *   问题 1（字体缺失）    → Ruffle 的 deviceFontRenderer 是否已设为 canvas
 *   登录失败              → socketProxy 条目是否已喂给 Ruffle 内核
 *
 * 用法: npx electron scripts/test-page.cjs [url]
 */

const path = require('node:path');
const { app, BrowserWindow, ipcMain, session, protocol } = require('electron');
const { SocketBridge } = require('../src/main/socketbridge');

const URL_TO_TEST = process.argv[2] && !process.argv[2].startsWith('-') ? process.argv[2] : 'http://mole.61.com/';
const SECONDS = Number(process.env.INK_SECONDS) || 14;
const envNum = (k, d) => (process.env[k] === undefined ? d : Number(process.env[k]));
const RENDERER = path.join(__dirname, '..', 'src', 'renderer');

let bridge = null;

/* 与主程序一致：ink 必须在 app ready 之前声明为特权 scheme，
   否则页面里的 fetch('ink://...') 一律 "Failed to fetch"。 */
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

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

app.whenReady().then(async () => {
  const ses = session.fromPartition('persist:ink-test');
  ses.setUserAgent(ses.getUserAgent().replace(/\sElectron\/[\d.]+/g, ''));

  bridge = new SocketBridge({ onLog: (m) => console.log('[bridge]', m) });
  const bridgePort = await bridge.start();
  const entries = bridge.entries();
  console.log(`桥端口 ${bridgePort}，socketProxy 条目 ${entries.length}`);

  ses.protocol.handle('ink', async (request) => {
    const u = new URL(request.url);
    const fs = require('node:fs');
    let rel = decodeURIComponent(u.pathname || '/');
    const file = path.join(RENDERER, 'vendor', rel.replace(/^\/vendor/, ''));
    const exists = rel.startsWith('/vendor/') && fs.existsSync(file) && fs.statSync(file).isFile();
    console.log(`[ink] ${request.method} ${u.host}${rel} -> ${exists ? 'OK' : '404'}`);
    if (!exists) return new Response('nf', { status: 404 });
    const ext = path.extname(file).toLowerCase();
    const MIME = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.png': 'image/png' };
    return new Response(new Uint8Array(fs.readFileSync(file)), {
      headers: { 'content-type': MIME[ext] || 'application/octet-stream', 'access-control-allow-origin': '*' }
    });
  });

  ipcMain.on('ink:preconnect-targets', (e) => {
    e.returnValue = [];
  });  ipcMain.on('ink:ruffle-config', (e) => {
    e.returnValue = {
      stealth: true,
      frameRate: 24,
      wmode: 'opaque',
      allowNetworking: 'all',
      deviceFontRenderer: 'canvas',
      socketProxy: entries,
      dprBudget: envNum('INK_DPR_BUDGET', 1200000),
      textCache: envNum('INK_TEXT_CACHE', 1) !== 0,
      consoleQuiet: envNum('INK_CONSOLE_QUIET', 1) !== 0
    };
  });

  /* 与主程序一致：白名单域名的 CSP 放宽，否则页面 CSP 会拦掉
     ink:// 的 wasm 拉取，Ruffle 报 "Failed to fetch"。 */
  ses.webRequest.onHeadersReceived((details, callback) => {
    const relax = /(^|\.)mole|61\.com|61player|kuro-smc/i.test(details.url);
    if (!relax) return callback({ responseHeaders: details.responseHeaders });
    const headers = { ...details.responseHeaders };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-security-policy') delete headers[key];
    }
    callback({ responseHeaders: headers });
  });

  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'src', 'preload', 'content.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      allowRunningInsecureContent: true,
      webSecurity: true,
      partition: 'persist:ink-test',
      backgroundThrottling: false
    }
  });

  const logs = [];
  win.webContents.on('console-message', (_e, level, message) => {
    logs.push(message);
    if (/ink|ruffle|flash|bridge/i.test(message)) console.log('[page]', message.slice(0, 200));
  });

  console.log('加载', URL_TO_TEST);
  await win.loadURL(URL_TO_TEST).catch((err) => console.error('导航失败:', err.message));
  // 给 Ruffle 的 wasm 初始化 + SWF 自身加载留时间（平行服的 Client.swf 较大）
  const WAIT_MS = Number(process.env.INK_WAIT) || 9000;
  await new Promise((r) => setTimeout(r, WAIT_MS));
  console.log(`等待 ${WAIT_MS}ms 后 | 桥: ${JSON.stringify(bridge.stats)}`);

  const fetchProbe = await win.webContents
    .executeJavaScript(
      `(async () => {
        const out = {};
        try {
          const r = await fetch('ink://player/vendor/ruffle/ruffle.js');
          out.inkJs = r.status;
        } catch (e) { out.inkJs = 'ERR ' + e.message; }
        try {
          const r = await fetch('ink://player/vendor/ruffle/ruffle_web_bg.QDRSAAAZ.wasm');
          out.inkWasm = r.status + ' ' + (r.headers.get('content-type') || '');
        } catch (e) { out.inkWasm = 'ERR ' + e.message; }
        try {
          const r = await fetch('http://mole.61.com/ruffle_web_bg.QDRSAAAZ.wasm');
          out.sameOriginWasm = r.status;
        } catch (e) { out.sameOriginWasm = 'ERR ' + e.message; }
        return out;
      })()`
    )
    .catch((err) => ({ error: err.message }));
  console.log('fetch 探针:', JSON.stringify(fetchProbe));

  const purgeProbe = await win.webContents
    .executeJavaScript(
      `(function () {
        if (typeof window.__inkPurgeTex !== 'function') return { installed: false };
        var first = window.__inkPurgeTex(0);          // 首次应立即触发
        var second = window.__inkPurgeTex(240000);    // 冷却期内应被拒绝
        return { installed: true, first: first, second: second, state: window.__inkGuardState() };
      })()`
    )
    .catch((err) => ({ error: err.message }));
  console.log('回收探针:', JSON.stringify(purgeProbe));

  const probe = await win.webContents
    .executeJavaScript(
      `(() => {
        const p = navigator.plugins['Shockwave Flash'];
        const mt = navigator.mimeTypes['application/x-shockwave-flash'];
        let swfVer = null, swfOk = null;
        try { const v = window.swfobject && window.swfobject.getFlashPlayerVersion(); if (v) { swfVer = [v.major, v.minor, v.release].join('.'); swfOk = window.swfobject.hasFlashPlayerVersion('10.0.0'); } } catch (e) {}
        const cfg = (window.RufflePlayer && window.RufflePlayer.config) || {};
        const players = document.querySelectorAll('ruffle-player,ruffle-embed,ruffle-object');
        const guard = window.__inkGuardState ? window.__inkGuardState() : null;
        const upgrade = Array.from(document.querySelectorAll('iframe')).map(function (f) { return f.src; }).filter(function (s) { return /upgrade/i.test(s); });
        return {
          pluginDesc: p ? p.description : null,
          pluginName: p ? p.name : null,
          pluginFilename: p ? p.filename : null,
          mimeOk: !!(mt && mt.enabledPlugin),
          swfobject: swfVer,
          hasFlash10: swfOk,
          rawFlashNodes: document.querySelectorAll('object,embed').length,
          upgradeIframes: upgrade,
          ua: navigator.userAgent.slice(0, 90),
          rufflePlayers: players.length,
          ruffleConfig: {
            deviceFontRenderer: String(cfg.deviceFontRenderer),
            socketProxy: Array.isArray(cfg.socketProxy) ? cfg.socketProxy.length : -1,
            frameRate: cfg.frameRate,
            backgroundExecutionMode: String(cfg.backgroundExecutionMode)
          },
          shimInstalled: !!window.__inkFlashShimInstalled,
          guard: guard
        };
      })()`
    )
    .catch((err) => ({ error: err.message }));

  console.log('\n=== 探针结果 ===');
  console.log(JSON.stringify(probe, null, 2));

  /* 截图存档：字体有没有真的按系统字形渲染，只能看图确认 */
  try {
    const shotDir = path.join(__dirname, '..', '.tools', 'shots');
    require('node:fs').mkdirSync(shotDir, { recursive: true });
    const img = await win.webContents.capturePage();
    const small = img.resize({ width: 900, quality: 'good' });
    const file = path.join(shotDir, URL_TO_TEST.replace(/^https?:\/\//, '').replace(/[^\w.-]+/g, '_') + '.png');
    require('node:fs').writeFileSync(file, small.toPNG());
    console.log('截图:', file);
  } catch (err) {
    console.log('截图失败:', err.message);
  }


  /* ================= 性能采样 ================= */
  const PROBE = `
  (function () {
    if (window.__inkProbeInstalled) return;
    window.__inkProbeInstalled = 1;
    var mt = 0;
    function wrap(proto) {
      if (!proto || typeof proto.measureText !== 'function' || proto.__inkProbeMT) return;
      var o = proto.measureText;
      proto.measureText = function () { mt++; return o.apply(this, arguments); };
      proto.__inkProbeMT = 1;
    }
    try { wrap(window.OffscreenCanvasRenderingContext2D && window.OffscreenCanvasRenderingContext2D.prototype); } catch (e) {}
    try { wrap(window.CanvasRenderingContext2D && window.CanvasRenderingContext2D.prototype); } catch (e) {}
    var frames = [], last = 0;
    function tick(t) { if (last) frames.push(t - last); last = t; requestAnimationFrame(tick); }
    requestAnimationFrame(tick);
    var longs = [];
    try { new PerformanceObserver(function (l) { l.getEntries().forEach(function (e) { longs.push(e.duration); }); }).observe({ entryTypes: ['longtask'] }); } catch (e) {}
    window.__inkProbeRead = function () {
      var p = document.querySelector('ruffle-player,ruffle-embed,ruffle-object');
      var c = p && p.shadowRoot ? p.shadowRoot.querySelector('canvas') : null;
      return { frames: frames, longs: longs, measureText: mt, dpr: window.devicePixelRatio,
        dprRaw: window.__inkDprRaw || window.devicePixelRatio,
        canvas: c ? { w: c.width, h: c.height } : null,
        elem: p ? { w: Math.round(p.clientWidth), h: Math.round(p.clientHeight) } : null,
        players: document.querySelectorAll('ruffle-player,ruffle-embed,ruffle-object').length,
        perf: (typeof window.__inkPerfState === 'function') ? window.__inkPerfState() : null };
    };
  })();
  `;

  /* 必须显示窗口：隐藏窗口的 rAF 被限到 1fps，测出来的帧率与 CPU 全是假的 */
  win.showInactive();
  if (process.env.INK_MAX === '1') win.maximize();
  await new Promise((r) => setTimeout(r, 2500));
  await win.webContents.executeJavaScript(PROBE).catch(() => {});
  const cpu = { renderer: [], gpu: [], browser: [] };
  const t0 = Date.now();
  while (Date.now() - t0 < SECONDS * 1000) {
    for (const m of app.getAppMetrics()) {
      const v = m.cpu ? m.cpu.percentCPUUsage : 0;
      if (m.type === 'Tab' || m.type === 'Renderer') cpu.renderer.push(v);
      else if (m.type === 'GPU') cpu.gpu.push(v);
      else if (m.type === 'Browser') cpu.browser.push(v);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  const perf = await win.webContents.executeJavaScript('window.__inkProbeRead()').catch((err) => ({ error: err.message }));
  const frames = perf.frames || [];
  const elapsed = (Date.now() - t0) / 1000;
  const avgOf = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  const pctl = (arr, p) => { if (!arr.length) return 0; const t = [...arr].sort((a, b) => a - b); return t[Math.min(t.length - 1, Math.max(0, Math.round((p / 100) * (t.length - 1))))]; };
  const late = frames.filter((f) => f > (1000 / 24) * 1.5).length;
  const px = perf.canvas ? perf.canvas.w * perf.canvas.h : 0;
  console.log('\n=== 性能采样 ' + elapsed.toFixed(1) + 's ===');
  console.log(JSON.stringify({
    rendererCPU: +avgOf(cpu.renderer).toFixed(1),
    rendererCPU峰值: +Math.max(0, ...cpu.renderer).toFixed(1),
    gpuCPU: +avgOf(cpu.gpu).toFixed(1),
    browserCPU: +avgOf(cpu.browser).toFixed(1),
    fps: +(frames.length / elapsed).toFixed(1),
    p50: +pctl(frames, 50).toFixed(1),
    p95: +pctl(frames, 95).toFixed(1),
    晚帧占比: frames.length ? +((late / frames.length) * 100).toFixed(1) : 0,
    长任务次数: (perf.longs || []).length,
    长任务总ms: Math.round((perf.longs || []).reduce((a, b) => a + b, 0)),
    dpr: +(perf.dpr || 0).toFixed(2),
    dprRaw: +(perf.dprRaw || 0).toFixed(2),
    canvas: perf.canvas ? perf.canvas.w + 'x' + perf.canvas.h : null,
    css: perf.elem ? perf.elem.w + 'x' + perf.elem.h : null,
    后备像素: px,
    像素吞吐M: +((px * (frames.length / elapsed)) / 1e6).toFixed(1),
    measureText每秒: Math.round((perf.measureText || 0) / elapsed),
    播放器数: perf.players,
    壳层: perf.perf
  }, null, 2));

  const checks = [
    ['插件描述为真实 Flash 格式', /^Shockwave Flash \d+\.\d+ r\d+$/.test(probe.pluginDesc || '')],
    ['插件 filename 形如 NPSWF*.dll', /^NPSWF.*\.dll$/i.test(probe.pluginFilename || '')],
    ['mimeTypes.enabledPlugin 存在', probe.mimeOk === true],
    ['站点 swfobject 解析出版本', Boolean(probe.swfobject) && probe.swfobject !== 'NaN.NaN.NaN'],
    ['hasFlashPlayerVersion(10.0.0) 为真', probe.hasFlash10 === true],
    ['没有触发「升级 Flash」iframe', Array.isArray(probe.upgradeIframes) && probe.upgradeIframes.length === 0],
    ['Ruffle 已插入影片元素', probe.rufflePlayers > 0],
    ['设备字体 = canvas（跟随系统）', probe.ruffleConfig.deviceFontRenderer === 'canvas'],
    ['socketProxy 已注入内核', probe.ruffleConfig.socketProxy > 0],
    ['Flash 伪装已装上', probe.shimInstalled === true]
  ];

  let ok = 0;
  for (const [name, pass] of checks) {
    console.log(`  ${pass ? '✓' : '✗'} ${name}`);
    if (pass) ok++;
  }
  console.log(`\n${ok}/${checks.length} 通过`);

  const errs = logs.filter((m) => /error|失败|Unknown device font/i.test(m));
  if (errs.length) {
    console.log('\n页面错误日志（前 8 条）:');
    for (const m of errs.slice(0, 8)) console.log('  ·', m.slice(0, 240));
  }

  bridge.stop();
  win.destroy();
  app.exit(ok === checks.length ? 0 : 2);
});

app.on('window-all-closed', () => app.quit());
