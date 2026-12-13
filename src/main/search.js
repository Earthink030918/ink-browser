'use strict';

/** 可选搜索引擎（设置页展示顺序即此顺序）。 */
const ENGINES = {
  bing: {
    id: 'bing',
    label: 'Bing',
    search: 'https://www.bing.com/search?q=%s',
    suggest: 'https://www.bing.com/osjson.aspx?query=%s',
    icon: 'bing'
  },
  google: {
    id: 'google',
    label: 'Google',
    search: 'https://www.google.com/search?q=%s',
    suggest: '',
    icon: 'google'
  },
  duckduckgo: {
    id: 'duckduckgo',
    label: 'DuckDuckGo',
    search: 'https://duckduckgo.com/?q=%s',
    suggest: '',
    icon: 'duckduckgo'
  },
  yahoo: {
    id: 'yahoo',
    label: 'Yahoo',
    search: 'https://search.yahoo.com/search?p=%s',
    suggest: '',
    icon: 'yahoo'
  },
  wikipedia: {
    id: 'wikipedia',
    label: 'Wikipedia',
    search: 'https://zh.wikipedia.org/w/index.php?search=%s',
    suggest: '',
    icon: 'wikipedia'
  }
};

function isProbablyUrl(input) {
  const s = String(input || '').trim();
  if (!s) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return true;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(s)) return true;
  // 域名：含点且无空格，且 TLD 至少两位
  if (!/\s/.test(s) && /^[^\s/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(s)) return true;
  return false;
}

function normalizeUrl(input) {
  let s = String(input || '').trim();
  if (!s) return 'ink://newtab';
  if (/^ink:\/\//i.test(s)) return s;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[a-z]:\\/i.test(s)) return s;
  if (/^[a-z]:\\/i.test(s)) return 'file:///' + s.replace(/\\/g, '/');
  return 'https://' + s;
}

/**
 * 把地址栏输入解析成最终 URL：能当网址就当网址，否则走当前搜索引擎。
 */
function resolveInput(input, engineId) {
  const s = String(input || '').trim();
  if (!s) return 'ink://newtab';
  if (/^ink:\/\//i.test(s)) return s;
  if (isProbablyUrl(s)) return normalizeUrl(s);
  const engine = ENGINES[engineId] || ENGINES.bing;
  return engine.search.replace('%s', encodeURIComponent(s));
}

function engineList() {
  return Object.values(ENGINES).map(({ id, label, icon }) => ({ id, label, icon }));
}

module.exports = { ENGINES, engineList, resolveInput, normalizeUrl, isProbablyUrl };
