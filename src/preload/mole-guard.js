'use strict';

/**
 * 摩尔微端守卫层 / 降载层（主世界注入）。
 *
 * 移植自安卓微端 `src/web/shell.html`，逐段对应关系：
 *
 *   Android shell.html                          →  这里
 *   ─────────────────────────────────────────────────────────────────
 *   0.2 渲染分辨率预算（钳制 devicePixelRatio） →  buildPre(): DPR 预算
 *   0.3 __moleSetBudget（运行时降载 + 1px 抖动）→  __inkSetBudget
 *   0.4 __molePurgeTex（无损纹理回收）          →  __inkPurgeTex
 *   0.5 文本度量记忆化（measureText）           →  buildPre(): textCache
 *   1)  console 接管（分级 + 批量）             →  buildPre(): consoleQuiet
 *   4.5 软键盘 / 输入法守卫                     →  buildPost(): 键盘守卫
 *
 * **两段式注入**是桌面端必须的、与安卓不同的地方：
 *   Ruffle 在**创建播放器时**读一次 `window.devicePixelRatio` 决定 canvas
 *   后备缓冲大小，之后每个 tick 还会再读（用来判断是否重建渲染目标）。
 *   所以钳制必须早于 ruffle.js；而键盘守卫要包装 RufflePlayer 原型的
 *   `openVirtualKeyboard`，只能晚于 ruffle.js。安卓没有这个先后问题
 *   （它自己在同一份 HTML 里按顺序写死）。
 *
 * 刻意**不搬**的部分写在文件末尾，别顺手补上。
 */

/* ==================================================================
 * 第一段：必须在 ruffle.js 之前
 * ================================================================== */
function buildPre(cfg) {
  const budget = Number(cfg && cfg.dprBudget) || 0;
  const textCache = !(cfg && cfg.textCache === false);
  const consoleQuiet = !(cfg && cfg.consoleQuiet === false);

  return String.raw`
(function () {
  if (window.__inkPerf) return;

  var PERF = {
    dprBudget: ${JSON.stringify(budget)},
    dprRaw: 1,
    dprNow: 1,
    dprCapApplied: false,
    textHits: 0,
    textMiss: 0,
    textPass: 0,
    textPatched: 'none',
    consoleDropped: 0,
    purges: 0,
    lastPurgeAt: 0
  };
  try {
    Object.defineProperty(window, '__inkPerf', { value: PERF, enumerable: false });
  } catch (e) {}

  PERF.dprRaw = window.devicePixelRatio || 1;
  window.__inkDprRaw = PERF.dprRaw;

  /* ---------------- 1) 渲染分辨率预算 ----------------
     Ruffle 用 'window.devicePixelRatio' 决定 canvas 后备缓冲尺寸：
       后备像素 = CSS 尺寸 x DPR²
     高分屏（Windows 125% / 150% / 200% 缩放）上 DPR 是 1.25~2.5，
     一块 960x560 的 Flash 舞台会被光栅化成 1920x1120 ~ 2400x1400，
     而 Flash 时代的位图素材本来就只有几百像素 —— 多出来的全是白烧的
     GPU/CPU 像素填充与纹理带宽，这就是「风扇突然狂转、键盘烫、掉帧」。
     安卓侧同一个问题（4.5K 手机 DPR 3.5 → 350 万像素），解法是给
     Ruffle 喂一个被钳制过的 devicePixelRatio，并在容器尺寸变化时让它
     重建渲染目标。

     桌面端的实现要点（与安卓的差异）：
       · **下限是 1.0**，即 canvas 永不低于 CSS 像素尺寸 —— 也就是
         绝不降采样、绝不让画面发虚，只砍掉「超过原生分辨率」的超采样。
         安卓下限是 0.7（它要救 GPU 内存崩溃），桌面不需要。
       · getter 必须**记忆化**：Ruffle 每个 tick 都读这个值，若每次现算
         就要读一次布局（强制同步重排），反而更慢 —— 安卓 1.1.4 踩过。
       · 返回值必须**恒定**：两次读出差一个 ulp，Ruffle 就会重建整块渲染
         目标与全部位图纹理，表现是「猛地卡一下」。
     失效点只有三个：window resize、预算变更、显式 __inkRefreshArea()。 */
  if (PERF.dprBudget > 0) {
    var dprValue = 0;
    var shownArea = 0;
    var MAXCAP = PERF.dprRaw;
    var FLOOR = 1;          // 不低于 CSS 分辨率 = 不降采样
    var rafPending = false;

    function playerEl() {
      try {
        return document.querySelector('ruffle-player,ruffle-embed,ruffle-object');
      } catch (e) { return null; }
    }

    function measureArea() {
      var w = 0, h = 0;
      try {
        var el = playerEl();
        if (!el) el = document.querySelector('object,embed');
        if (el) {
          var r = el.getBoundingClientRect();
          w = r.width; h = r.height;
          if (!(w > 1 && h > 1)) {
            w = parseInt(el.getAttribute('width'), 10) || 0;
            h = parseInt(el.getAttribute('height'), 10) || 0;
          }
        }
      } catch (e) {}
      if (!(w > 1 && h > 1)) { w = 960; h = 560; }
      shownArea = w * h;
      return shownArea;
    }

    function computeNow() {
      if (!shownArea) measureArea();
      if (!(shownArea > 0)) return MAXCAP;
      var byBudget = Math.sqrt(PERF.dprBudget / shownArea);
      var v = Math.min(MAXCAP, byBudget);
      return Math.max(FLOOR, v);
    }

    function compute() {
      if (dprValue) return dprValue;
      var v = computeNow();
      if (v > 0) dprValue = v;
      return v;
    }

    window.__inkRefreshArea = function () {
      dprValue = 0;
      shownArea = 0;
      return compute();
    };

    /* 预算运行时调整（降载 / 恢复）。force = 尺寸不变也重建渲染目标，
       语义与安卓 __moleSetBudget(px, force) 一致。 */
    window.__inkSetBudget = function (px, force) {
      try {
        px = Number(px);
        if (!isFinite(px) || px <= 0) return false;
        var changed = px !== PERF.dprBudget;
        PERF.dprBudget = px;
        if (!changed && !force) return true;
        dprValue = 0;
        nudge(force);
        return true;
      } catch (e) { return false; }
    };

    /* 「+1px → 下一帧还原」：Ruffle 只在容器尺寸变化时才重读 DPR 并重建
       渲染目标。抖动量 1px、只存在一帧，肉眼不可见。 */
    function nudge(force) {
      try {
        var el = playerEl();
        if (!el) return false;
        var r = el.getBoundingClientRect();
        if (!(r.width > 1)) return false;
        var prevW = el.style.getPropertyValue('width');
        var prevP = el.style.getPropertyPriority('width');
        el.style.setProperty('width', Math.round(r.width) + 1 + 'px', 'important');
        var restored = false;
        function restore() {
          if (restored) return;
          restored = true;
          try {
            if (prevW) el.style.setProperty('width', prevW, prevP || '');
            else el.style.removeProperty('width');
          } catch (e) {}
        }
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(function () { requestAnimationFrame(restore); });
        }
        setTimeout(restore, 120);
        return true;
      } catch (e) { return false; }
    }

    window.__inkNudge = nudge;

    try {
      Object.defineProperty(window, 'devicePixelRatio', {
        configurable: true,
        get: function () { return compute(); }
      });
      PERF.dprCapApplied = true;
    } catch (e) { /* 定义失败则不受约束，功能不受影响 */ }

    /* resize：尺寸变了要重算，但防抖 —— 拖动窗口时 resize 是连发的，
       每一下都重建渲染目标是纯亏。 */
    function invalidate() {
      dprValue = 0;
      shownArea = 0;
    }
    window.addEventListener('resize', function () {
      if (rafPending) return;
      rafPending = true;
      setTimeout(function () { rafPending = false; invalidate(); }, 180);
    }, { passive: true });

    /* 播放器元素出现后补测一次：注入时机早于播放器创建，首次可能用的是
       页面里 object/embed 的尺寸或 960x560 兜底。 */
    var tries = 0;
    (function waitPlayer() {
      if (playerEl()) { invalidate(); PERF.dprNow = compute(); return; }
      if (tries++ < 40) setTimeout(waitPlayer, 150);
    })();

    PERF.dprNow = compute();
  }

  /* ---------------- 2) 文本度量记忆化 ----------------
     安卓 0.5 段逐行核对过 Ruffle 源码，结论同样适用于桌面：
       · Canvas 字体渲染器 has_kerning_info() = true，于是 core 在每次
         文本布局时对**每一对相邻字符**算三次 measure_text：
             字距 = 左字宽 + 右字宽 - 两字宽
         一屏 600 个汉字 ≈ 1800 次 measure_text，而每次都要跨
         wasm → JS 边界再走整条字体 shaping 栈。聊天框每来一条新消息、
         光标闪一下、列表滚一格，整行重排 —— 这个量级是**持续**发生的。
       · 缓存只对长度 ≤ 8 的短串生效（Ruffle 只用单字/双字算宽度与字距），
         长串原样透传；key 带上 ctx.font，不同字号字重互不串味。
       · TextMetrics 是快照对象，复用同一个实例读到的是同一组数值 ——
         所以返回值与原来**逐像素一致**，不是「改画质」。
       · 命中率由 __inkPerfState().textHitRate 暴露，能一眼确认生效与否。 */
  if (${JSON.stringify(textCache)}) {
    (function () {
      var MAX_ENTRIES = 4096;
      var MAX_LEN = 8;
      var cache = new Map();
      var wrapped = [];

      function wrap(proto) {
        if (!proto || typeof proto.measureText !== 'function') return false;
        if (proto.__inkMeasurePatched) return true;
        var orig = proto.measureText;
        proto.measureText = function (text) {
          var s, font;
          try {
            s = typeof text === 'string' ? text : String(text);
            if (!s || s.length > MAX_LEN) { PERF.textPass++; return orig.call(this, text); }
            font = this.font;
          } catch (e) {
            return orig.call(this, text);
          }
          var k = font + '\u0001' + s;
          var c = cache.get(k);
          if (c !== undefined) { PERF.textHits++; return c; }
          var m = orig.call(this, text);
          PERF.textMiss++;
          if (cache.size >= MAX_ENTRIES) cache.clear();
          cache.set(k, m);
          return m;
        };
        proto.__inkMeasurePatched = 1;
        return true;
      }

      try {
        if (wrap(window.OffscreenCanvasRenderingContext2D && window.OffscreenCanvasRenderingContext2D.prototype)) wrapped.push('offscreen');
      } catch (e) {}
      try {
        if (wrap(window.CanvasRenderingContext2D && window.CanvasRenderingContext2D.prototype)) wrapped.push('canvas');
      } catch (e) {}
      PERF.textPatched = wrapped.join('+') || 'none';

      /* 字体延迟映射的兜底：字体就绪前算出的度量不留存在缓存里 */
      try {
        if (document.fonts && document.fonts.ready && document.fonts.ready.then) {
          document.fonts.ready.then(function () { cache.clear(); });
        }
      } catch (e) {}

      window.__inkTextClear = function () { cache.clear(); };
    })();
  }

  /* ---------------- 3) console 静音（分级） ----------------
     安卓 1.1.4 的结论：Ruffle 在 warn 级别下丢弃的 log/info/debug 数量
     最大，而旧实现无论哪一级都先把所有参数 String() 拼成串、再跑正则。
     桌面端同样白烧：每一条都要跨 wasm → JS 边界把参数转成字符串，再进
     主进程的 console 管道。这里只掐掉 log/info/debug，warn/error 全部保留
     —— 排障靠的正是后者。 */
  if (${JSON.stringify(consoleQuiet)}) {
    (function () {
      var names = ['log', 'info', 'debug'];
      for (var i = 0; i < names.length; i++) {
        (function (k) {
          var orig = console[k];
          if (typeof orig !== 'function') return;
          console[k] = function () {
            PERF.consoleDropped++;
            return undefined;
          };
        })(names[i]);
      }
    })();
  }

  window.__inkPerfState = function () {
    var total = PERF.textHits + PERF.textMiss;
    return {
      dprBudget: PERF.dprBudget,
      dprRaw: +Number(PERF.dprRaw).toFixed(2),
      dprNow: +Number(window.devicePixelRatio).toFixed(2),
      dprCapApplied: PERF.dprCapApplied,
      textPatched: PERF.textPatched,
      textHits: PERF.textHits,
      textMiss: PERF.textMiss,
      textHitRate: total ? +(PERF.textHits / total).toFixed(3) : 0,
      consoleDropped: PERF.consoleDropped,
      purges: PERF.purges,
      lastPurgeAt: PERF.lastPurgeAt
    };
  };
})();
`;
}

/* ==================================================================
 * 第二段：必须在 ruffle.js 之后
 * ================================================================== */
function buildPost(cfg) {
  const purgeGapMs = Number(cfg && cfg.purgeGapMs) || 240000;
  return String.raw`
(function () {
  if (window.__inkGuardInstalled) return;
  try {
    Object.defineProperty(window, '__inkGuardInstalled', { value: true, enumerable: false });
  } catch (e) { return; }

  var PERF = window.__inkPerf || { purges: 0, lastPurgeAt: 0 };
  var state = {
    kbNormalized: 0,
    kbFocusSync: 0,
    focusRestores: 0
  };

  function playerEl() {
    try {
      return document.querySelector('ruffle-player,ruffle-embed,ruffle-object');
    } catch (e) { return null; }
  }

  /* ==================================================================
   * 1) 键盘守卫 —— 输入框必须在视口内，且必须能同步拿到焦点
   * ------------------------------------------------------------------
   * 与安卓 4.5 段同源：Ruffle 把 #virtual-keyboard 放在 absolute /
   * top:-100px，也就是视口之外。父级一旦是 overflow:hidden，浏览器聚焦
   * 这个元素时无法把它滚进可视区，focus 会被立刻丢弃 —— 而 Ruffle 的
   * 文字输入完全依赖这个输入框持有焦点：它收不到 focus，keydown 就进不了
   * SWF 的文本框。
   *
   * 落到用户眼里的就是：密码框看着能打字（圆点也在走），但实际进 SWF 的
   * 字符少了/错了，于是「密码明明对，就是登不上」。这不是字体问题，
   * 也不是去重问题 —— 是焦点问题。
   *
   * 样式只在第一次接管时写一遍（安卓 1.1.4：每次 focus 都重写 20 条
   * !important 会白付一次样式失效，而点输入框是最高频操作）。
   * ================================================================== */
  function normalizeKb(el) {
    if (!el || el.__inkKbFixed) return;
    el.__inkKbFixed = 1;
    try {
      var st = el.style;
      st.setProperty('position', 'fixed', 'important');
      st.setProperty('left', '0', 'important');
      st.setProperty('top', '0', 'important');
      st.setProperty('width', '1px', 'important');
      st.setProperty('height', '1px', 'important');
      st.setProperty('min-width', '0', 'important');
      st.setProperty('min-height', '0', 'important');
      st.setProperty('padding', '0', 'important');
      st.setProperty('border', '0', 'important');
      st.setProperty('margin', '0', 'important');
      st.setProperty('opacity', '0.01', 'important');
      st.setProperty('z-index', '2147483000', 'important');
      st.setProperty('pointer-events', 'none', 'important');
      st.setProperty('font-size', '16px', 'important');
      st.setProperty('color', 'transparent', 'important');
      st.setProperty('background', 'transparent', 'important');
      st.setProperty('-webkit-text-fill-color', 'transparent', 'important');
      st.setProperty('caret-color', 'transparent', 'important');
      st.setProperty('overflow', 'hidden', 'important');
      st.setProperty('resize', 'none', 'important');
      state.kbNormalized++;
    } catch (e) {}
    try {
      el.setAttribute('type', 'text');
      el.setAttribute('autocomplete', 'off');
      el.setAttribute('autocorrect', 'off');
      el.setAttribute('spellcheck', 'false');
      el.removeAttribute('autocapitalize');
      el.removeAttribute('inputmode');
    } catch (e) {}
  }

  function patchOpenVirtualKeyboard(p) {
    var proto = null;
    try { proto = Object.getPrototypeOf(p); } catch (e) {}
    if (!proto || proto.__inkKbPatched) return;
    var orig = proto.openVirtualKeyboard;
    if (typeof orig !== 'function') return;
    proto.__inkKbPatched = 1;
    proto.openVirtualKeyboard = function () {
      try {
        var el = this && this.virtualKeyboard;
        if (!el) {
          var root = this && this.shadowRoot;
          el = root && root.getElementById && root.getElementById('virtual-keyboard');
        }
        if (el) {
          normalizeKb(el);
          try { el.focus({ preventScroll: true }); } catch (e2) { try { el.focus(); } catch (e3) {} }
          var sr = this && this.shadowRoot;
          var docActive = document.activeElement === this || (sr && sr.activeElement === el);
          if (docActive) {
            state.kbFocusSync++;
            return;   /* 已经拿到焦点，不再走 Ruffle 的延时分支 */
          }
        }
      } catch (e) {}
      return orig.apply(this, arguments);
    };
  }

  var kbActive = false;
  var lastRestore = 0;

  function kbElement() {
    var p = playerEl();
    if (!p) return null;
    try {
      if (p.virtualKeyboard) return p.virtualKeyboard;
      var sr = p.shadowRoot;
      if (sr && sr.getElementById) return sr.getElementById('virtual-keyboard');
    } catch (e) {}
    return null;
  }

  document.addEventListener('focusin', function (e) {
    var t = e.target;
    var kb = kbElement();
    if (kb && (t === kb)) { kbActive = true; return; }
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) {
      kbActive = true;
      return;
    }
    if (!kbActive) return;
    var now = Date.now();
    if (now - lastRestore < 120) return;
    lastRestore = now;
    setTimeout(function () {
      var el = kbElement();
      if (!el || document.hidden) return;
      try {
        el.focus({ preventScroll: true });
        state.focusRestores++;
      } catch (e2) {}
    }, 0);
  }, true);

  /* ==================================================================
   * 2) 无损纹理回收 —— 长跑卡死 / 长跑越来越烫的对症手段
   * ------------------------------------------------------------------
   * 与安卓 0.4 段同源：Ruffle 把已上传的位图纹理缓存在渲染器里，
   * AVM2 的 GC 只回收 ActionScript 对象，从不通知渲染后端释放纹理；
   * 长时间跑下来显存单调上涨，最后驱动反复丢上下文 —— 进程活着、
   * 日志在刷，画面却是死的（CPU 侧一切正常，所以抓不到崩溃）。
   *
   * 做法同样克制：预算、帧率、画质一个不动，只让 Ruffle 重走一遍
   * 「容器尺寸变化 → 重建渲染目标」的既有路径，旧上下文的纹理内存
   * 随之归还；AVM2 状态、Socket 连接、登录态全部保留 —— 不掉线不黑屏。
   *
   * 与安卓的差异：安卓由 Java 侧按显存闸位调用，这里由主进程的内存
   * 看护调用（见 main.js），也能手动 window.__inkPurgeTex() 触发。
   * ================================================================== */
  window.__inkPurgeTex = function (minGapMs) {
    try {
      if (document.hidden) return false;              /* 后台不重建渲染目标，纯亏 */
      var p = playerEl();
      if (!p) return false;
      /* 安卓 1.3.2：后台 Worker tick 期间动渲染目标是 arena already
         borrowed 的典型触发场景，一旦 panic 会话就没了。 */
      try { if (p.backgroundWorker) return false; } catch (e0) {}

      var gap = Number(minGapMs);
      if (!isFinite(gap) || gap <= 0) gap = ${JSON.stringify(purgeGapMs)};
      var now = Date.now();
      if (PERF.lastPurgeAt && now - PERF.lastPurgeAt < gap) return false;

      /* 先刷新面积缓存，再抖动「Ruffle 每帧都会读的那个值」。
         ------------------------------------------------------------------
         实测踩到的坑（第一版照搬安卓的 1px 宽度抖动，失败了）：
           安卓的抖动对象是自己排版的 #wrap，改它的宽高一定改变布局，
           ResizeObserver 必触发。桌面端不行 —— 播放器元素的尺寸由站点
           CSS 决定（多数是 width:100% / 绝对定位铺满），给它加 inline
           width 根本没改变布局盒子，Ruffle 的观察器一次都没响。
           实测证据：抖完 600ms 内 canvas 的 width/height 属性变更数为 0。
         桌面端真正可靠的抓手是 devicePixelRatio：Ruffle 的
           RuffleHandle::tick() 每个 tick 都会读一次这个值（安卓 1.1.4
           的注释里已核对过源码），读出与上次不同就重设 canvas 尺寸 +
           set_viewport_dimensions —— 也就是重建渲染目标。
         所以这里把预算临时乘 1.002（DPR 1.49 → 1.4915，画布宽 1434 → 1436，
         两像素），两帧后还原。抖动量与安卓的 1/960 同量级，肉眼不可见。 */
      var ok = false;
      try {
        if (typeof window.__inkSetBudget === 'function' && PERF.dprBudget > 0) {
          var base = PERF.dprBudget;
          window.__inkSetBudget(Math.round(base * 1.002), true);
          var back = false;
          var restoreBudget = function () {
            if (back) return;
            back = true;
            try { window.__inkSetBudget(base, true); } catch (e) {}
          };
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(function () { requestAnimationFrame(restoreBudget); });
          }
          setTimeout(restoreBudget, 160);
          ok = true;
        }
      } catch (e) {}

      if (!ok) {
        /* 没有预算层时的备用路径：直接对播放器元素做同样的 1px 抖动 */
        var r = p.getBoundingClientRect();
        if (!(r.width > 1)) return false;
        var prevW = p.style.getPropertyValue('width');
        var prevP = p.style.getPropertyPriority('width');
        p.style.setProperty('width', Math.round(r.width) + 1 + 'px', 'important');
        var done = false;
        var restore = function () {
          if (done) return;
          done = true;
          try {
            if (prevW) p.style.setProperty('width', prevW, prevP || '');
            else p.style.removeProperty('width');
          } catch (e) {}
        };
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(function () { requestAnimationFrame(restore); });
        }
        setTimeout(restore, 120);
        ok = true;
      }

      if (ok) {
        PERF.lastPurgeAt = now;
        PERF.purges = (PERF.purges || 0) + 1;
      }
      return ok;
    } catch (e) {
      return false;
    }
  };

  window.__inkGuardState = function () {
    var p = playerEl();
    return {
      kbNormalized: state.kbNormalized,
      kbFocusSync: state.kbFocusSync,
      focusRestores: state.focusRestores,
      purges: PERF.purges || 0,
      lastPurgeAt: PERF.lastPurgeAt || 0,
      hasPlayer: Boolean(p),
      hidden: document.hidden
    };
  };

  /* ==================================================================
   * 3) 输入通路：**什么都不做**
   * ------------------------------------------------------------------
   * 这条是刻意留白的，写清楚免得以后有人「顺手优化」出 bug。
   * 安卓侧那一整段 onInput / emit / 去重，存在的唯一原因是 WebView 的
   * 虚拟键盘会把 value 整段回灌，必须靠前缀 diff 还原增量；而它自己带的
   * 三个限流阈值（DUP_MS / SURGE_MAX / ECHO_MS）正是历史上「密码正确
   * 却登不上」的元凶。桌面端键盘事件直接进 Ruffle，没有回灌，没有需要
   * diff 的东西。在这里加任何 form 拦截、字符过滤、去重，都只会重新制造
   * 同一类丢字事故。
   * ================================================================== */

  /* 等播放器一出现就补上输入框规整与原型包装。Ruffle 建输入框是懒加载
     （第一次需要文字输入时才建），所以同时挂 MutationObserver ——
     但只在头 60 秒挂，且带子节点节流：常驻的全量 subtree 观察在
     登录页这种 DOM 一直在动的页面上是纯亏。 */
  var tries = 0;
  function hook() {
    var p = playerEl();
    if (!p) {
      if (tries++ < 60) setTimeout(hook, 300);
      return;
    }
    patchOpenVirtualKeyboard(p);
    var kb = kbElement();
    if (kb) normalizeKb(kb);
    else if (tries++ < 60) setTimeout(hook, 300);
  }

  hook();

  try {
    var pending = false;
    var mo = new MutationObserver(function () {
      if (pending) return;
      pending = true;
      setTimeout(function () {
        pending = false;
        var p = playerEl();
        if (p) patchOpenVirtualKeyboard(p);
        var kb = kbElement();
        if (kb) normalizeKb(kb);
      }, 120);
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(function () { mo.disconnect(); }, 60000);
  } catch (e) {}
})();
`;
}

module.exports = { buildPre, buildPost };
