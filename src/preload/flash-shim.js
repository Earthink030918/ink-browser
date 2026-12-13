'use strict';

/**
 * Flash 存在性伪装脚本（主世界，document-start 注入）。
 *
 * 为什么需要它：
 *   摩尔庄园官服/平行服的入口页是典型的 2010 年代 Flash 门户写法，
 *   加载前先用 JS 探测本机 Flash：
 *       navigator.plugins["Shockwave Flash"]
 *       navigator.mimeTypes["application/x-shockwave-flash"].enabledPlugin
 *       new ActiveXObject("ShockwaveFlash.ShockwaveFlash").GetVariable("$version")
 *       swfobject.hasFlashPlayerVersion("10.0.0")
 *   Chromium 没有 PPAPI Flash，这些探测全部返回假 → 页面直接跳到
 *   "请安装 Flash Player"，游戏根本没机会跑起来。
 *   Ruffle 是在 DOM 里替换 <embed>，探测发生在它之前，所以必须提前把
 *   "本机装了 Flash" 这件事伪造出来。
 *
 * 做法：把 navigator.plugins / navigator.mimeTypes 换成一份符合
 *   Flash Player 32 特征的假对象，并补齐 object/embed 上的老式 Flash
 *   控制方法（GetVariable / PercentLoaded / IsPlaying ...）。
 *   这些方法只有在 Ruffle 的 polyfill 真正接管后才会被替换成真实现，
 *   在此之前页面拿到的至少是一个"看起来正常"的返回值，不会抛异常。
 */

const FLASH_VERSION = '32.0.0.465';

module.exports = String.raw`
(function () {
  if (window.__inkFlashShimInstalled) return;
  Object.defineProperty(window, '__inkFlashShimInstalled', { value: true, enumerable: false });

  var VERSION = '${FLASH_VERSION}';
  var VERSION_COMMAS = VERSION.replace(/\./g, ',');
  var VERSION_DESC = 'Shockwave Flash ' + VERSION;
  var VERSION_SHORT = 'Shockwave Flash ' + VERSION.split('.')[0] + '.' + VERSION.split('.')[1] + ' r' + VERSION.split('.')[3];

  /* ---------- 伪造 Plugin / MimeType ---------- */

  function makeMimeType(type, suffixes, description) {
    var mime = {
      type: type,
      suffixes: suffixes,
      description: description,
      enabledPlugin: null
    };
    return mime;
  }

  var flashMime = makeMimeType('application/x-shockwave-flash', 'swf', 'Shockwave Flash');
  var flashFutureMime = makeMimeType('application/futuresplash', 'spl', 'FutureSplash Player');

  var flashPlugin = {
    0: flashMime,
    1: flashFutureMime,
    name: VERSION_SHORT,
    filename: 'internal-not-available',
    description: VERSION_DESC,
    length: 2,
    item: function (i) { return this[i] || null; },
    namedItem: function (n) {
      for (var i = 0; i < this.length; i++) if (this[i].type === n) return this[i];
      return null;
    }
  };

  flashMime.enabledPlugin = flashPlugin;
  flashFutureMime.enabledPlugin = flashPlugin;

  /* 一些站点还会看 PDF / Java 之类的条目来判断"这是个正常浏览器" */
  var pdfMime = makeMimeType('application/pdf', 'pdf', 'Portable Document Format');
  var pdfPlugin = {
    0: pdfMime,
    name: 'Chromium PDF Viewer',
    filename: 'internal-pdf-viewer',
    description: 'Portable Document Format',
    length: 1,
    item: function (i) { return this[i] || null; },
    namedItem: function (n) { return this[0] && this[0].type === n ? this[0] : null; }
  };
  pdfMime.enabledPlugin = pdfPlugin;

  function buildArray(entries, nameKey) {
    var arr = {};
    var i = 0;
    for (var key in entries) {
      arr[i] = entries[key];
      arr[key] = entries[key];
      i++;
    }
    arr.length = i;
    arr.item = function (idx) { return this[idx] || null; };
    arr.namedItem = function (n) { return this[n] || null; };
    arr.refresh = function () { /* noop */ };
    arr[Symbol.iterator] = function () {
      var self = this;
      var idx = 0;
      return {
        next: function () {
          if (idx >= self.length) return { done: true, value: undefined };
          return { done: false, value: self[idx++] };
        }
      };
    };
    return arr;
  }

  var pluginEntries = {};
  pluginEntries[VERSION_SHORT] = flashPlugin;
  pluginEntries['Shockwave Flash'] = flashPlugin;
  pluginEntries['Chromium PDF Viewer'] = pdfPlugin;

  var mimeEntries = {};
  mimeEntries['application/x-shockwave-flash'] = flashMime;
  mimeEntries['application/futuresplash'] = flashFutureMime;
  mimeEntries['application/pdf'] = pdfMime;

  var fakePlugins = buildArray(pluginEntries);
  var fakeMimeTypes = buildArray(mimeEntries);

  function defineNavProp(name, value) {
    try {
      Object.defineProperty(Navigator.prototype, name, {
        get: function () { return value; },
        configurable: true,
        enumerable: true
      });
    } catch (e) {
      try {
        Object.defineProperty(navigator, name, { get: function () { return value; }, configurable: true });
      } catch (e2) {}
    }
  }

  defineNavProp('plugins', fakePlugins);
  defineNavProp('mimeTypes', fakeMimeTypes);

  /* ---------- ActiveX 探测（IE 时代写法，部分老门户还在用） ---------- */

  if (typeof window.ActiveXObject === 'undefined') {
    window.ActiveXObject = function (type) {
      if (typeof type === 'string' && /shockwaveflash/i.test(type)) {
        return {
          GetVariable: function (name) {
            if (String(name).toLowerCase() === '$version') return 'WIN ' + VERSION_COMMAS;
            return null;
          },
          PercentLoaded: function () { return 100; },
          IsPlaying: function () { return true; },
          SetVariable: function () { return true; },
          Play: function () { return true; },
          StopPlay: function () { return true; },
          TotalFrames: function () { return 1; }
        };
      }
      throw new Error('Automation server can\'t create object');
    };
  }

  /* ---------- object / embed 上的老式 Flash 接口 ---------- */

  var flashApi = {
    GetVariable: function (name) {
      if (String(name).toLowerCase() === '$version') return 'WIN ' + VERSION_COMMAS;
      return null;
    },
    SetVariable: function () { return true; },
    PercentLoaded: function () { return 100; },
    IsPlaying: function () { return true; },
    TotalFrames: function () { return 1; },
    CurrentFrame: function () { return 1; },
    GotoFrame: function () { return true; },
    GotoLabel: function () { return true; },
    Play: function () { return true; },
    StopPlay: function () { return true; },
    Rewind: function () { return true; },
    Zoom: function () {},
    Pan: function () {},
    SetZoomRect: function () {},
    LoadMovie: function () { return true; },
    TCallFrame: function () {},
    TCallLabel: function () {},
    TGotoFrame: function () {},
    TGotoLabel: function () {},
    TCurrentFrame: function () { return 1; },
    TCurrentLabel: function () { return ''; },
    TPlay: function () {},
    TStopPlay: function () {},
    TSetProperty: function () {},
    TGetProperty: function () { return 0; }
  };

  [window.HTMLObjectElement, window.HTMLEmbedElement].forEach(function (Ctor) {
    if (!Ctor || !Ctor.prototype) return;
    Object.keys(flashApi).forEach(function (key) {
      if (key in Ctor.prototype) return;
      try {
        Object.defineProperty(Ctor.prototype, key, {
          value: flashApi[key],
          configurable: true,
          writable: true
        });
      } catch (e) {}
    });
  });

  /* ---------- swfobject 兜底 ----------
     有些门户直接调用 window.swfobject.getFlashPlayerVersion()，
     若脚本自身没加载成功会抛错，这里给一份最小实现。 */
  if (!window.swfobject) {
    var parts = VERSION.split('.').map(Number);
    window.swfobject = {
      getFlashPlayerVersion: function () {
        return { major: parts[0], minor: parts[1], release: parts[2], revision: parts[3], toString: function () { return VERSION; } };
      },
      hasFlashPlayerVersion: function (need) {
        var n = String(need).split('.').map(Number);
        for (var i = 0; i < 3; i++) {
          if ((parts[i] || 0) > (n[i] || 0)) return true;
          if ((parts[i] || 0) < (n[i] || 0)) return false;
        }
        return true;
      },
      ua: {},
      embedSWF: function () { return null; },
      registerObject: function () {},
      createSWF: function () { return null; },
      removeSWF: function () {}
    };
  }
})();
`;
