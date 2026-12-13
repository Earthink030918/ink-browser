# 尘墨浏览器 / Ink Browser

基于 **Chromium（Electron）+ Ruffle（WASM）** 的 Flash 兼容浏览器，内置摩尔庄园官服 / 平行服连接优化。

> 这是一个能真正跑起来的项目，不是一个 PPT。但请先读 [已知限制](#已知限制)，有些指标在物理上做不到，我没有假装做到。

---

## 需求对照

| # | 需求 | 状态 | 说明 |
|---|---|---|---|
| 1 | 摩尔庄园官服 / 平行服加速 | ✅ 已实现 | 白名单预解析 + TCP/TLS 预握手 + 连接复用 + 渲染调度，见 [网络加速](#网络加速) |
| 2 | Windows + Linux，多架构 | ⚠️ 部分 | Win x64/ia32/**arm64** ✅；Linux x64/ia32/armv7l/arm64 ✅；**龙架构（loong64）上游不支持**，见下文 |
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
npm run dist:win     # 产出 NSIS 安装包（x64 / ia32 / arm64）
npm run dist:linux   # 产出 deb + rpm + AppImage（x64 / ia32 / armv7l / arm64）
```

Linux 打包建议在 Linux 上跑（electron-builder 交叉打 Linux 包在 Windows 上不可靠）。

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
| `navigator.plugins['Shockwave Flash']` | 真对象，`description` = `Shockwave Flash 32.0.0.465` |
| `navigator.mimeTypes['application/x-shockwave-flash']` | 真对象，`enabledPlugin` 已挂 |
| `new ActiveXObject('ShockwaveFlash.ShockwaveFlash')` | 返回对象，`GetVariable('$version')` = `WIN 32,0,0,465` |
| `window.swfobject` | 最小实现，`hasFlashPlayerVersion()` 恒真 |
| `embed.GetVariable / PercentLoaded / IsPlaying / ...` | 补齐到 `HTMLEmbedElement.prototype` |

实测（本地验证页，在解析阶段 `document.write` 输出）：
`plugins=3 | flash=true | GetVariable=function | version=WIN 32,0,0,465`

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
```

另外给标签页开了 `allowRunningInsecureContent`，否则 https 页面里的 http/ws 资源会被 Chromium 拦掉，表现为黑屏。

设置页 **Flash 兼容** 里可以单独关闭伪装、改强制帧率。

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

**龙架构（LoongArch）**：Electron 官方不发布 loong64 预编译产物，Chromium 也没有上游支持。要支持只能从 Chromium 源码为 LoongArch 打补丁自行编译（数月工作量），或在龙芯社区找第三方 Electron 构建再改 `electron-builder` 的 target。**当前不支持**，不要相信任何声称"一条命令出 loong64 包"的说法。

**Firefox 扩展**：manifest 能适配，但 `browser.storage.sync`、`contextualIdentities`、`sidebarAction`、`browser.menus` 等 API 在 Chromium 里不存在，用到就报错。这是内核级差异，不是适配层能补的。

**Chrome 应用商店在线安装**：Chromium 不允许非官方客户端直接装商店扩展（商店返回的 CRX 带签名校验 + 需要 `--enable-evolution` 之类）。当前实现是打开商店页面 + 手动下载 CRX 后「从文件安装」。

**CSP 放宽**：为了让 Ruffle 加载本地 wasm，对白名单域名的响应头做了 CSP 移除。仅限加速白名单，其它站点不动。

---

## 目录

```
src/main/       主进程：窗口、标签、下载、扩展、加速、设置
src/preload/    chrome（外壳 API）/ content（Ruffle 注入）/ popover
src/renderer/   chrome（外壳）/ newtab / settings / popover / player
scripts/        copy-ruffle.mjs（安装后复制 Ruffle 运行时）
```

## 许可

MIT
