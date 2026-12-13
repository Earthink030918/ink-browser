<!-- 原样复制，禁止改写。 -->

# 安卓微端「键盘守卫」源码（原文照录）

- **来源仓库**：`mole-flash-android`
- **源文件**：`src/web/shell.html`（全文 4505 行）
- **本文件摘录范围**：第 **1279–1651** 行（1 基，闭区间）
- **源文件 SHA-256**：`d7eb4034f1faddb90136edc4fc52bf116361ab4a6997719b31e1538cb0f5406b`
- **提取方式**：按行号切片，逐字节保留缩进、空行、注释与标点，未做任何改写

> 这一份是**原样复制**的原始实现，作为移植的比对基准。
> 桌面端的对应实现见 `src/preload/mole-guard.js` 的 `buildPost()`。
>
> 摘录说明：本段是一个**自包含 IIFE**（第 1279 行注释头 + 内层 `(function () {})`），
> 首尾括号完整，可直接阅读。它在外层 IIFE（第 1174 行起）内部，
> 因此本文件不能单独执行 —— 这是刻意的：为了保持原样，不做任何括号挪动。
>
> 内含三部分，桌面端只搬了第一与第三部分：
>   · `styleKb()` 输入框规整（视口内 1px、opacity 0.01、关掉 pointer-events）
>   · `patchOpen()` 包装 `openVirtualKeyboard`，把 focus 挪回用户手势同步栈
>   · `handleValue()` / `emit()` 虚拟键盘 value 回灌的前缀 diff 与三个限流阈值
>     （`DUP_MS` / `SURGE_MAX` / `ECHO_MS`）—— **桌面端刻意不搬**，
>     原因见 `ANDROID-PORT-MAP.md` 的「刻意不搬」一节。

```javascript
  /* ------------------------------------------------------------------
   * 4.5) 软键盘：普通文本输入 + 防抖 + 快速弹出（1.1.3-beta）
   * ---------------------------------------------------------------
   * 1.1.2-beta 在这里有两处过度设计，这一版撤掉：
   *   · 屏蔽 a-zA-Z（"暂时关闭英文字母"）。拼音就是以字母进来的，屏蔽字母
   *     等于把中文输入法一起废掉；不走 composition 事件的输入法更是直接
   *     打不出字。
   *   · 读到内容后延迟 80ms 才清空 value。输入法通过 InputConnection 同步
   *     这个 value，延迟窗口里它会把旧内容再写回来（于是重复），又会和
   *     下一次按键抢同一块缓冲，表现就是键盘弹一下就没。
   *
   * 这一版的原则：输入框保持最普通的 <input type="text">，中文完全交给
   * 系统输入法，本层只做三件事：
   *   1) 拦下 Ruffle 的 input 监听（它把 value 逐字符整段重发），改由我们发；
   *   2) 组合期（拼音还在候选框里）一个字符都不发，commit 之后才发；
   *   3) 回声 / 抖动去重，前缀 diff 只发增量。
   *
   * 另外两处是直接对着"点输入框键盘闪退"的：
   *   · Ruffle 的 #virtual-keyboard 是 position:absolute; top:-100px，在
   *     视口之外。Android WebView 聚焦视口外的可编辑元素时会先把它滚进
   *     可视区，而 #wrap 是 overflow:hidden、舞台又是 transform 缩放，滚不动
   *     → 键盘弹起后立刻被系统收回。这里改成视口内的 1px 元素。
   *   · openVirtualKeyboard() 在 instance.has_focus() 为 false 时用
   *     setTimeout(0) 再 focus，已经跳出用户手势的同步调用栈，WebView 放行
   *     弹键盘的窗口很窄。这里包一层，在手势栈里先同步 focus。
   *
   * 退格 / 回车 / 方向键走键盘事件通道（不经过这个 input），不受影响。
   * ------------------------------------------------------------------ */
  (function () {
    /* ------------------------------------------------------------------
     * 1.3.2：三个去重阈值全部收紧 —— 修「密码正确却登不上」
     * ---------------------------------------------------------------
     * 现象（多机型反馈）：账号密码明明输对了，点登录就是不对；重打一遍
     *   有时又能进。用户描述成「字体的字符出现偏差」，因为密码框只显示
     *   圆点，看不出到底少了哪个字。
     *
     * 根因不在字体，在本段的三个启发式丢字阈值。这一层是**唯一**的输入
     * 通道：onInput 用 stopImmediatePropagation 拦下了 Ruffle 自己的
     * 监听（它会把 value 整段重发），所以只要 emit() 少发一个字符，
     * Flash 文本框里就永远少那一个 —— 没有任何兜底能补回来。
     *
     *   1) SURGE_MAX = 12：100ms 窗口内最多放行 12 个字符。
     *      粘贴 / 密码管理器自动填充是一次 input 事件带整串，
     *      于是**第 13 个字符之后全被丢掉**。20 位密码只能进前 12 位。
     *      这是最主要的一条，且必现。
     *   2) ECHO_MS = 60 + `v === echoText`：输入框每次 emit 后都被清空，
     *      所以下一击的 value 恒等于「这一个新字符」。连续打两个相同字符
     *      （"11" / "aa" / "00"，密码里极常见）时 v 正好等于上一次的
     *      echoText，被当成输入法回声吞掉。间隔 <60ms 即命中。
     *   3) DUP_MS = 35：同一字符 35ms 内重复直接丢。人类的连击远慢于
     *      35ms，但部分输入法的按键重复 / 数字小键盘可以到这个量级。
     *
     * 改法：把三个窗口都收到「只可能是同一事件的回声」的量级 ——
     *   同一次事件循环里的回声在 10ms 内，人类的连击最快也在 60ms 以上，
     *   两者之间有干净的分界。SURGE_MAX 抬到 128，只留作失控兜底，
     *   正常输入（含整串粘贴）永远不会碰到。
     * 去重的正路是 handleValue() 的前缀 diff，那一条没有动。
     * ------------------------------------------------------------------ */
    var DUP_MS    = 10;    // 同一字符 10ms 内的重复：只可能是输入法抖动
    var SURGE_MS  = 100;   // 突发洪水窗口
    var SURGE_MAX = 128;   // 窗口内最多放行多少个字符（失控兜底，不再拦正常粘贴）
    var ECHO_MS   = 10;    // 回声窗口（单字符）：只认同一事件循环里被同步回来的那一份
    var ECHO_MS_BULK = 60; // 回声窗口（整串）：输入法 commit 后把整段同步回来，可以放宽

    var host = null, kb = null;
    var composing = false;
    var prevText = '';     // 上一次处理过的完整 value（清空输入框后仍保留，供 diff 用）
    var lastChar = '', lastTs = 0;
    var burstStart = 0, burstCount = 0;
    var echoText = '', echoTs = 0;
    var compTimer = 0;

    function sanitize(s) {
      var out = '', i, c, n;
      for (i = 0; i < s.length; i++) {
        c = s.charAt(i); n = c.charCodeAt(0);
        if (n === 0) continue;                  // NUL
        if (n < 0x20 && n !== 0x09) continue;    // 其余控制字符（单行 input 不会出现换行）
        out += c;
      }
      return out;
    }

    function emit(text) {
      if (!text || !host) return 0;
      var sent = 0;
      /* 1.3.2：一次 input 事件带来的整串文本（粘贴 / 密码管理器自动填充 /
         输入法整句 commit）**整段放行**，不参与任何"洪水"限流。
         一次事件本身不可能是按键重复，限流在这里只会吃掉密码的后半截。 */
      var bulk = text.length > 1;
      for (var i = 0; i < text.length; i++) {
        var ch = text.charAt(i);
        var now = Date.now();
        /* 同一字符在 DUP_MS 内重复 —— 输入法抖动，只算一次。
           单字符事件才需要判（整串里相邻重复是正常内容，不能去重）。 */
        if (!bulk && text.length === 1 && ch === lastChar && now - lastTs < DUP_MS) continue;
        if (!bulk) {
          if (now - burstStart > SURGE_MS) { burstStart = now; burstCount = 0; }
          if (++burstCount > SURGE_MAX) continue;
        }
        lastChar = ch; lastTs = now;
        try {
          host.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
          host.dispatchEvent(new KeyboardEvent('keyup',   { key: ch, bubbles: true }));
        } catch (e) {}
        sent++;
      }
      return sent;
    }

    /* 清空要同步做完（Ruffle 本来也是同步清），拖到 80ms 后反而会被
       输入法把旧内容同步回来，也会和下一次按键抢缓冲。
       注意：只清输入框，prevText 要留着 —— 退格和"带回旧内容"都靠它判断。 */
    function clearKb() {
      try { if (kb) kb.value = ''; } catch (e) {}
    }

    /* ------------------------------------------------------------------
     * 把隐藏输入框挪进视口，并保持"最普通的文本输入框"
     * ---------------------------------------------------------------
     * 关键点：opacity 不能用 0。部分 ROM 的 WebView 用可见性判定是否
     * 允许弹软键盘，0 会被当成"不可见"直接不弹；0.01 视觉上一样看不见，
     * 但判定通过。pointer-events:none 保证它不抢触摸。
     * 不设 inputmode、不设 autocapitalize —— 输入法自己决定语言与大小写。
     * ------------------------------------------------------------------ */
    function styleKb(el) {
      if (!el) return;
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
        st.setProperty('z-index', '-1', 'important');
        st.setProperty('pointer-events', 'none', 'important');
        st.setProperty('font-size', '16px', 'important');
        st.setProperty('color', 'transparent', 'important');
        st.setProperty('background', 'transparent', 'important');
        st.setProperty('-webkit-text-fill-color', 'transparent', 'important');
        st.setProperty('caret-color', 'transparent', 'important');
        st.setProperty('overflow', 'hidden', 'important');
      } catch (e) {}

      /* 普通文本输入：清掉 Ruffle 给的 autocapitalize / autocorrect，
         不锁语言、不锁大小写，中文由系统输入法负责。 */
      try {
        el.setAttribute('type', 'text');
        el.setAttribute('autocomplete', 'off');
        el.setAttribute('autocorrect', 'off');
        el.setAttribute('spellcheck', 'false');
        el.removeAttribute('autocapitalize');
        el.removeAttribute('inputmode');
      } catch (e) {}
    }

    /* ------------------------------------------------------------------
     * 包装 openVirtualKeyboard：把 focus 挪回用户手势的同步栈里
     * ---------------------------------------------------------------
     * Ruffle 原实现：has_focus() 为真时同步 focus，否则 setTimeout(0)。
     * 点 Flash 输入框的瞬间焦点还在别处，于是走的永远是 setTimeout 那条，
     * 多一帧、并且容易丢掉这次手势的弹键盘授权 —— "点了要等一下、
     * 弹出来又缩回去"。这里先同步 focus 一次，成了就不必再走它的延时。
     * ------------------------------------------------------------------ */
    function patchOpen(p) {
      var proto = null;
      try { proto = Object.getPrototypeOf(p); } catch (e) {}
      if (!proto || proto.__moleKbPatched) return;
      var orig = proto.openVirtualKeyboard;
      if (typeof orig !== 'function') return;
      proto.__moleKbPatched = 1;
      proto.openVirtualKeyboard = function () {
        try {
          var el = (this && this.virtualKeyboard) || kb;
          if (el) {
            /* 1.1.4-beta：样式只在元素第一次被接管时写一遍。
               旧实现每次 focus 都重写 20 条 !important 样式 —— 而
               「点一下输入框」正是聊天框里最高频的操作，白付一次样式失效。 */
            if (!el.__moleKbStyled) { styleKb(el); el.__moleKbStyled = 1; }
            try { el.focus({ preventScroll: true }); } catch (e2) { try { el.focus(); } catch (e3) {} }
            var sr = this && this.shadow;
            if (sr && sr.activeElement === el) return;   // 已经拿到焦点，不再延时
          }
        } catch (e) {}
        return orig.apply(this, arguments);
      };
    }

    function handleValue() {
      if (!kb) return 0;
      var v = kb.value || '';
      if (!v) return 0;

      var now = Date.now();

      /* 回声：输入法把刚提交过的内容又同步回来（同一段文本原样再来一次）。
         1.3.2：单字符不走这条 —— 输入框每次 emit 后都被清空，所以下一击的
         value 恒等于「这一个新字符」，只要和上一个字符相同就会撞上 echoText。
         连续两个相同字符（"11" / "aa"）在密码里极常见，被当成回声吞掉就是
         「密码正确却登不上」。单字符只保留 10ms 的同事件循环窗口；
         整串（IME 整句 commit 后的回灌）才是这条真正要拦的东西，放宽到 60ms。 */
      var echoWin = v.length > 1 ? ECHO_MS_BULK : ECHO_MS;
      if (echoText && now - echoTs < echoWin && v === echoText) { clearKb(); return 0; }

      /* 退格：value 变短且是老值的前缀 —— 这里绝不能把剩下的字符再发一遍，
         否则退一次格，输入框里的字会被原样重打进去。 */
      if (prevText && v.length < prevText.length && prevText.indexOf(v) === 0) {
        prevText = v;
        clearKb();
        return 0;
      }

      var fresh;
      if (prevText && v.length > prevText.length && v.indexOf(prevText) === 0) {
        fresh = v.slice(prevText.length);      // 输入法把旧内容又带上来了 → 只取增量
      } else {
        fresh = v;                             // 整体替换（重打 / 粘贴 / commit）
      }

      prevText = v;
      clearKb();
      var n = emit(sanitize(fresh));
      if (n) { echoText = v; echoTs = now; }
      return n;
    }

    function onInput(e) {
      /* 无论如何都要拦下：一旦放行，Ruffle 会按字符把 value 整段重发 */
      try { e.stopImmediatePropagation(); e.stopPropagation(); } catch (x) {}
      if (!kb) return;

      var it = '';
      try { it = (e && e.inputType) || ''; } catch (x2) {}

      /* 组合中（或输入法报的仍是组合更新）：只记不派发，也绝不清空 value，
         否则输入法组合被打断 —— 这就是"打拼音打一半键盘自己没了"。 */
      if (composing || (e && e.isComposing) || it === 'insertCompositionText') {
        prevText = kb.value || '';
        return;
      }

      /* 退格 / 删除：inputType 是最可靠的判据，比长度比较准 */
      if (it.indexOf('delete') === 0) {
        prevText = '';
        echoText = '';
        clearKb();
        return;
      }

      if (compTimer) { clearTimeout(compTimer); compTimer = 0; }
      handleValue();
    }

    function onCompStart() {
      composing = true;
      prevText = '';        // 组合期的拼音不参与 diff
    }

    function onCompEnd() {
      composing = false;
      prevText = '';
      /* commit 之后大多数输入法紧跟一个 input（value 已是汉字），走 onInput。
         少数只发 compositionend 不发 input，这里留一个兜底，别把字吞掉。 */
      clearTimeout(compTimer);
      compTimer = setTimeout(function () {
        compTimer = 0;
        try { if (kb && kb.value) handleValue(); } catch (e) {}
      }, 60);
    }

    function attach() {
      /* ------------------------------------------------------------------
       * 1.1.4-beta：已经挂好、元素也都还在 → 立刻返回
       * ---------------------------------------------------------------
       * 旧实现每 800ms 都要做一次 document.querySelector + shadowRoot
       * .getElementById，并且**无条件**把 20 条 !important 样式重写一遍
       * （styleKb），再比对 p/kb 决定是否重绑。重写样式会让这个 1px 的
       * fixed 元素标脏、触发样式重算 —— 在好友列表 / 聊天框这种帧时间
       * 本来就吃紧的界面上，这是每秒一次的无谓开销。
       * 现在只在「元素被重建 / 换了播放器」时才走完整流程。
       * ------------------------------------------------------------------ */
      if (host && kb && host.isConnected && kb.isConnected) {
        return;
      }

      var p = (host && host.isConnected)
        ? host
        : document.querySelector('ruffle-player,ruffle-embed,ruffle-object');
      if (!p) return;
      var sh = null;
      try { sh = p.shadowRoot; } catch (e) {}
      if (!sh) return;
      var el = null;
      try { el = sh.getElementById('virtual-keyboard'); } catch (e) {}
      if (!el) return;

      patchOpen(p);

      /* 播放器 / 隐藏输入框被重建（重载、上下文恢复）时要重新绑定，
         否则会一直读一个已经脱离文档的旧元素。 */
      if (p === host && el === kb) return;
      styleKb(el);                    // 只在换成新元素时写样式
      el.__moleKbStyled = 1;
      host = p; kb = el; prevText = ''; composing = false; echoText = '';

      if (!p.__moleKbHooked) {
        p.__moleKbHooked = 1;
        /* 三件事都挂在 host 的捕获阶段：
           host 是 shadow 宿主，捕获阶段早于 shadow 内 input 元素上的监听。 */
        try { p.addEventListener('input', onInput, true); } catch (e) {}
        try { p.addEventListener('compositionstart', onCompStart, true); } catch (e) {}
        try { p.addEventListener('compositionend', onCompEnd, true); } catch (e) {}
      }

      console.log('[MoleShell] 软键盘已挂载（普通文本 / 中文交给系统输入法）');
    }

    /* 播放器是异步创建的，而且 Ruffle 重建时会换元素 —— 轮询补挂。
       一次 querySelector + 一次 getElementById，开销可忽略。 */
    var poll = setInterval(attach, 800);
    setTimeout(function () { try { clearInterval(poll); } catch (e) {} poll = setInterval(attach, 3000); }, 120000);
    attach();

    /* 诊断口子：__moleKb.state() 看状态；__moleKb.focus() 手动聚焦 */
    window.__moleKb = {
      latin: function () { return true; },   // 兼容旧调用：英文字母始终放行
      state: function () {
        return { composing: composing, hooked: !!host,
                 value: kb ? kb.value : null, echo: echoText,
                 kbPos: kb ? (kb.style.position + '/' + kb.style.top) : null };
      },
      focus: function () {
        try { kb.focus({ preventScroll: true }); return true; } catch (e) { return false; }
      },
      /* ------------------------------------------------------------------
       * 1.3.2：输入链路自检 —— 现场排「密码正确却登不上」直接跑一次
       * ---------------------------------------------------------------
       * 这一层是唯一的输入通道（Ruffle 自己的 input 监听被拦掉了），
       * 所以「到底有没有丢字」只能在这里量。把一串含连续重复字符的长串
       * 走一遍真实的 emit()，统计有多少字符真的派发出去了：
       *
       *     __moleKb.selftest()        → 用内置的 20 位样例
       *     __moleKb.selftest('你的密码') → 用现场那个密码
       *
       * 返回 { ok:true, sent:20, ... } 才算这一层没问题；
       * ok:false 时 chars 就是实际送进 Flash 的内容，少哪个字一目了然。
       * 探针只收不发，不会污染真正的输入框。
       * ------------------------------------------------------------------ */
      selftest: function (s) {
        s = String(s == null ? 'a1b2c3d4e5f6g7h8i9j0K!L@M#N$' : s);
        var got = [];
        var realHost = host, savedLast = lastChar, savedTs = lastTs;
        try {
          host = { dispatchEvent: function (e) { if (e.type === 'keydown') got.push(e.key); return true; } };
          lastChar = ''; lastTs = 0; burstStart = 0; burstCount = 0;
          emit(s);
        } catch (e) {
          return { ok: false, reason: String(e) };
        } finally {
          host = realHost; lastChar = savedLast; lastTs = savedTs;
          burstStart = 0; burstCount = 0;
        }
        return { ok: got.join('') === s, input: s, sent: got.length,
                 want: s.length, chars: got.join('') };
      }
    };
  })();
```
