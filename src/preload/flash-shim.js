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

/* 版本必须报 **31.x**，不能报 32 —— 这是查了站点脚本之后改的，不是保险起见。
 *
 * webres.61.com 的 swfobject.js（SWFObject 1.x 定制版）里有这么一段：
 *
 *     checkUpgrade(a) {
 *       if (getPlayerVersion().major === 32) {
 *         if (window.top !== window.self) return false;
 *         else { this.upgrade(a); return true; }      // ← 把播放器容器换成升级 iframe
 *       } else {
 *         var b = navigator.plugins["Shockwave Flash"];
 *         if (!/.*\.dll$/i.test(b.filename) && !/.*\.plugin$/i.test(b.filename)) {
 *           this.upgrade(a); return true;
 *         }
 *       }
 *     }
 *
 * 也就是说：报 32 会被当成「Adobe 已停服的那个 EOL 版本」，容器里的影片被
 * 直接替换成「请升级 Flash」的 iframe，游戏压根不会被插入；而不报 32 时，
 * 它还会再检查 plugin.filename 必不必须以 .dll / .plugin 结尾 —— 报
 * internal-not-available 同样会被判成不合格。
 *
 * 两处都按真实 Windows 上 Flash 31 的特征来：版本 31.0 r175，
 * filename = NPSWF32_31_0_0_175.dll。 */
const FLASH_VERSION = '31.0.0.175';
/* 真实 Flash Player 的 plugin.description 不是点分版本号，而是
   "Shockwave Flash 31.0 r175" —— 这一点决定了站点能不能判定"已装 Flash"：
   swfobject 2.x 用正则 /^.*\s+(\S+\s+\S+$)/ 从 description 里抠出「末两段」，
   再按 \. 与字母切出 major/minor/revision。若 description 写成
   "Shockwave Flash 31.0.0.175"，抠出来就是 "Flash 31.0.0.175"，
   parseInt("Flash") = NaN → hasFlashPlayerVersion() 恒为 false →
   embedSWF 走「未装 Flash」分支，只把容器显示出来、不插入影片。 */
const FLASH_VERSION_DESC = `Shockwave Flash ${FLASH_VERSION.split('.')[0]}.${FLASH_VERSION.split('.')[1]} r${FLASH_VERSION.split('.')[3]}`;
/* Windows 上 Flash 的插件文件名长这样；SWFObject 1.x 用它判断"这是不是
   一个真的 Flash 安装"（见上面的 checkUpgrade）。 */
const FLASH_PLUGIN_FILENAME = `NPSWF${FLASH_VERSION.split('.')[0]}_${FLASH_VERSION.replace(/\./g, '_')}.dll`;

module.exports = String.raw`
(function () {
  if (window.__inkFlashShimInstalled) return;
  Object.defineProperty(window, '__inkFlashShimInstalled', { value: true, enumerable: false });

  var VERSION = '${FLASH_VERSION}';
  var VERSION_COMMAS = VERSION.replace(/\./g, ',');
  var VERSION_DESC = '${FLASH_VERSION_DESC}';
  var VERSION_SHORT = VERSION_DESC;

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
    filename: '${FLASH_PLUGIN_FILENAME}',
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
     有些门户直接调用 window.swfobject.embedSWF()，若它自己的 swfobject.js
     没加载成功（http 资源被拦、CDN 挂了），页面会静默白屏：容器在、影片
     不在。这里给一份**真会插入元素**的最小实现 —— 生成的
     <object type="application/x-shockwave-flash"> 正好是 Ruffle polyfill
     认可的形状，所以后续接管不受影响。
     注意：站点自己的 swfobject.js 会在本脚本之后加载并覆盖它，这是有意的，
     真实实现永远优先于这份兜底。 */
  function buildObject(id, src, width, height, params, attrs) {
    var obj = document.createElement('object');
    obj.setAttribute('type', 'application/x-shockwave-flash');
    obj.setAttribute('data', src);
    obj.setAttribute('id', id || '');
    obj.setAttribute('name', id || '');
    obj.setAttribute('width', String(width || '100%'));
    obj.setAttribute('height', String(height || '100%'));
    if (attrs) for (var ak in attrs) { try { obj.setAttribute(ak, attrs[ak]); } catch (e) {} }
    var p = params || {};
    for (var pk in p) {
      if (pk === 'movie') continue;
      if (p[pk] === undefined || p[pk] === null) continue;
      var param = document.createElement('param');
      param.setAttribute('name', pk);
      param.setAttribute('value', String(p[pk]));
      obj.appendChild(param);
    }
    return obj;
  }

  function mountInto(target, node) {
    var el = typeof target === 'string' ? document.getElementById(target) : target;
    if (!el) return null;
    if (el.parentNode) el.parentNode.replaceChild(node, el);
    return node;
  }

  if (!window.swfobject) {
    var parts = VERSION.split('.').map(Number);
    window.swfobject = {
      getFlashPlayerVersion: function () {
        return { major: parts[0], minor: parts[1], release: parts[3], revision: parts[3], toString: function () { return VERSION; } };
      },
      hasFlashPlayerVersion: function (need) {
        var n = String(need).split('.').map(Number);
        for (var i = 0; i < 3; i++) {
          if ((parts[i] || 0) > (n[i] || 0)) return true;
          if ((parts[i] || 0) < (n[i] || 0)) return false;
        }
        return true;
      },
      ua: { pv: parts, w3: true, ie: false, win: true, mac: false, wk: 0 },
      embedSWF: function (src, id, width, height, ver, xiSwfUrl, params, attrs, cb) {
        var obj = buildObject(id, src, width, height, params, attrs);
        var done = mountInto(id, obj);
        if (done && params && params.wmode) {
          try { done.style.display = 'block'; } catch (e) {}
        }
        if (typeof cb === 'function') cb({ success: Boolean(done), id: id, ref: done });
        return done;
      },
      createSWF: function (attrs, params, id) {
        var obj = buildObject(id || (attrs && attrs.id), attrs && attrs.data, attrs && attrs.width, attrs && attrs.height, params, attrs);
        return mountInto(id || (attrs && attrs.id), obj);
      },
      getObjectById: function (id) { return document.getElementById(id); },
      registerObject: function () {},
      removeSWF: function (id) {
        var el = document.getElementById(id);
        if (el && el.parentNode) el.parentNode.removeChild(el);
      }
    };
  }
})();
`;
