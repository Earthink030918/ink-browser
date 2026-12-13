'use strict';

const api = window.inkInternal;
const $ = (id) => document.getElementById(id);

const ENGINE_META = {
  bing: { color: '#0b7d73', letter: 'b' },
  google: { color: '#4285f4', letter: 'G' },
  duckduckgo: { color: '#de5833', letter: 'D' },
  yahoo: { color: '#6001d2', letter: 'Y' },
  wikipedia: { color: '#3a3a3a', letter: 'W' }
};

let settings = null;
let engines = [];

/* ---------------- 通用 ---------------- */

function toast(msg) {
  let el = document.getElementById('inkToast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'inkToast';
    el.style.cssText =
      'position:fixed;left:50%;bottom:26px;transform:translateX(-50%);background:rgba(20,20,30,.9);color:#fff;' +
      'padding:9px 16px;border-radius:10px;font-size:12.5px;z-index:99;opacity:0;transition:opacity .18s ease;pointer-events:none';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.style.opacity = '1';
  clearTimeout(el._t);
  el._t = setTimeout(() => (el.style.opacity = '0'), 1900);
}

async function patch(partial) {
  settings = await api.settings.patch(partial);
  return settings;
}

/* ---------------- 主页 ---------------- */

function bindHomepage() {
  $('homepageInput').value = settings.homepage || 'ink://newtab';
  $('homepageSave').addEventListener('click', async () => {
    const v = $('homepageInput').value.trim() || 'ink://newtab';
    await patch({ homepage: v });
    toast('主页已保存');
  });
  $('homepageReset').addEventListener('click', async () => {
    $('homepageInput').value = 'ink://newtab';
    await patch({ homepage: 'ink://newtab' });
    toast('已恢复为新标签页');
  });
}

/* ---------------- 搜索引擎 ---------------- */

function renderEngines() {
  const box = $('engines');
  const frag = document.createDocumentFragment();
  for (const e of engines) {
    const meta = ENGINE_META[e.id] || { color: '#5b5bd6', letter: e.label[0] };
    const el = document.createElement('button');
    el.className = 'engine' + (settings.searchEngine === e.id ? ' on' : '');
    el.type = 'button';
    el.innerHTML = `<span class="dot" style="background:${meta.color}">${meta.letter}</span><span class="name">${e.label}</span>`;
    el.addEventListener('click', async () => {
      await patch({ searchEngine: e.id });
      renderEngines();
      toast('默认搜索引擎：' + e.label);
    });
    frag.appendChild(el);
  }
  box.replaceChildren(frag);
}

/* ---------------- 外观 ---------------- */

function renderTheme() {
  for (const btn of $('themeSeg').children) {
    btn.classList.toggle('on', btn.dataset.v === (settings.theme || 'system'));
  }
}

function bindTheme() {
  $('themeSeg').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-v]');
    if (!btn) return;
    await patch({ theme: btn.dataset.v });
    renderTheme();
  });
}

/* ---------------- 下载 ---------------- */

function bindDownloads() {
  $('dlDir').value = settings.downloadDir || '（系统默认下载目录）';
  $('dlDirPick').addEventListener('click', async () => {
    const dir = await api.settings.chooseDownloadDir();
    if (dir) {
      settings.downloadDir = dir;
      $('dlDir').value = dir;
      toast('下载目录已更新');
    }
  });
  $('dlOpen').addEventListener('click', () => api.downloads.openFolder());
  $('dlAsk').checked = Boolean(settings.askDownloadPath);
  $('dlAsk').addEventListener('change', async (e) => {
    await patch({ askDownloadPath: e.target.checked });
  });
}

/* ---------------- 标签页 ---------------- */

function bindTabs() {
  $('bgThrottle').checked = Boolean(settings.tabs?.backgroundThrottling);
  $('bgThrottle').addEventListener('change', async (e) => {
    await patch({ tabs: { backgroundThrottling: e.target.checked } });
    toast('下次启动生效');
  });
}

/* ---------------- 网络加速 ---------------- */

function renderLevel() {
  const lv = settings.acceleration?.level || 'balanced';
  for (const btn of $('levelSeg').children) btn.classList.toggle('on', btn.dataset.v === lv);
}

async function refreshStats() {
  const s = await api.settings.networkStats();
  $('statWarm').textContent = s.warmups;
  $('statFail').textContent = s.failures;
  $('statLevel').textContent = s.level === 'off' ? '关闭' : s.level === 'aggressive' ? '激进' : '标准';
}

function bindNetwork() {
  $('accEnabled').checked = Boolean(settings.acceleration?.enabled);
  $('accEnabled').addEventListener('change', async (e) => {
    await patch({ acceleration: { enabled: e.target.checked } });
    refreshStats();
  });

  renderLevel();
  $('levelSeg').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-v]');
    if (!btn) return;
    await patch({ acceleration: { level: btn.dataset.v } });
    renderLevel();
    refreshStats();
  });

  const hosts = settings.acceleration?.hosts || [];
  $('hostsArea').value = hosts.join('\n');

  $('hostsSave').addEventListener('click', async () => {
    const list = $('hostsArea')
      .value.split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    await patch({ acceleration: { hosts: list } });
    refreshStats();
    toast(`已保存 ${list.length} 个主机并开始预热`);
  });

  $('hostsDefault').addEventListener('click', async () => {
    await api.settings.reset();
    settings = await api.settings.get();
    $('hostsArea').value = (settings.acceleration?.hosts || []).join('\n');
    refreshStats();
    toast('已恢复默认白名单');
  });

  refreshStats();
}

/* ---------------- Flash 兼容 ---------------- */

function renderFps() {
  const fps = Number(settings.flash?.frameRate) || 0;
  for (const btn of $('fpsSeg').children) btn.classList.toggle('on', Number(btn.dataset.v) === fps);
}

function renderFont() {
  const mode = settings.flash?.deviceFontRenderer || 'canvas';
  for (const btn of $('fontSeg').children) btn.classList.toggle('on', btn.dataset.v === mode);
}

/* 预算换算成「实际会用的 DPR」写出来 —— 用户看不懂像素数，
   但看得懂「2.00 → 1.49」。按 960×560 的摩尔舞台算，这是最常见的情形。 */
function renderDpr() {
  const budget = Number(settings.flash?.dprBudget) || 0;
  for (const btn of $('dprSeg').children) btn.classList.toggle('on', Number(btn.dataset.v) === budget);
  const hint = $('dprHint');
  if (!hint) return;
  if (!budget) {
    hint.textContent = '已关闭：完全跟随系统缩放比，高分屏上像素开销最大。';
    return;
  }
  const stage = 960 * 560;
  const cap = Math.max(1, Math.min(2.5, Math.sqrt(budget / stage)));
  const px = Math.round(stage * cap * cap);
  hint.textContent =
    `按 960×560 的舞台换算：缩放比最高按 ${cap.toFixed(2)} 渲染（后备缓冲约 ${px.toLocaleString()} 像素）。` +
    (cap < 1 ? '窗口过大时会轻微降采样。' : '不会低于原始分辨率，画面不变虚。');
}

function bindFlash() {
  $('flashStealth').checked = settings.flash?.stealth !== false;
  $('flashStealth').addEventListener('change', async (e) => {
    await patch({ flash: { stealth: e.target.checked } });
    toast(e.target.checked ? '已开启 Flash 伪装，刷新页面后生效' : '已关闭 Flash 伪装');
  });

  $('flashBridge').checked = settings.flash?.socketBridge !== false;
  $('flashBridge').addEventListener('change', async (e) => {
    await patch({ flash: { socketBridge: e.target.checked } });
    toast(e.target.checked ? '已开启网络转发桥，重启后生效' : '已关闭网络转发桥，游戏将无法登录');
  });

  $('flashPurge').checked = settings.flash?.texPurge !== false;
  $('flashPurge').addEventListener('change', async (e) => {
    await patch({ flash: { texPurge: e.target.checked } });
    toast(e.target.checked ? '已开启纹理回收' : '已关闭纹理回收');
  });

  $('flashTextCache').checked = settings.flash?.textCache !== false;
  $('flashTextCache').addEventListener('change', async (e) => {
    await patch({ flash: { textCache: e.target.checked } });
    toast(e.target.checked ? '已开启文本度量缓存，刷新页面后生效' : '已关闭文本度量缓存');
  });

  $('flashConsoleQuiet').checked = settings.flash?.consoleQuiet !== false;
  $('flashConsoleQuiet').addEventListener('change', async (e) => {
    await patch({ flash: { consoleQuiet: e.target.checked } });
    toast(e.target.checked ? '已静音 info 级日志，刷新页面后生效' : '已恢复全部控制台日志');
  });

  renderDpr();
  $('dprSeg').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-v]');
    if (!btn) return;
    await patch({ flash: { dprBudget: Number(btn.dataset.v) } });
    renderDpr();
    toast('渲染分辨率预算已保存，刷新页面后生效');
  });

  renderFont();
  $('fontSeg').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-v]');
    if (!btn) return;
    await patch({ flash: { deviceFontRenderer: btn.dataset.v } });
    renderFont();
    toast('字体设置已保存，刷新页面后生效');
  });

  renderFps();
  $('fpsSeg').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-v]');
    if (!btn) return;
    await patch({ flash: { frameRate: Number(btn.dataset.v) } });
    renderFps();
    toast('帧率设置已保存，刷新页面后生效');
  });
}

/* ---------------- 扩展 ---------------- */

function renderExt(snap) {
  const list = $('extList');
  const items = snap.items || [];
  if (!items.length) {
    list.innerHTML = '<li class="ext-item"><span class="empty">还没有安装扩展。</span></li>';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const it of items) {
    const li = document.createElement('li');
    li.className = 'ext-item';

    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = `<div class="nm">${escapeHtml(it.name)}${it.isTheme ? ' · 主题' : ''}</div>
      <div class="sub">${escapeHtml(it.source)} · v${escapeHtml(it.version)} · ${it.enabled ? '已启用' : '已停用'}${it.loaded ? '' : ' · 未加载'}</div>`;

    const toggle = document.createElement('button');
    toggle.className = 'mini-btn';
    toggle.textContent = it.enabled ? '停用' : '启用';
    toggle.addEventListener('click', async () => {
      const s = await api.ext.toggle(it.id, !it.enabled);
      renderExt(s);
    });

    const del = document.createElement('button');
    del.className = 'mini-btn danger';
    del.textContent = '移除';
    del.addEventListener('click', async () => {
      const s = await api.ext.remove(it.id);
      renderExt(s);
    });

    li.append(meta, toggle, del);
    frag.appendChild(li);
  }
  list.replaceChildren(frag);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function bindExtensions() {
  $('storeChrome').addEventListener('click', () => api.ext.openStore('chrome'));
  $('storeFirefox').addEventListener('click', () => api.ext.openStore('firefox'));
  $('extInstall').addEventListener('click', async () => {
    const r = await api.ext.installFile();
    if (r?.cancelled) return;
    if (r?.ok) toast('扩展已安装');
    else toast('安装失败：' + (r?.error || '未知错误'));
    renderExt(await api.ext.list());
  });
  $('extUnpacked').addEventListener('click', async () => {
    const r = await api.ext.installUnpacked();
    if (r?.cancelled) return;
    if (r?.ok) toast('扩展已加载');
    else toast('加载失败：' + (r?.error || '未知错误'));
    renderExt(await api.ext.list());
  });
  api.onExtensions(renderExt);
}

/* ---------------- 隐私 / 关于 ---------------- */

function bindPrivacy() {
  $('clearData').addEventListener('click', async () => {
    const ok = await api.app.clearData();
    if (ok) toast('浏览数据已清除');
  });
}

async function bindAbout() {
  const info = await api.info();
  $('versionTag').textContent = 'v' + info.version;
  $('aboutVer').textContent = `v${info.version} · ${info.platform}/${info.arch}`;
  const mem = await api.app.memory();
  const kv = $('aboutKv');
  kv.innerHTML = `
    <dt>Chromium</dt><dd>${escapeHtml(info.chromium)}</dd>
    <dt>Electron</dt><dd>${escapeHtml(info.electron)}</dd>
    <dt>Node</dt><dd>${escapeHtml(info.node)}</dd>
    <dt>平台</dt><dd>${escapeHtml(info.platform)} / ${escapeHtml(info.arch)}</dd>
    <dt>当前进程数</dt><dd>${mem.processes}</dd>
    <dt>工作集内存</dt><dd>${mem.workingSetMB} MB</dd>
  `;
  $('openGithub').addEventListener('click', () => api.app.openExternal('https://github.com/'));
}

/* ---------------- 导航 ---------------- */

function bindNav() {
  const links = [...document.querySelectorAll('.nav a')];
  const sections = links.map((a) => document.getElementById(a.dataset.sec)).filter(Boolean);

  const setActive = (id) => {
    for (const a of links) a.classList.toggle('active', a.dataset.sec === id);
  };

  const obs = new IntersectionObserver(
    (entries) => {
      const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => b.intersectionRatio - a.intersectionRatio);
      if (visible[0]) setActive(visible[0].target.id);
    },
    { root: $('content'), rootMargin: '-10% 0px -70% 0px', threshold: [0.05, 0.3, 0.6] }
  );
  for (const s of sections) obs.observe(s);

  links.forEach((a) => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const target = document.getElementById(a.dataset.sec);
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setActive(a.dataset.sec);
    });
  });

  if (location.hash) {
    const el = document.getElementById(location.hash.slice(1));
    if (el) setTimeout(() => el.scrollIntoView({ block: 'start' }), 60);
  } else {
    setActive('home');
  }
}

/* ---------------- 启动 ---------------- */

(async function boot() {
  settings = await api.settings.get();
  engines = await api.engines();

  bindHomepage();
  renderEngines();
  renderTheme();
  bindTheme();
  bindDownloads();
  bindTabs();
  bindNetwork();
  bindFlash();
  bindExtensions();
  renderExt(await api.ext.list());
  bindPrivacy();
  await bindAbout();
  bindNav();

  api.onSettings((next) => {
    settings = next;
    renderTheme();
    renderEngines();
  });
})();
