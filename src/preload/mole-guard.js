'use strict';

/**
 * 摩尔微端守卫层（主世界，Ruffle 加载后注入）。
 *
 * 移植自安卓微端 `src/web/shell.html`：
 *   · 4.5 软键盘 / 输入法守卫  → 这里的「键盘守卫」
 *   · 0.4 无损纹理回收         → 这里的「回收机制」
 *
 * 只搬**与平台无关的原理**，不搬安卓特有的那套限流阈值。原因写在每一段
 * 注释里：安卓那三个丢字阈值（DUP_MS / SURGE_MS / ECHO_MAX）是为「WebView
 * 虚拟键盘把 value 整段回灌」设计的，桌面端没有那条通路，照搬过来只会
 * 变成纯粹的丢字风险 —— 而「密码正确却登不上」正是丢字造成的。
 */

const SOURCE = String.raw`
(function () {
  if (window.__inkGuardInstalled) return;
  try {
    Object.defineProperty(window, '__inkGuardInstalled', { value: true, enumerable: false });
  } catch (e) { return; }

  var state = {
    kbNormalized: 0,   // 输入框被规整过几次
    kbFocusSync: 0,    // 手势栈内同步拿到焦点的次数
    focusRestores: 0,  // 焦点被抢走后抢回的次数
    purges: 0,         // 纹理回收次数
    lastPurgeAt: 0
  };
  window.__inkGuardState = function () {
    var p = playerEl();
    return {
      kbNormalized: state.kbNormalized,
      kbFocusSync: state.kbFocusSync,
      focusRestores: state.focusRestores,
      purges: state.purges,
      lastPurgeAt: state.lastPurgeAt,
      hasPlayer: Boolean(p),
      hidden: document.hidden
    };
  };

  function playerEl() {
    try {
      return document.querySelector('ruffle-player,ruffle-embed,ruffle-object');
    } catch (e) { return null; }
  }

  /* ==================================================================
   * 1) 键盘守卫 —— 输入框必须在视口内，且必须能同步拿到焦点
   * ------------------------------------------------------------------
   * 安卓侧的现象是「点输入框，键盘弹一下就缩回」。桌面浏览器不弹软键盘，
   * 但**同一条链上的第二个环节照样会坏**：Ruffle 把 #virtual-keyboard 放在
   * absolute / top:-100px，也就是视口之外。父级一旦是 overflow:hidden，
   * 浏览器聚焦这个元素时无法把它滚进可视区，focus 会被立刻丢弃 ——
   * 而 Ruffle 的文字输入完全依赖这个输入框持有焦点：它收不到 focus，
   * keydown 就进不了 SWF 的文本框。
   *
   * 落到用户眼里的就是：密码框看着能打字（圆点也在走），但实际进 SWF 的
   * 字符少了/错了，于是「密码明明对，就是登不上」。这不是字体问题，
   * 也不是去重问题 —— 是焦点问题。
   *
   * 处置：把它改成视口内 fixed 的 1px 元素。opacity 不能用 0（部分环境会
   * 判成不可见而拒绝聚焦），0.01 视觉上等价于看不见。pointer-events 关掉，
   * 避免这块 1px 抢走左上角的点击；Ruffle 是 programmatic focus，不需要它
   * 可点。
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
  }

  /* Ruffle 的 openVirtualKeyboard 在 has_focus() 为假时走 setTimeout(0)，
     已经跳出用户手势的同步调用栈。桌面 Chrome 对「手机构建」后的 focus
     授权判定更严，延时那一跳可能直接被丢弃。这里先同步 focus 一次，
     成功就不再走它的延时分支。 */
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
            return;   // 已经拿到焦点，不再走 Ruffle 的延时分支
          }
        }
      } catch (e) {}
      return orig.apply(this, arguments);
    };
  }

  /* 焦点被页面抢回画布 / 被默认行为清空时，下一拍抢回来。
     只在「输入框本来持有焦点」的窗口里生效，不做常驻轮询 —— 否则会和
     站点自己的 focus 逻辑打架。 */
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
    if (now - lastRestore < 120) return;   // 防抖：避免和站点自己的 focus 循环互抢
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
   * 2) 无损纹理回收 —— 长跑卡死的对症手段
   * ------------------------------------------------------------------
   * 原理与安卓 1.0.3 完全一致：Ruffle 把已上传的位图纹理缓存在渲染器里，
   * AVM2 的 GC 只回收 ActionScript 对象，从不通知渲染后端释放纹理；
   * 长时间跑下来显存单调上涨，最后驱动反复丢上下文 —— 进程活着、日志在刷，
   * 画面却是死的。
   *
   * 做法同样克制：预算、帧率、画质一个不动，只让 Ruffle 重走一遍
   * 「容器尺寸变化 → 重建渲染目标」的既有路径。旧 canvas 的 WebGL 上下文
   * 被丢弃，那块纹理内存随之归还；而 AVM2 里的游戏状态、Socket 连接、
   * 登录态全部保留 —— 不掉线、不黑屏。抖动量 1px，只存在一帧。
   *
   * 与安卓的差异：安卓由 Java 侧按显存闸位调用，这里由主进程的内存看护
   * 调用（见 main.js），也能手动 window.__inkPurgeTex() 触发。
   * ================================================================== */
  window.__inkPurgeTex = function (minGapMs) {
    try {
      if (document.hidden) return false;        // 后台不重建渲染目标，纯亏
      var el = playerEl();
      if (!el) return false;
      var gap = Number(minGapMs);
      if (!isFinite(gap) || gap <= 0) gap = 240000;   // 默认 4 分钟
      var now = Date.now();
      if (state.lastPurgeAt && now - state.lastPurgeAt < gap) return false;

      var rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) return false;

      state.lastPurgeAt = now;
      var prevWidth = el.style.getPropertyValue('width');
      var prevPriority = el.style.getPropertyPriority('width');

      /* +1px → 下一帧还原。Ruffle 观察容器尺寸，这一下就会重建渲染目标；
         还原同样会触发一次重建，但旧上下文已在第一次丢弃，第二次是空转。 */
      el.style.setProperty('width', Math.round(rect.width) + 1 + 'px', 'important');
      var restored = false;
      var restore = function () {
        if (restored) return;
        restored = true;
        try {
          if (prevWidth) el.style.setProperty('width', prevWidth, prevPriority || '');
          else el.style.removeProperty('width');
        } catch (e) {}
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(function () { requestAnimationFrame(restore); });
      }
      setTimeout(restore, 120);   // 页面被节流时 rAF 可能不跑，兜一层定时器
      state.purges++;
      return true;
    } catch (e) {
      return false;
    }
  };

  /* ==================================================================
   * 3) 输入通路：**什么都不做**
   * ------------------------------------------------------------------
   * 这条是刻意留白的，写清楚免得以后有人「顺手优化」出 bug。
   * 安卓侧那一整段 onInput / emit / 去重，存在的唯一原因是 WebView 的
   * 虚拟键盘会把 value 整段回灌，必须靠前缀 diff 还原增量；而它自己带的
   * 三个限流阈值正是历史上「密码正确却登不上」的元凶。
   * 桌面端键盘事件直接进 Ruffle，没有回灌，没有需要 diff 的东西。
   * 在这里加任何 form 拦截、字符过滤、去重，都只会重新制造同一类丢字事故。
   * ================================================================== */

  /* 等播放器一出现就补上输入框规整与原型包装。Ruffle 建输入框是懒加载
     （第一次需要文字输入时才建），所以同时挂 MutationObserver。 */
  var tries = 0;
  function hook() {
    var p = playerEl();
    if (!p) {
      if (tries++ < 120) setTimeout(hook, 250);
      return;
    }
    patchOpenVirtualKeyboard(p);
    var kb = kbElement();
    if (kb) normalizeKb(kb);
    else if (tries++ < 120) setTimeout(hook, 250);
  }

  hook();

  try {
    var mo = new MutationObserver(function () {
      var p = playerEl();
      if (p) patchOpenVirtualKeyboard(p);
      var kb = kbElement();
      if (kb) normalizeKb(kb);
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(function () { mo.disconnect(); }, 60000);
  } catch (e) {}
})();
`;

module.exports = SOURCE;
