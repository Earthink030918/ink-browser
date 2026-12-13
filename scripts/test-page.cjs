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
      dprBudget: process.env.INK_DPR_BUDGET === undefined ? 1200000 : Number(process.env.INK_DPR_BUDGET),
      textCache: process.env.INK_TEXT_CACHE !== '0',
      consoleQuiet: process.env.INK_CONSOLE_QUIET !== '0'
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
  /* 必须让窗口可见：隐藏窗口里 Ruffle 不出帧，渲染目标的 resize/重建
     路径根本不会执行，测出来的「没重建」是假阴性。 */
  win.showInactive();
  await new Promise((r) => setTimeout(r, 2500));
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
      `(async function () {
        if (typeof window.__inkPurgeTex !== 'function') return { installed: false };
        var p = document.querySelector('ruffle-player,ruffle-embed,ruffle-object');
        var c = p && p.shadowRoot ? p.shadowRoot.querySelector('canvas') : null;
        var before = c ? c.width + 'x' + c.height : null;
        /* 只看 500ms 后的尺寸是测不出来的：抖动 1px 后会在两帧内还原。
           要证明「渲染目标真的被重建过」，得盯住 canvas 的 width/height
           属性变更数 —— Ruffle 重建时一定会重设这两者。 */
        var mut = 0;
        var mo = null;
        try {
          mo = new MutationObserver(function (list) { mut += list.length; });
          if (c) mo.observe(c, { attributes: true, attributeFilter: ['width', 'height'] });
        } catch (e) {}
        var first = window.__inkPurgeTex(0);            // 首次应立即触发
        await new Promise(function (r) { setTimeout(r, 1500); });
        try { if (mo) mo.disconnect(); } catch (e) {}
        var c2 = p && p.shadowRoot ? p.shadowRoot.querySelector('canvas') : null;
        var after = c2 ? c2.width + 'x' + c2.height : null;
        var second = window.__inkPurgeTex(240000);      // 冷却期内应被拒绝
        return {
          installed: true, first: first, second: second,
          before: before, after: after, canvasMutations: mut, rebuilt: mut > 0 || before !== after,
          state: window.__inkGuardState(),
          perf: (typeof window.__inkPerfState === 'function') ? window.__inkPerfState() : null
        };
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
          perf: (typeof window.__inkPerfState === 'function') ? window.__inkPerfState() : null,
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
    ['Flash 伪装已装上', probe.shimInstalled === true],
    ['渲染分辨率已按预算钳制', !!(probe.perf && probe.perf.dprCapApplied && probe.perf.dprNow < probe.perf.dprRaw)],
    ['文本度量缓存已装载', !!(probe.perf && /canvas|offscreen/.test(probe.perf.textPatched))],
    ['回收已真正重建渲染目标', purgeProbe.rebuilt === true],
    ['回收冷却期生效', purgeProbe.second === false]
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
