'use strict';

const api = window.inkInternal;
const q = document.getElementById('q');
const form = document.getElementById('searchForm');
const tilesEl = document.getElementById('tiles');

const ENGINES = {
  bing: { label: 'Bing', color: '#0b7d73', letter: 'b' },
  google: { label: 'Google', color: '#4285f4', letter: 'G' },
  duckduckgo: { label: 'DuckDuckGo', color: '#de5833', letter: 'D' },
  yahoo: { label: 'Yahoo', color: '#6001d2', letter: 'Y' },
  wikipedia: { label: 'Wikipedia', color: '#3a3a3a', letter: 'W' }
};

const TILES = [
  {
    label: '摩尔庄园 官服',
    url: 'http://mole.61.com/',
    bg: 'linear-gradient(135deg,#ff9a5a,#ff6b6b)',
    glyph: '摩'
  },
  {
    label: '摩尔庄园 平行服',
    url: 'https://mole.61player.com/',
    bg: 'linear-gradient(135deg,#6f8bf0,#8f6bf2)',
    glyph: '平'
  },
  {
    label: '哔哩哔哩',
    url: 'https://www.bilibili.com',
    bg: 'linear-gradient(135deg,#fb7299,#e8506f)',
    glyph: 'B'
  },
  {
    label: '百度',
    url: 'https://www.baidu.com',
    bg: 'linear-gradient(135deg,#4e6ef2,#2b4bdc)',
    glyph: '百'
  },
  {
    label: 'GitHub',
    url: 'https://github.com',
    bg: 'linear-gradient(135deg,#3a3a44,#17171c)',
    glyph: 'G'
  },
  {
    label: 'Wikipedia',
    url: 'https://zh.wikipedia.org',
    bg: 'linear-gradient(135deg,#8a8a95,#4a4a52)',
    glyph: 'W'
  },
  {
    label: '知乎',
    url: 'https://www.zhihu.com',
    bg: 'linear-gradient(135deg,#0f88eb,#0a6fc2)',
    glyph: '知'
  },
  {
    label: '打开本地 SWF',
    action: 'swf',
    bg: 'linear-gradient(135deg,#f0b400,#e08800)',
    glyph: '⚡'
  }
];

function renderTiles() {
  const frag = document.createDocumentFragment();
  for (const t of TILES) {
    const el = document.createElement('a');
    el.className = 'tile';
    el.href = '#';
    el.title = t.label;

    const icon = document.createElement('span');
    icon.className = 'icon';
    icon.style.background = t.bg;
    icon.textContent = t.glyph;

    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = t.label;

    el.append(icon, label);
    el.addEventListener('click', (e) => {
      e.preventDefault();
      if (t.action === 'swf') api.app.openSwf();
      else api.navigate(t.url);
    });
    frag.appendChild(el);
  }
  tilesEl.replaceChildren(frag);
}

function applyEngine(id) {
  const meta = ENGINES[id] || ENGINES.bing;
  q.placeholder = `使用 ${meta.label} 搜索，或者输入网址`;
  const ico = document.getElementById('engineIco');
  ico.innerHTML = `<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="6" fill="${meta.color}"/><text x="12" y="17" text-anchor="middle" font-size="12" font-weight="700" fill="#fff" font-family="system-ui">${meta.letter}</text></svg>`;
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const value = q.value.trim();
  if (!value) return;
  api.navigate(value);
  q.value = '';
});

(async function boot() {
  renderTiles();
  try {
    const settings = await api.settings.get();
    applyEngine(settings.searchEngine);
    api.onSettings((next) => applyEngine(next.searchEngine));
  } catch {
    applyEngine('bing');
  }
  q.focus();
})();
