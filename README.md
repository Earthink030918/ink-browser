# 尘墨浏览器 / Ink Browser

基于 **Chromium（Electron）+ Ruffle（WASM）** 的 Flash 兼容浏览器，内置摩尔庄园官服 / 平行服连接优化。

> 这是一个能真正跑起来的项目，不是一个 PPT。但请先读 [已知限制](#已知限制)，有些指标在物理上做不到，我没有假装做到。

---

## 需求对照

| # | 需求 | 状态 | 说明 |
|---|---|---|---|
| 1 | 摩尔庄园官服 / 平行服加速 | ✅ 已实现 | 白名单预解析 + TCP/TLS 预握手 + 连接复用 + 渲染调度，见 [网络加速](#网络加速) |
| 2 | Windows + Linux，多架构 | ⚠️ 部分 | Win x64/ia32/**arm64** → `.exe`（NSIS）+ `.msi` 双格式 ✅；Linux x64/arm64/**龙架构 loong64** → `.deb` + `.rpm` ✅；**32 位 x86 Linux 无解**（Electron 上游从不出 linux-ia32 产物），见 [已知限制](#已知限制) |
| 3 | 安装 ≤30MB，常驻 ≤100MB | ❌ 未达标 | Chromium 内核本身 ~180MB。实测数据见 [体积与内存](#体积与内存实测) |
| 4 | Chromium 扩展 + Firefox 扩展/主题 | ⚠️ 部分 | Chrome 扩展 ✅；Firefox 扩展经 manifest 适配后可加载 ✅（受 API 差异限制）；Firefox 主题 → 映射为外壳配色 ✅ |
| 5 | 下载图标跳动 + 进度条列表 | ✅ 已实现 | 有活动下载时图标上下跳动，列表带实时进度条 / 速度 / 暂停继续 |
| 6 | 多标签 + 标签可拖出新窗口 | ✅ 已实现 | 拖动时临时隐藏页面视图，保证指针事件不被 WebContentsView 吃掉 |
| 7 | 主页仿 Firefox 新标签页 + Bing 搜索 | ✅ 已实现 | 居中 logo + 胶囊搜索框 + 快捷磁贴，默认 Bing |
| 8 | 齿轮进设置页 | ✅ 已实现 | 无账户模块；可改主页、可切换 5 个搜索引擎 |
| 9 | 加载本地 SWF 播放 | ✅ 已实现 | 菜单「文件 → 打开本地 SWF」，或主页磁贴 |
| 10 | 开源到 GitHub | ⏳ 待推送 | 本地仓库已初始化并提交，推送需要仓库凭证 |

---

## 快速开始

```bash
npm install      # 会自动把 Ruffle 复制到 src/renderer/vendor/ruffle
npm start
```

Windows 打包：

```bash
npm run dist:win     # 每个架构同时出 NSIS 安装包 + MSI 安装包（x64 / ia32 / arm64）
npm run dist:linux   # deb + rpm（x64 / arm64 / loong64，Windows 上也能跑）
```

产物命名：

```
dist/InkBrowser-0.1.0-win-x64-setup.exe     NSIS 安装包（可选安装目录）
dist/InkBrowser-0.1.0-win-x64.msi           MSI 安装包（企业批量部署用）
dist/InkBrowser-0.1.0-linux-x64.deb          Debian / Ubuntu / UOS / 麒麟
dist/InkBrowser-0.1.0-linux-loong64.rpm      龙架构（Loongnix / Deepin 25 等）
```

Linux 的 deb / rpm **不用** electron-builder 的 target，也不需要在 Linux 机器上跑：
`scripts/package-linux.cjs` 自己拼应用目录（`/opt/ink-browser`），再交给 [nfpm](https://nfpm.goreleaser.com)
出包。原因很硬：electron-builder 的 deb/rpm 依赖 Ruby 写的 `fpm`，Windows 上没有可用二进制；
而它的 `Arch` 枚举里根本没有 `loong64`，龙架构会直接判 unsupported。

装法（文件名里的架构标签是 x64 / arm64 / loong64，包内声明的架构分别是 amd64 / arm64 / loong64、x86_64 / aarch64 / loongarch64）：

```bash
sudo dpkg -i InkBrowser-0.1.0-linux-x64.deb && sudo apt -f install   # Debian / Ubuntu / UOS / 麒麟
sudo rpm -ivh InkBrowser-0.1.0-linux-loong64.rpm                     # Fedora / openEuler / 龙芯 rpm 系
```

包内布局：程序在 `/opt/ink-browser`，`/usr/bin/ink-browser` 是指过去的软链，`.desktop` 与图标进
`/usr/share/applications` 与 `/usr/share/icons/hicolor`。postinst 会把 `chrome-sandbox` 设成
`root:root` + `4755`——少了这一步，非特权用户启动会直接报 sandbox 错误。

国内网络下打包要一个环境变量（WiX / NSIS 工具链在 GitHub 上）：

```bash
export ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
# 龙芯那份 Electron 只有 GitHub 有；本机若挂了全局代理，直连（curl --noproxy '*'）反而更快
```

---

## 架构

```
┌──────────────────────────────────────────────┐
│ BrowserWindow (frame:false)                  │
│  ├── 主 webContents  = 外壳 UI (chrome/)      │
│  │     ├── 标签栏 / 地址栏 / 下载 / 扩展 / 齿轮 │
│  │     └── 拖拽、跳动动画、主题变量             │
│  └── WebContentsView × N = 每个标签一个        │
│        └── content preload: Ruffle 注入 + 预连接│
└──────────────────────────────────────────────┘
        │
        ├── persist:ink 会话（扩展 / 下载 / 缓存共享）
        ├── ink:// 自定义协议（newtab / settings / player / vendor）
        └── 弹层 = 独立透明子窗口（下载面板、扩展面板）
```

关键设计取舍：

- **标签内容用 `WebContentsView`**，不是 `<webview>`。`webview` 已被 Chromium 标记为不推荐，且拿不到真正的独立进程隔离。
- **弹层用独立子窗口**，因为子视图永远盖在父 webContents 之上，做不出真正浮在页面上的气泡。
- **拖动标签时隐藏页面视图**：`WebContentsView` 是原生层，会吃掉指针事件，不隐藏就拖不出窗口。
- **锁 Electron 33（Chromium 130）**：Chromium 139 起彻底移除 MV2，而绝大多数 Firefox 附加组件仍是 MV2。想兼容 Firefox 扩展就必须停在这个版本。

---

## Flash 兼容（伪装层）

摩尔庄园官服和平行服的入口页是典型 2010 年代 Flash 门户写法：加载前先用 JS 探测本机有没有 Flash，探不到就直接跳「请安装 Flash Player」，SWF 根本没机会跑。Ruffle 默认不做这层伪装，所以会被识别成"非 Flash 引擎"。

解决分两步，缺一不可：

**① document-start 伪装存在性**（`src/preload/flash-shim.js`）

在页面任何脚本执行之前改写：

| 探测点 | 返回值 |
|---|---|
| `navigator.plugins.length` | 3 |
| `navigator.plugins['Shockwave Flash']` | 真对象，`description` = `Shockwave Flash 31.0 r175` |
| 同上 `.filename` | `NPSWF31_31_0_0_175.dll` |
| `navigator.mimeTypes['application/x-shockwave-flash']` | 真对象，`enabledPlugin` 已挂 |
| `new ActiveXObject('ShockwaveFlash.ShockwaveFlash')` | 返回对象，`GetVariable('$version')` = `WIN 31,0,0,175` |
| `window.swfobject` | 兜底实现，`embedSWF()` 会**真的插入** `<object>`，不是空函数 |
| `embed.GetVariable / PercentLoaded / IsPlaying / ...` | 补齐到 `HTMLEmbedElement.prototype` |

**为什么版本必须报 31，不能报 32（v0.1.1 修正）**

这条是查了站点脚本才定的，不是保险起见。`webres.61.com/common/js/swfobject.js`（SWFObject 1.x 定制版）里有：

```js
checkUpgrade(a) {
  if (getPlayerVersion().major === 32) {
    if (window.top !== window.self) return false;
    else { this.upgrade(a); return true; }        // 把播放器容器换成「升级 Flash」iframe
  } else {
    var b = navigator.plugins["Shockwave Flash"];
    if (!/.*\.dll$/i.test(b.filename) && !/.*\.plugin$/i.test(b.filename)) {
      this.upgrade(a); return true;               // filename 不是 dll/plugin 也判不合格
    }
  }
}
```

`32` 是 Adobe 停服的那个 EOL 版本，站点见 32 就直接把影片换成升级提示——游戏根本没有被插入，用户看到的就是「判定非 Flash、登录不了」。v0.1.0 报 `32.0.0.465` 正好踩中这一条；同时 `description` 写成点分格式会让 swfobject 2.x 正则抠出 `Flash 32.0.0.465`，`parseInt` 得 `NaN`，`hasFlashPlayerVersion()` 恒 false。

v0.1.1 把三处一起改：版本 `31.0.0.175`、`description` 用真实格式 `Shockwave Flash 31.0 r175`、`filename` 用 Windows 的真实插件名 `NPSWF31_31_0_0_175.dll`。

实测（`scripts/test-page.cjs`，真实 Electron 加载官服与平行服两个页面）：

```
✓ 插件描述为真实 Flash 格式     ✓ 插件 filename 形如 NPSWF*.dll
✓ mimeTypes.enabledPlugin 存在  ✓ 站点 swfobject 解析出版本
✓ hasFlashPlayerVersion 为真    ✓ 没有触发「升级 Flash」iframe
✓ Ruffle 已插入影片元素         ✓ 设备字体 = canvas
✓ socketProxy 已注入内核        ✓ Flash 伪装已装上        10/10
```

两个站点都实测渲染出了游戏画面（官服「开始」入口页、平行服登录页），中文正常。

**② 走 polyfill 而不是直接 createPlayer**

直接 `createPlayer()` 会丢掉元素上的 Flash 接口，页面拿到 `<embed>` 调 `GetVariable()` 直接抛错。现在改成：把元素规整成标准 flash embed → 加载 Ruffle → 让 polyfill 自己替换成 `<ruffle-embed>`（保留接口转发）；2.5 秒内没接管才降级到 `createPlayer`。实测 `ruffle接管=1`，SWF 正常播放。

**③ 运行参数对齐官方 embed**

```
frameRate: 24           摩尔庄园的 SWF 是 24fps。不写会让 Ruffle 按屏幕刷新率推逻辑，
                        高刷屏上直接双倍速；摩尔系站点自动套用，其它站点跟随影片
wmode: 'opaque'         官方 embed 就是 opaque，少一条 alpha 合成通路
allowScriptAccess: true
allowNetworking: 'all'
openUrlMode: 'allow'
upgradeToHttps: false   http 站点的资源不强升 https
favorFlash: true        尽量按 Flash 语义行事
deviceFontRenderer: 'canvas'     设备字体交给系统字体栈（见下）
backgroundExecutionMode: 'mainThread'  切标签不停 tick（见下）
socketProxy: [...]      登录服/对局服的 TCP 桥（见下）
```

**④ 设备字体：跟随系统（v0.1.1）**

Ruffle 有两档设备字体渲染器：

| 档位 | 行为 |
|---|---|
| `embedded`（**默认**） | 只用自带字体集。web 版拿不到系统字体，未知字体名（SimSun / 宋体 / SimHei / Tahoma）全部回落成无 CJK 字形的 Noto Sans —— 中文整段消失 |
| `canvas` | 设备字体绘制交给浏览器 canvas，字体解析走系统字体栈，未知字体名由系统 fallback 到中文字体。**零字体文件、零体积增长，字形与系统一致** |

v0.1.0 没设这一项，于是走了默认的 `embedded`，这就是「字体缺失 / 中文不显示」。v0.1.1 默认 `canvas`（设置页可切回去）。

顺带记一个反直觉的结论：**往 `fontSources` 里塞字体文件没用** —— Ruffle 只按字体内部的 family 名注册，URL 文件名不参与匹配（把 NotoSansCJK 挂在 `/fonts/SimSun.ttf` 下，页面要 SimSun 依然报 `Unknown device font`）。

**⑤ 游戏网络：TCP ↔ WebSocket 桥（v0.1.1）**

Ruffle 的 web/wasm 版**开不了原生 TCP** —— 浏览器没这个能力。它的 `Socket` 只能把字节流塞进一个 WebSocket，由本地进程转发：

```
SWF: new Socket() → connect('123.206.131.236', 1863)
  └→ Ruffle 查 socketProxy 表 → ws://127.0.0.1:<port>/?host=...&port=...
       └→ 本进程 src/main/socketbridge.js → net.connect(123.206.131.236, 1863)
```

`1863` 是官方与平行服 `config/Server.xml` 里 `Email` / `DirSer` / `RegistSer` / `Visitor` 四合一登录服；`1201 / 1865 / 1965` 是平行服对局端口；`3001 / 3200` 是 GameSer。**没有这一层，客户端点「登录」后 socket 握手直接失败，界面表现就是「密码没错但登不进去」。**

桥是实现完整的 RFC 6455 服务端（不引入 `ws` 依赖）：握手校验、masked 帧逐帧去掩码、分片、ping/pong、close 双向传播、半帧跨包拼接。安全边界两条：只绑 `127.0.0.1`（随机端口），只转发白名单里的 `host:port` —— 否则任意网页都能借本进程扫内网。

自测（`node scripts/test-bridge.cjs`，含真实登录服）：

```
✓ 白名单外的目标被拒绝 — HTTP 403
✓ 登录服握手 101     ✓ Sec-WebSocket-Accept 正确     ✓ 半帧写入未破坏连接
结果: 4 通过 / 0 失败
```

**⑥ 键盘守卫 + 纹理回收 + 渲染降载（v0.1.1 起，移植自安卓微端；v0.1.2 补齐降载）**

安卓侧的两份原始实现**原样复制**在 `docs/android-port/`（逐字节摘录，含行号与 SHA-256，永不改写）：

- [`ANDROID-RECYCLE.src.md`](docs/android-port/ANDROID-RECYCLE.src.md) — 0.3 运行时降载接口 + 0.4 无损纹理回收
- [`ANDROID-KEYBOARD-GUARD.src.md`](docs/android-port/ANDROID-KEYBOARD-GUARD.src.md) — 4.5 软键盘 / 输入法守卫
- [`ANDROID-PORT-MAP.md`](docs/android-port/ANDROID-PORT-MAP.md) — 机制对照表、两段式注入的原因、刻意不搬的三项、实测数据

| 机制 | 安卓端做法 | 桌面端落点 |
|---|---|---|
| 键盘守卫 | 隐藏输入框挪进视口、`openVirtualKeyboard` 在用户手势同步栈里 focus、焦点被抢回时下一拍抢回 | `src/preload/mole-guard.js` 的 `buildPost()`。Ruffle 把 `#virtual-keyboard` 放在 `top:-100px`，父级 `overflow:hidden` 时聚焦会被立刻丢弃，keydown 就进不了 SWF 文本框 —— 密码看着在打、实际进游戏的字少了 |
| 渲染分辨率预算 | 按显示面积钳制 `devicePixelRatio`，让 canvas 后备缓冲不超预算（下限 0.7，救 GPU 内存崩溃） | `buildPre()`。**下限 1.0**：只砍「超过原生分辨率」的超采样，永不低于 CSS 像素尺寸，所以画面不会变虚 |
| 文本度量缓存 | `measureText` 纯记忆化，砍掉 kerning 的 3N 次字体测量 | `buildPre()`。同时包 `OffscreenCanvasRenderingContext2D` 与 `CanvasRenderingContext2D`，命中率见 `__inkPerfState()` |
| 日志分级 | 先判级别再拼字符串，丢弃路径只留一次 `typeof` | `buildPre()`。直接丢弃 `log/info/debug`，warn/error 全留 |
| 纹理回收 | 按显存闸位让 Ruffle 重建渲染目标，保状态不保纹理 | `window.__inkPurgeTex()`：抖动 Ruffle 每帧都会读的 `devicePixelRatio`（预算 ×1.002，两帧还原），触发「重建渲染目标」，旧 WebGL 上下文被丢弃、纹理内存归还，AVM2 状态 / Socket / 登录态全部保留。默认冷却 4 分钟，后台不触发 |

**为什么桌面端要拆成两段注入**：Ruffle 在**创建播放器时**读一次 `window.devicePixelRatio` 决定 canvas 后备缓冲，钳制晚了就等于没装 —— 所以降载段必须早于 `ruffle.js`；而键盘守卫要包装 `RufflePlayer` 原型的 `openVirtualKeyboard`，只能晚于它。安卓在一份 HTML 里按顺序写死，没有这个先后问题。

**回收那一步踩过的坑**（记录在案，免得下次又试一遍）：第一版照搬安卓的「容器 +1px」抖动，实测**完全无效** —— 安卓抖的是自己排版的 `#wrap`，改宽高一定改变布局；桌面端播放器元素的尺寸由站点 CSS 决定（`width:100%` / 绝对定位），给它加 inline `width` 根本没改变布局盒子，Ruffle 的观察器一次都没响（实测 600ms 内 canvas 属性变更数 = 0）。改用 `devicePixelRatio` 抖动后，同样的观测口径下属性变更数 = 12，重建确认发生。

桌面端有个刻意的**反向移植**：安卓那套输入去重（`DUP_MS` / `SURGE_MAX` / `ECHO_MS`）**没有搬过来**。它存在的唯一原因是 WebView 虚拟键盘会把 `value` 整段回灌；桌面没有那条通路，照搬只会重新制造「密码正确却登不上」的丢字 bug。`mole-guard.js` 里那段空白是写了注释的，别顺手补上。

回收的触发端在主进程：`startPurgeWatchdog()` 每 60 秒读一次当前可见游戏标签的 `workingSetSize`，超过阈值（默认 900MB）才发 IPC —— 只读指标、只发一个信号，不动任何渲染/GPU 开关。

### 降载实测（本机 2520×1680、系统缩放 200%、Intel Iris Xe）

同一页面、同一窗口、同一份 SWF，只切换开关：

| 指标 | 关闭 | 开启（默认 120 万像素预算） | 变化 |
|---|---|---|---|
| 页面内 `devicePixelRatio` | 2.00 | **1.49** | — |
| canvas 后备缓冲 | 1920 × 1120 | **1434 × 836** | — |
| 后备缓冲像素 | 2,150,400 | **1,198,824** | **−44%** |
| 每秒像素吞吐 | 146.6 M | **83.6 M** | −43% |
| 文本度量缓存 | 未启用 | 命中 123 / 未命中 127（命中率 0.49） | — |
| 静音的 info 级日志 | 0 | 6–118 条 | — |

采集与 A/B（`INK_SECONDS` 走环境变量：本环境下 Electron 不接受裸数字作为第三个命令行参数，会直接退出）：

```bash
INK_SECONDS=16 INK_DPR_BUDGET=0       npx electron scripts/profile-page.cjs <url>   # 基线
INK_SECONDS=16 INK_DPR_BUDGET=1200000 npx electron scripts/profile-page.cjs <url>   # 开启降载
```

> 窗口**必须可见**才有意义（脚本里已 `showInactive()`）：隐藏窗口的 rAF 被节流到 1fps，测出来的帧率与 CPU 全是假的，连「回收有没有真的重建渲染目标」都会测成假阴性。

设置页 **Flash 兼容** 里可以单独关闭伪装、改强制帧率、切设备字体、开关网络桥、纹理回收、渲染分辨率预算、文本度量缓存、日志静音。

---

## 网络加速

只做四件事，全部是浏览器内部行为，**不走代理、不改包、不连白名单以外的地址**：

1. **连接预热** — 启动时与切换标签时，对白名单主机做 DNS 解析 + TCP/TLS 预握手，把 RTT 提前到用户点击之前。
2. **连接复用** — 全浏览器共用一个 `persist:ink` 会话，Socket 池与 TLS 会话票据复用。
3. **资源预连接** — 向页面注入 `<link rel="preconnect">`。
4. **渲染调度** — 游戏标签关闭后台节流与遮挡降频，锁定 60fps，减少卡顿感。

默认白名单（取自官方客户端 `resources/app/config.json` 与 `mole-client/config.json`，本地只读提取）：

```
mole.61.com              官服
mole.61player.com        平行服主站
mole.61player.asia       平行服亚服
mole-sub.61player.com    平行服 sub
175.178.55.57            平行服特殊入口
mole-mirror.kuro-smc.moe 镜像入口
```

可在 **设置 → 网络加速** 里增删，删空后不会预热任何主机。

> 诚实说明：物理延迟取决于你和服务器之间的链路，浏览器改不了。这里能优化的是**首包等待**和**渲染抖动**，不是"降低 ping"。

---

## 扩展兼容

| 类型 | 支持度 | 说明 |
|---|---|---|
| Chrome 扩展（MV2/MV3） | ✅ | `session.loadExtension`，支持解压目录与 `.crx` |
| Firefox 扩展（`.xpi`） | ⚠️ | 解包后重写 manifest：`browser_action → action`、剥离 `browser_specific_settings`、过滤 Firefox 专有权限。依赖 `browser.*` 独有 API 的扩展会失效 |
| Firefox 主题 | ⚠️ | 解析 `manifest.theme.colors`，映射为浏览器外壳配色。**不能**改网页本身的样式 |

安装方式：右上角扩展图标 → 面板里选 Chrome 应用商店 / Firefox 附加组件，或「从文件安装」。

---

## 体积与内存实测

你的指标是「安装 ≤30MB、常驻 ≤100MB」。这两个数字和「支持 Chromium 扩展」是互斥的——Chromium 内核解压后就是 200MB 量级。我选择保扩展，实测如下（Windows，Electron 33 / Chromium 130）：

| 指标 | 目标 | 实测 |
|---|---|---|
| NSIS 安装包 x64 | ≤30MB | **79.9 MB** |
| NSIS 安装包 ia32 | ≤30MB | **74.9 MB** |
| NSIS 安装包 arm64 | ≤30MB | **80.3 MB** |
| MSI 安装包 x64 / ia32 / arm64 | — | **84.4 / 79.6 / 85.9 MB**（WiX 不压缩，比 NSIS 略大） |
| deb / rpm x64 | — | **85.4 MB / 85.4 MB** |
| deb / rpm arm64 | — | **83.6 MB / 83.6 MB** |
| deb / rpm loong64 | — | **108.2 MB / 108.2 MB**（龙芯那份 Electron 本身更大） |
| 安装后占用 x64 | ≤30MB | **244 MB** |
| 安装后占用 arm64 | ≤30MB | **258 MB** |
| 其中 app.asar（本项目代码+Ruffle） | — | 15 MB |
| 空载常驻（私有内存） | ≤100MB | **约 170–300 MB** |
| 打开一个网页（私有内存） | — | 约 380–840 MB |

已做的压缩：

- `asar` 打包、`compression: maximum`
- 只保留 `zh-CN` / `en-US` 语言包
- Ruffle 只保留现代 wasm 构建（砍掉 mvp 变体省 14MB）、剔除 sourcemap
- `@ruffle-rs/ruffle` 移到 devDependencies，避免 node_modules 和 vendor 目录重复打包（app.asar 从 45MB 降到 15MB）

> 内存数据的口径：`app.getAppMetrics()` 的私有内存之和。本机是虚拟机环境，GPU 进程会回退到 SwiftShader 软件渲染（GPU 进程单独就吃掉 147MB）；加 `--disable-gpu` 后同一场景总私有内存从 841MB 降到 379MB。真实带显卡的机器上会更接近后者。无论怎么算，都到不了 100MB。

如果体积是硬指标，唯一可行的替代是 WebView2 / Tauri 壳（安装包 ~10MB、常驻 ~90MB），代价是**完全无法安装 Chrome 扩展**，Linux 上还得退回 WebKitGTK。

---

## 已知限制

**龙架构（LoongArch / loong64）**：Electron 上游（electron/electron）只做到 win32 / linux x64 / arm64 / armv7l，**从不发布 loong64 产物**，所以"官方一条命令出龙芯包"是不存在的。本项目的 loong64 包用龙芯官方仓库 [loongson/electron](https://github.com/loongson/electron) 的 `v33.4.6` 构建拼接而成：

- 与大部队的 33.4.11 差一个补丁版本，主版本号（33 / Chromium 130）一致，扩展与 Ruffle 行为不受影响；
- 要求 **LoongArch ABI 2.0 + glibc ≥ 2.36 的新世界系统**（Loongnix 25、Deepin 25、AOSC 等），旧世界（glibc 2.28）机器装了也起不来；
- 打包脚本会自动拉这份二进制：`node scripts/package-linux.cjs --arch=loong64`；
- 想要"真正的上游支持"，只能从 Chromium 源码为 LoongArch 打补丁自行编译，那是几个月量级的工作，不是改个 target 名字。

**32 位 x86 Linux**：Electron 从 v9 之后就不再发布 `linux-ia32` 产物（33 / 22 / 20 / 19 全部只有 x64、arm64、armv7l），没有 32 位主程序，deb/rpm 的 `i386` 包就是空壳。所以本项目 Linux 侧不提供 x86（32 位），Windows 侧 ia32 正常出包。

**arm64 的 MSI**：electron-builder 内置的 WiX 4.0.0.5512.2 不支持 arm64 平台声明，arm64 的 `.msi` 实际是 **x64 安装器装 arm64 程序**——能装、能跑（Windows 会用 WOW 兼容层执行安装器），只是安装器本身不是原生 arm64。NSIS 侧没有这个问题。

**Firefox 扩展**：manifest 能适配，但 `browser.storage.sync`、`contextualIdentities`、`sidebarAction`、`browser.menus` 等 API 在 Chromium 里不存在，用到就报错。这是内核级差异，不是适配层能补的。

**Chrome 应用商店在线安装**：Chromium 不允许非官方客户端直接装商店扩展（商店返回的 CRX 带签名校验 + 需要 `--enable-evolution` 之类）。当前实现是打开商店页面 + 手动下载 CRX 后「从文件安装」。

**CSP 放宽**：为了让 Ruffle 加载本地 wasm，对白名单域名的响应头做了 CSP 移除。仅限加速白名单，其它站点不动。

---

## 目录

```
src/main/       主进程：窗口、标签、下载、扩展、加速、设置
                socketbridge.js  TCP ↔ WebSocket 桥（Ruffle 的 socketProxy 服务端）
src/preload/    chrome（外壳 API）/ content（Ruffle 注入）/ popover
                flash-shim.js    Flash 存在性伪装（document-start 主世界）
                mole-guard.js    降载（DPR 预算 / 文本缓存 / 日志）+ 键盘守卫 + 纹理回收
src/renderer/   chrome（外壳）/ newtab / settings / popover / player
scripts/        copy-ruffle.mjs（安装后复制 Ruffle 运行时）
                package-linux.cjs（deb/rpm 打包器：x64 / arm64 / loong64）
                test-bridge.cjs（桥接层自测，含真实登录服握手）
                test-page.cjs（真实 Electron 加载官服/平行服，14 项断言 + 截图）
                profile-page.cjs（性能剖析：CPU / 帧间隔 / 像素吞吐 / 文本缓存命中率）
docs/android-port/  安卓端两份源码的原样复制 + 移植对照（见上）
electron-builder.yml  Windows 侧（NSIS + MSI）与 Linux 元数据
```

## 许可

MIT
