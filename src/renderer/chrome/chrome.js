'use strict';

const $ = (id) => document.getElementById(id);

const els = {
  tabs: $('tabs'),
  tabstrip: $('tabstrip'),
  newtabBtn: $('newtabBtn'),
  address: $('address'),
  addressWrap: $('addressWrap'),
  siteIcon: $('siteIcon'),
  btnBack: $('btnBack'),
  btnForward: $('btnForward'),
  btnReload: $('btnReload'),
  btnExt: $('btnExt'),
  btnDownload: $('btnDownload'),
  btnSettings: $('btnSettings'),
  dlBadge: $('dlBadge'),
  extBadge: $('extBadge'),
  loadingLine: $('loadingLine'),
  zoomPill: $('zoomPill'),
  btnMin: $('btnMin'),
  btnMax: $('btnMax'),
  btnClose: $('btnClose')
};

const state = {
  tabs: [],
  activeId: null,
  nav: null,
  engines: [],
  settings: null,
  addressFocused: false,
  dragging: null,
  downloadActive: false
};

/* ---------------- 标签页渲染 ---------------- */

function faviconNode(tab) {
  if (tab.loading) {
    const s = document.createElement('span');
    s.className = 'spin';
    return s;
  }
  if (tab.favicon) {
    const img = document.createElement('img');
    img.className = 'fav';
    img.src = tab.favicon;
    img.onerror = () => {
      img.hidden = true;
      img.insertAdjacentElement('afterend', fallbackNode(tab));
    };
    return img;
  }
  return fallbackNode(tab);
}

function fallbackNode(tab) {
  const d = document.createElement('span');
  d.className = 'fallback';
  let letter = '新';
  try {
    if (tab.url && !tab.url.startsWith('ink:')) letter = new URL(tab.url).hostname.replace(/^www\./, '')[0] || '·';
  } catch {}
  d.textContent = letter;
  return d;
}

function renderTabs() {
  if (state.dragging) return;
  const frag = document.createDocumentFragment();
  for (const tab of state.tabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (tab.id === state.activeId ? ' active' : '') + (tab.loading ? ' loading' : '');
    el.dataset.id = String(tab.id);
    el.title = tab.title || '';

    el.appendChild(faviconNode(tab));

    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = tab.title || '新标签页';
    el.appendChild(title);

    const close = document.createElement('button');
    close.className = 'close';
    close.innerHTML = '<svg class="ic"><use href="#i-x"/></svg>';
    close.title = '关闭标签页';
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      ink.tab.close(tab.id);
    });
    el.appendChild(close);

    el.addEventListener('click', () => ink.tab.select(tab.id));
    el.addEventListener('auxclick', (e) => {
      if (e.button === 1) ink.tab.close(tab.id);
    });
    el.addEventListener('pointerdown', (e) => startTabDrag(e, tab, el));

    frag.appendChild(el);
  }
  els.tabs.replaceChildren(frag);
  updateAddressFromState();
}

/* ---------------- 地址栏 ---------------- */

function updateAddressFromState() {
  if (state.addressFocused) return;
  const nav = state.nav;
  if (!nav) {
    els.address.value = '';
    return;
  }
  const url = nav.url || '';
  const isNewTab = /^ink:\/\/newtab\/?$/.test(url);
  els.address.value = isNewTab ? '' : url;
  els.siteIcon.innerHTML = nav.secure
    ? '<svg class="ic"><use href="#i-lock"/></svg>'
    : '<svg class="ic"><use href="#i-globe"/></svg>';
}

function applyNav() {
  const nav = state.nav || {};
  els.btnBack.disabled = !nav.canGoBack;
  els.btnForward.disabled = !nav.canGoForward;
  els.loadingLine.classList.toggle('on', Boolean(nav.loading));
  els.btnReload.innerHTML = nav.loading
    ? '<svg class="ic"><use href="#i-stop"/></svg>'
    : '<svg class="ic"><use href="#i-reload"/></svg>';
  els.btnReload.title = nav.loading ? '停止加载' : '刷新 (Ctrl+R)';

  const zoom = nav.zoom || 1;
  if (Math.abs(zoom - 1) > 0.001) {
    els.zoomPill.hidden = false;
    els.zoomPill.textContent = Math.round(zoom * 100) + '%';
  } else {
    els.zoomPill.hidden = true;
  }
}

/* ---------------- 标签拖拽 / 拖出 ---------------- */

function startTabDrag(e, tab, el) {
  if (e.button !== 0) return;
  if (e.target.closest('.close')) return;

  const startX = e.clientX;
  const startY = e.clientY;
  let started = false;
  let targetIndex = state.tabs.findIndex((t) => t.id === tab.id);
  let pendingDetach = false;

  const onMove = (ev) => {
    if (!started) {
      if (Math.abs(ev.clientX - startX) < 5 && Math.abs(ev.clientY - startY) < 5) return;
      started = true;
      state.dragging = tab.id;
      el.classList.add('dragging');
      el.setPointerCapture(ev.pointerId);
      ink.tab.dragState(true);
    }

    const outOfStrip = ev.clientY > 46 || ev.clientY < -8;
    pendingDetach = outOfStrip;
    document.querySelectorAll('.tab').forEach((n) => n.classList.remove('drop-before', 'drop-after'));

    if (outOfStrip) return;

    const nodes = [...els.tabs.children];
    let idx = nodes.length;
    for (let i = 0; i < nodes.length; i++) {
      const r = nodes[i].getBoundingClientRect();
      if (ev.clientX < r.left + r.width / 2) {
        idx = i;
        break;
      }
    }
    targetIndex = idx;
    const ref = nodes[idx];
    if (ref && ref !== el) ref.classList.add('drop-before');
    else if (nodes[nodes.length - 1]) nodes[nodes.length - 1].classList.add('drop-after');
  };

  const onUp = (ev) => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);

    if (!started) return;

    el.classList.remove('dragging');
    document.querySelectorAll('.tab').forEach((n) => n.classList.remove('drop-before', 'drop-after'));
    state.dragging = null;

    if (pendingDetach) {
      ink.tab.detach(tab.id, Math.round(ev.screenX - 120), Math.round(ev.screenY - 16));
    } else {
      const from = state.tabs.findIndex((t) => t.id === tab.id);
      let to = targetIndex;
      if (to > from) to -= 1;
      if (to !== from && to >= 0) ink.tab.reorder(tab.id, to);
      ink.tab.dragState(false);
    }
    setTimeout(renderTabs, 30);
  };

  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}

/* ---------------- 下载角标 ---------------- */

function applyDownloads(snap) {
  if (!snap) return;
  const active = (snap.items || []).filter((i) => i.state === 'progressing' || i.state === 'paused');
  const count = active.length;
  els.btnDownload.classList.toggle('bouncing', count > 0);
  if (count > 0) {
    els.dlBadge.hidden = false;
    els.dlBadge.textContent = count > 9 ? '9+' : String(count);
  } else {
    els.dlBadge.hidden = true;
  }
}

/* ---------------- 主题 ---------------- */

function applyTheme(theme) {
  document.body.classList.toggle('theme-custom', Boolean(theme));
  if (!theme) {
    document.body.style.removeProperty('--theme-frame');
    document.body.style.removeProperty('--theme-toolbar');
    return;
  }
  if (theme.frame) document.body.style.setProperty('--theme-frame', theme.frame);
  if (theme.toolbar) document.body.style.setProperty('--theme-toolbar', theme.toolbar);
}

/* ---------------- 事件绑定 ---------------- */

els.newtabBtn.addEventListener('click', () => ink.tab.new('ink://newtab'));
els.btnBack.addEventListener('click', () => ink.tab.back());
els.btnForward.addEventListener('click', () => ink.tab.forward());
els.btnReload.addEventListener('click', () => {
  if (state.nav?.loading) ink.tab.stop();
  else ink.tab.reload();
});

els.address.addEventListener('focus', () => {
  state.addressFocused = true;
  els.address.select();
});
els.address.addEventListener('blur', () => {
  state.addressFocused = false;
  updateAddressFromState();
});
els.address.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const value = els.address.value.trim();
    if (!value) return;
    ink.tab.navigate(value);
    els.address.blur();
  } else if (e.key === 'Escape') {
    els.address.blur();
  }
});

els.btnDownload.addEventListener('click', () => {
  const r = els.btnDownload.getBoundingClientRect();
  ink.popover.open('downloads', { x: r.left, y: r.top, width: r.width, height: r.height }, { width: 420, height: 520 });
});

els.btnExt.addEventListener('click', () => {
  const r = els.btnExt.getBoundingClientRect();
  ink.popover.open('extensions', { x: r.left, y: r.top, width: r.width, height: r.height }, { width: 400, height: 520 });
});

els.btnSettings.addEventListener('click', () => ink.settings.open());

els.btnMin.addEventListener('click', () => ink.win.minimize());
els.btnMax.addEventListener('click', () => ink.win.maximize());
els.btnClose.addEventListener('click', () => ink.win.close());

els.zoomPill.addEventListener('click', () => ink.tab.resetZoom());

els.tabstrip.addEventListener('dblclick', (e) => {
  if (e.target === els.tabstrip || e.target.classList.contains('drag-space')) ink.win.maximize();
});

/* ---------------- 主进程事件 ---------------- */

ink.onState((s) => {
  state.tabs = s.tabs;
  state.activeId = s.activeId;
  state.nav = s.nav;
  renderTabs();
  applyNav();
});

ink.onFocusAddress(() => {
  els.address.focus();
  els.address.select();
});

ink.onDownloads((snap) => applyDownloads(snap));

ink.onExtensions((snap) => {
  applyTheme(snap.theme);
  const count = (snap.items || []).length;
  els.extBadge.hidden = count === 0;
  els.extBadge.textContent = String(count);
});

ink.onSettings((next) => {
  state.settings = next;
  if (next.homepage === undefined) return;
});

/* ---------------- 启动 ---------------- */

(async function boot() {
  const info = await ink.bootstrap();
  state.engines = info.engines;
  state.settings = info.settings;
  applyTheme(info.theme);
  applyDownloads(info.downloads);
  const count = (info.extensions.items || []).length;
  els.extBadge.hidden = count === 0;
  els.extBadge.textContent = String(count);

  if (info.state) {
    state.tabs = info.state.tabs;
    state.activeId = info.state.activeId;
    state.nav = info.state.nav;
    renderTabs();
    applyNav();
  }

  els.address.placeholder = `使用 ${engineLabel(info.settings.searchEngine)} 搜索，或输入网址`;
})();

function engineLabel(id) {
  const e = state.engines.find((x) => x.id === id);
  return e ? e.label : 'Bing';
}
