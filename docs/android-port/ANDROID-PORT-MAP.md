# 安卓微端 → 桌面端：降载与输入守卫移植对照

本目录下的两份 `*.src.md` 是**原样复制**的安卓源码（逐字节摘录，含行号与 SHA-256），
只作为比对基准，永不改写。真正的桌面实现全部在 `src/preload/mole-guard.js`。

## 一、机制对照

| 安卓 `shell.html` | 机制 | 桌面实现 | 行为差异 |
|---|---|---|---|
| 0.2 渲染分辨率预算（钳制 `devicePixelRatio`） | 按显示面积算出目标像素，给 Ruffle 喂一个被钳制的 DPR，使 canvas 后备缓冲不超预算 | `buildPre()` 的 DPR 预算段 | **下限从 0.7 提高到 1.0**：安卓要救 GPU 内存崩溃，允许降采样到 0.7；桌面只砍「超过原生分辨率」的超采样，永不低于 CSS 像素尺寸，所以画面不会变虚 |
| 0.3 `__moleSetBudget(px, force)` | 改预算 → 容器 +1px → 下一帧还原，逼 Ruffle 重读 DPR 并重建渲染目标 | `__inkSetBudget(px, force)` + `__inkNudge()` | 抖动对象从 `#wrap` 换成 `ruffle-player` 元素本身；桌面没有固定 960×560 的 `#wrap` |
| 0.4 `__molePurgeTex(minGapMs)` | 预算不变也强制重建一次渲染目标，归还位图纹理，保留 AVM2 状态 / Socket / 登录态 | `__inkPurgeTex(minGapMs)` | 触发端从「Java 每 3 秒读 GL mtrack」换成「主进程按渲染进程 `workingSetSize` 看护」；页内冷却时间改为可配置（默认 240s） |
| 1.1.4 `devicePixelRatio` 记忆化 | getter 每次现算会强制同步布局；两次读数差一个 ulp 就会触发整块渲染目标重建 | DPR 预算段的 `dprValue` 缓存 | 同源。失效点同为 resize / 预算变更 / 显式刷新 |
| 0.5 文本度量记忆化 | `measureText` 纯记忆化，砍掉 kerning 的 3N 次字体测量 | `buildPre()` 的 textCache 段 | 同源。桌面同时包 `OffscreenCanvasRenderingContext2D` 与 `CanvasRenderingContext2D`，命中率见 `__inkPerfState()` |
| 1.1.4 console 分级与批量 | 先判级别再拼字符串，丢弃路径只留一次 `typeof` | `buildPre()` 的 console 静音段 | 桌面直接丢弃 `log/info/debug`（不再批量攒 600ms 转发 —— 桌面没有 JNI 这一跳，批量反而增加延迟） |
| 4.5 软键盘守卫 | 输入框挪进视口（`opacity: 0.01`、`pointer-events: none`）、手势栈内同步 focus、样式只写一次 | `buildPost()` 的键盘守卫段 | 同源。`opacity` 仍然不能用 0（部分环境判为不可见会拒绝聚焦） |
| 4.5 `handleValue` 前缀 diff / `DUP_MS` / `SURGE_MAX` / `ECHO_MS` | WebView 虚拟键盘把 `value` 整段回灌，必须去重与还原增量 | **不移植** | 见下文 |

## 二、为什么桌面端要拆成两段注入

安卓在同一个 HTML 里按顺序写字，天然有序；桌面端是「拿一段字符串注入网页主世界」，
注入点必须自己掐准：

```
document-start
  ├── flash-shim.js            伪装 Flash 存在性（必须早于页面任何内联脚本）
  └── buildPre()               DPR 钳制 / 文本度量缓存 / 日志静音
        ↑ 必须早于 ruffle.js：Ruffle 在**创建播放器时**读一次
          window.devicePixelRatio 决定 canvas 后备缓冲，晚了就等于没装
ruffle.js 加载
  └── buildPost()              键盘守卫 / 纹理回收
        ↑ 必须晚于 ruffle.js：要包装 RufflePlayer 原型的 openVirtualKeyboard，
          并等播放器元素出现
```

## 三、刻意不搬的三项（别顺手补上）

1. **`DUP_MS` / `SURGE_MAX` / `ECHO_MS` 输入去重**
   这三个阈值的唯一存在理由是 WebView 虚拟键盘会把 `value` 整段回灌，必须靠前缀 diff
   还原增量。桌面端键盘事件直接进 Ruffle，没有回灌通路，没有需要 diff 的东西。
   照搬过来只会重新制造「密码正确却登不上」—— 那正是安卓历史上踩过的坑
   （见 `ANDROID-KEYBOARD-GUARD.src.md` 中 `handleValue()` 的注释）。

2. **长按选择 / 右键菜单 / 手势缩放屏蔽（4.1–4.3）**
   那是触摸屏的事。桌面端屏蔽右键会直接毁掉浏览器体验，Ruffle 自己的 `contextMenu: 'on'`
   也保留着。

3. **`__moleFit()` 画幅适配与 `#wrap` 变换**
   安卓自己排版 Flash 舞台，桌面端由站点页面决定舞台尺寸，接管画幅等于改画质/画幅 ——
   明确不在改动范围内。

## 四、实测（本机 2520×1680、系统缩放 200%、Intel Iris Xe）

同一个页面、同一个窗口、同一份 SWF，只切换开关：

| 指标 | 关闭降载 | 开启（默认预算 120 万像素） | 变化 |
|---|---|---|---|
| `devicePixelRatio`（页面内可见值） | 2.00 | **1.49** | — |
| canvas 后备缓冲 | 1920 × 1120 | **1434 × 836** | — |
| 后备缓冲像素 | 2,150,400 | **1,198,824** | **−44%** |
| 每秒像素吞吐 | 146.6 M | **83.6 M** | −43% |
| 文本度量缓存 | 未启用 | 命中 119 / 未命中 124（命中率 0.49） | — |
| 静音的 info 日志条数 | 0 | 118 | — |

采集命令（`INK_SECONDS` 走环境变量：Electron 在该环境下不接受裸数字作为第三个参数）：

```bash
INK_SECONDS=16 INK_DPR_BUDGET=0        npx electron scripts/profile-page.cjs <url>   # 基线
INK_SECONDS=16 INK_DPR_BUDGET=1200000  npx electron scripts/profile-page.cjs <url>   # 开启
```

## 五、用户能看到的旋钮

设置 → Flash 兼容 → **渲染分辨率预算**（接近原生 / 默认 / 省电 / 关闭）、
**文本度量缓存**、**静音控制台 info 级日志**、**长跑纹理回收**。
页内自检接口：`__inkPerfState()` / `__inkGuardState()` / `__inkPurgeTex(0)`。
