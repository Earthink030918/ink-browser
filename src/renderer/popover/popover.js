'use strict';

const api = window.inkPopover;
const $ = (id) => document.getElementById(id);

const params = new URLSearchParams(location.search);
const type = params.get('type') || 'downloads';

/* ---------------- 工具 ---------------- */

function fmtBytes(n) {
  if (!n || n < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return v.toFixed(v >= 100 || i === 0 ? 0 : 1) + ' ' + units[i];
}

function fmtSpeed(bps) {
  if (!bps) return '';
  return fmtBytes(bps) + '/s';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------------- 下载 ---------------- */

function stateText(item) {
  switch (item.state) {
    case 'progressing':
      return { text: '下载中', cls: '' };
    case 'paused':
      return { text: '已暂停', cls: '' };
    case 'completed':
      return { text: '已完成', cls: 'done' };
    case 'cancelled':
      return { text: '已取消', cls: 'bad' };
    default:
      return { text: '失败', cls: 'bad' };
  }
}

function renderDownloads(snap) {
  const list = $('dlList');
  const items = snap?.items || [];
  if (!items.length) {
    list.innerHTML = '<div class="empty">还没有下载记录</div>';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const item of items) {
    const pct = item.totalBytes > 0 ? Math.min(100, (item.receivedBytes / item.totalBytes) * 100) : 0;
    const st = stateText(item);

    const el = document.createElement('div');
    el.className = 'dl';

    const barCls = item.state === 'completed' ? 'done' : item.state === 'paused' ? 'paused' : (item.state === 'cancelled' || item.state === 'interrupted') ? 'bad' : '';

    const meta =
      item.state === 'progressing'
        ? `${fmtBytes(item.receivedBytes)} / ${fmtBytes(item.totalBytes)}${item.speed ? ' · ' + fmtSpeed(item.speed) : ''}`
        : item.state === 'completed'
        ? fmtBytes(item.totalBytes || item.receivedBytes)
        : '';

    el.innerHTML = `
      <div class="dl-top">
        <span class="dl-name" title="${escapeHtml(item.savePath || item.filename)}">${escapeHtml(item.filename)}</span>
        <span class="dl-state ${st.cls}">${st.text}</span>
      </div>
      <div class="track"><div class="bar ${barCls}" style="width:${pct}%"></div></div>
      <div class="dl-bottom">
        <span class="dl-meta">${meta}</span>
        <span class="dl-actions"></span>
      </div>
    `;

    const actions = el.querySelector('.dl-actions');
    const add = (label, fn, danger) => {
      const b = document.createElement('button');
      b.className = 'mini' + (danger ? ' danger' : '');
      b.textContent = label;
      b.addEventListener('click', fn);
      actions.appendChild(b);
    };

    if (item.state === 'progressing') {
      add('暂停', () => api.downloads.pause(item.id));
      add('取消', () => api.downloads.cancel(item.id), true);
    } else if (item.state === 'paused') {
      add('继续', () => api.downloads.resume(item.id));
      add('取消', () => api.downloads.cancel(item.id), true);
    } else if (item.state === 'completed') {
      add('打开', () => api.downloads.open(item.id));
      add('定位', () => api.downloads.reveal(item.id));
    } else {
      add('移除', () => api.downloads.remove(item.id));
    }

    frag.appendChild(el);
  }
  list.replaceChildren(frag);
}

/* ---------------- 扩展 ---------------- */

function renderExtensions(snap) {
  const list = $('extList');
  const items = snap?.items || [];
  $('extCount').textContent = items.length ? `${items.length} 个` : '';

  if (!items.length) {
    list.innerHTML = '<div class="empty">还没有扩展。可从下面的商店安装，或从文件导入 .crx / .xpi。</div>';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const it of items) {
    const el = document.createElement('div');
    el.className = 'ext';
    const letter = (it.name || '?').trim()[0] || '?';
    el.innerHTML = `
      <span class="ico">${escapeHtml(letter)}</span>
      <span class="meta">
        <div class="nm">${escapeHtml(it.name)}</div>
        <div class="sub">${escapeHtml(it.source)} · v${escapeHtml(it.version)} · ${it.enabled ? '已启用' : '已停用'}</div>
      </span>
    `;
    const toggle = document.createElement('button');
    toggle.className = 'mini';
    toggle.textContent = it.enabled ? '停用' : '启用';
    toggle.addEventListener('click', async () => {
      renderExtensions(await api.ext.toggle(it.id, !it.enabled));
    });
    el.appendChild(toggle);
    frag.appendChild(el);
  }
  list.replaceChildren(frag);
}

/* ---------------- 事件 ---------------- */

function bindCommon() {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') api.close();
  });
  window.addEventListener('blur', () => {
    // 失焦由主进程统一处理
  });
}

function bindDownloads() {
  $('dlOpenFolder').addEventListener('click', () => api.downloads.openFolder());
  $('dlClear').addEventListener('click', () => api.downloads.clear());
  api.onDownloads(renderDownloads);
}

function bindExtensions() {
  $('storeChrome').addEventListener('click', () => api.ext.openStore('chrome'));
  $('storeFirefox').addEventListener('click', () => api.ext.openStore('firefox'));
  $('extInstall').addEventListener('click', async () => {
    const r = await api.ext.installFile();
    if (r?.ok) renderExtensions(await api.ext.list());
  });
  $('extUnpacked').addEventListener('click', async () => {
    const r = await api.ext.installUnpacked();
    if (r?.ok) renderExtensions(await api.ext.list());
  });
  api.onExtensions(renderExtensions);
}

/* ---------------- 启动 ---------------- */

(async function boot() {
  bindCommon();
  const ctx = await api.context();

  if (type === 'extensions') {
    $('view-extensions').hidden = false;
    bindExtensions();
    renderExtensions(ctx.extensions);
  } else {
    $('view-downloads').hidden = false;
    bindDownloads();
    renderDownloads(ctx.downloads);
  }
})();
