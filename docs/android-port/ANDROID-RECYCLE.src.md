<!-- 原样复制，禁止改写。 -->

# 安卓微端「无损纹理回收」源码（原文照录）

- **来源仓库**：`mole-flash-android`
- **源文件**：`src/web/shell.html`（全文 4505 行）
- **本文件摘录范围**：第 **789–910** 行（1 基，闭区间）
- **源文件 SHA-256**：`d7eb4034f1faddb90136edc4fc52bf116361ab4a6997719b31e1538cb0f5406b`
- **提取方式**：按行号切片，逐字节保留缩进、空行、注释与标点，未做任何改写

> 这一份是**原样复制**的原始实现，作为移植的比对基准。
> 桌面端的对应实现见 `src/preload/mole-guard.js`，机制对照见
> [`ANDROID-PORT-MAP.md`](./ANDROID-PORT-MAP.md)。
>
> 摘录说明：本段由 `0.3) 运行时降载接口` 与 `0.4) 无损纹理回收` 两节组成。
> 前半（`__moleSetBudget`）是「改预算 → 1px 抖动 → Ruffle 重建渲染目标」，
> 后半（`__molePurgeTex`）是带冷却的调用入口。两节共用同一个抖动路径，
> 所以必须一起看，拆开就会看不懂。
> 安卓侧真正的**触发端**在 Java（每 3 秒读一次 GL mtrack），不在本段内。

```javascript
  /* ------------------------------------------------------------------
   * 0.3) 运行时降载接口 —— 由 Java 侧的 GPU 显存看护调用
   * ---------------------------------------------------------------
   * Java 每 3 秒读一次本进程的 GL mtrack（dumpsys 里的 Graphics），
   * 一旦越过水位就调这里把渲染分辨率**就地**压低 —— 不重载页面、不掉线。
   *
   * 为什么需要它：原来的分档只在「下次启动」生效，必须先崩一次才降载，
   * 而真机证明人多地图里位图纹理是几十秒内堆满的，从 Adreno 开始
   * `mmap failed errno 12` 到 SIGTRAP 只剩几百毫秒 —— 事后降档根本来不及。
   *
   * 实现要点：Ruffle 只在「容器尺寸变化」时才重新读取 devicePixelRatio
   * 来决定 canvas 后备缓冲大小，光改 getter 的返回值它不会理会。
   * 这里对 #wrap 做一次「+1px → 下一帧回原位」的跨帧抖动：
   *   · 视觉上完全看不出（1/960 的差别，且只存在一帧）
   *   · 足以让 Ruffle 的 ResizeObserver 触发重建，
   *     而重建时会读到新的、更小的 devicePixelRatio。
   * ------------------------------------------------------------------ */
  window.__moleSetBudget = function (px, force) {
    try {
      px = Number(px);
      if (!isFinite(px) || px <= 0) return false;
      window.__moleBudget = px;
      /* force = 预算不变也要走一次重建（只换渲染目标、不改分辨率）。
         1.0.3 的「无损纹理回收」靠它，见下面的 __molePurgeTex。 */
      if (px === BUDGET && !force) return true;
      /* ------------------------------------------------------------------
       * 1.3.2：后台不做渲染目标重建
       * ---------------------------------------------------------------
       * 切后台时 Ruffle 由 Worker 继续 tick（backgroundExecutionMode =
       * 'mainThread'），此时改 #wrap 尺寸 + 派发 resize，等于让它在 tick
       * 期间重建整块渲染目标 —— 这正是 arena already borrowed 的典型触发
       * 场景，而它一旦 panic，挂机的会话就没了。
       * 这里只记账不改 BUDGET：看护线程下一轮（8~60s）会带着同一个 px
       * 再来一次，那时回到前台就正常生效，回不来也就没有渲染的必要。
       * ------------------------------------------------------------------ */
      if (!force && document.visibilityState !== 'visible') return true;
      BUDGET = px;
      /* 1.1.1-beta：档位变了会连带改变目标像素数，同步刷新显示面积缓存 */
      try { refreshShownArea(); } catch (e) {}
      window.__moleDprCap = compute();

      var w = document.getElementById('wrap');
      if (w) {
        var mw = window.__moleMovieW || 960, mh = window.__moleMovieH || 560;
        w.style.width = (mw + 1) + 'px';
        w.style.height = (mh + 1) + 'px';
        requestAnimationFrame(function () {
          w.style.width = mw + 'px';
          w.style.height = mh + 'px';
          try { window.__moleFit(); } catch (e) {}
        });
      }
      try { window.dispatchEvent(new Event('resize')); } catch (e) {}

      /* 600ms 后回读 canvas 尺寸，把「到底有没有真的重建」直接写进日志 ——
         这个机制依赖 Ruffle 的 ResizeObserver 行为，属于不可只靠推理确认的一环，
         必须有一次实测数据兜底。console.warn 会被上面的接管转发到 Java 日志。 */
      setTimeout(function () {
        try {
          var p = document.querySelector('ruffle-player,ruffle-embed,ruffle-object');
          var sh = p && p.shadowRoot;
          var c = sh ? sh.querySelector('canvas') : null;
          console.warn('[MoleShell] 降载 budget=' + px
              + ' DPR=' + compute().toFixed(2)
              + ' canvas=' + (c ? (c.width + 'x' + c.height) : '?'));
        } catch (e) {}
      }, 600);
      return true;
    } catch (e) {
      return false;
    }
  };

  /* ------------------------------------------------------------------
   * 0.4) 无损纹理回收 —— 长跑卡死的对症手段（1.0.3）
   * ---------------------------------------------------------------
   * 现象（群友反馈）：连跑一两个小时之后画面直接冻住，进程还在、日志还在刷，
   *   但画面不再更新、点哪儿都没反应。1.0.2 之前靠「显存越闸就整页重载」
   *   把这个坑盖住了，代价是游戏被重启 —— 用户不接受，于是坑就露出来了。
   *
   * 根因：Ruffle 的 wgpu 后端把「已上传的位图纹理」缓存在 wasm 侧的纹理池里，
   *   AVM2 的 GC 只回收 ActionScript 对象，**不会**通知 wgpu 释放已提交的纹理；
   *   GPU 侧（Adreno / Mali 的 kgsl 池）因此单调上涨。涨到分配不出来的时候，
   *   驱动不会崩，而是让上下文反复丢失/重建，渲染线程空转 —— 画面就是死的，
   *   而 CPU 侧一切正常，所以 ANR 也抓不到。
   *
   * 做法：预算、帧率、画质**一律不动**，只让 Ruffle 重新走一遍
   *   「容器尺寸变化 → 重建渲染目标」的既有路径。重建时旧 canvas 的
   *   WebGL 上下文被丢弃，驱动侧那块纹理内存随之归还；而 AVM2 里的游戏状态、
   *   已建立的 Socket 连接、登录态全部保留 —— 玩家看不到掉线，也看不到黑屏。
   *   抖动量仍然是 1px（1/960），且只存在一帧。
   *
   * 频率：由 Java 侧按显存闸位触发；这里再兜一层冷却，防止闸位在临界值
   *   反复抖动时把重建做成风暴（重建本身要重传一遍在位图，是有成本的）。
   * ------------------------------------------------------------------ */
  var lastPurgeAt = 0;
  window.__molePurgeTex = function (minGapMs) {
    try {
      /* 后台 tick 期间不要动渲染目标。
         purge 的做法是「改容器尺寸 → 让 Ruffle 重建渲染目标」，
         而后台走的是 Worker 驱动的 tick_for_background：不产帧、
         也可能压根没有可用的 WebGL 上下文。这时候去抖动尺寸，
         只会在一个没人渲染的上下文上反复销毁/重建，纯亏。
         等回到前台（backgroundWorker 已终止）再回收，效果一样。 */
      try {
        var bgp = document.querySelector('ruffle-player,ruffle-embed,ruffle-object');
        if (bgp && bgp.backgroundWorker) return false;
      } catch (e0) {}
      var gap = Number(minGapMs);
      if (!isFinite(gap) || gap <= 0) gap = 240000;      // 默认 4 分钟一次
      var now = Date.now();
      if (lastPurgeAt && now - lastPurgeAt < gap) return false;
      lastPurgeAt = now;
      var ok = window.__moleSetBudget(BUDGET, true);
      try {
        console.warn('[MoleShell] 无损纹理回收 -> ' + (ok ? '已触发渲染目标重建' : '失败')
            + '（预算不变 ' + BUDGET + 'px，画质/帧率未动）');
      } catch (e) {}
      return ok;
    } catch (e) {
      return false;
    }
```
