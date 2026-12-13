'use strict';

const path = require('node:path');
const { BrowserWindow, WebContentsView, shell: electronShell } = require('electron');

const TABBAR_H = 38;
const TOOLBAR_H = 48;
const CHROME_H = TABBAR_H + TOOLBAR_H;

const RENDERER = path.join(__dirname, '..', 'renderer');
const CONTENT_PRELOAD = path.join(__dirname, '..', 'preload', 'content.js');
const CHROME_PRELOAD = path.join(__dirname, '..', 'preload', 'chrome.js');
const POPOVER_PRELOAD = path.join(__dirname, '..', 'preload', 'popover.js');

let seq = 0;

class Shell {
  /**
   * @param {object} ctx { settings, accelerator, downloads, extensions, ses }
   */
  constructor(ctx, { bounds, initialTab = true } = {}) {
    this.ctx = ctx;
    this.tabs = [];
    this.activeId = null;
    this.popover = null;
    this.popoverType = null;
    this.popoverClosedAt = 0;
    this.dragging = false;
    this.closed = false;

    this.win = new BrowserWindow({
      width: bounds?.width || 1200,
      height: bounds?.height || 800,
      x: bounds?.x,
      y: bounds?.y,
      minWidth: 640,
      minHeight: 420,
      frame: false,
      autoHideMenuBar: true,
      backgroundColor: '#f7f7f9',
      show: false,
      webPreferences: {
        preload: CHROME_PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false,
        partition: 'persist:ink-shell'
      }
    });

    this.win.loadFile(path.join(RENDERER, 'chrome', 'index.html'));
    this.win.setMenuBarVisibility(false);
    try {
      this.win.setMenu(null);
    } catch {}
    this.bindShortcuts(this.win.webContents);

    this.win.once('ready-to-show', () => {
      this.win.show();
      this.pushChrome();
    });

    this.win.on('resize', () => this.layout());
    this.win.on('enter-full-screen', () => this.layout());
    this.win.on('leave-full-screen', () => this.layout());
    this.win.on('closed', () => {
      this.closed = true;
      this.closePopover(true);
    });

    // 外壳页面里的 window.open / 外部链接
    this.win.webContents.setWindowOpenHandler(({ url }) => {
      this.openTab(url);
      return { action: 'deny' };
    });

    this.createTab({ url: ctx.settings.get('homepage') || 'ink://newtab', activate: true });
    if (!initialTab) {
      const first = this.tabs.pop();
      if (first) {
        try {
          this.win.contentView.removeChildView(first.view);
        } catch {}
        try {
          first.view.webContents.close();
        } catch {}
      }
      this.activeId = null;
    }
  }

  /* ---------------- 标签页 ---------------- */

  createTab({ url = 'ink://newtab', activate = true, index = -1, adopt = null } = {}) {
    const tab = {
      id: ++seq,
      view: null,
      url,
      title: '新标签页',
      favicon: '',
      loading: false,
      muted: false,
      isGame: false
    };

    if (adopt) {
      tab.view = adopt;
    } else {
      const view = new WebContentsView({
        webPreferences: {
          preload: CONTENT_PRELOAD,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: false,
          webSecurity: true,
          // 老 Flash 站点大量混用 http / ws，Chromium 默认会拦混合内容，
          // 拦掉就直接黑屏，所以这里放开（仅影响本浏览器会话）
          allowRunningInsecureContent: true,
          spellcheck: false,
          partition: 'persist:ink',
          backgroundThrottling: false
        }
      });
      tab.view = view;
    }

    const wc = tab.view.webContents;
    this.wireTab(tab);
    this.win.contentView.addChildView(tab.view);

    if (index >= 0 && index <= this.tabs.length) this.tabs.splice(index, 0, tab);
    else this.tabs.push(tab);

    if (adopt) {
      // 从别的窗口拖出来的标签，保留原有历史
      tab.url = wc.getURL() || url;
      tab.title = wc.getTitle() || tab.title;
    } else {
      wc.loadURL(url).catch(() => {});
    }

    if (activate) this.activeId = tab.id;
    this.layout();
    this.pushChrome();
    return tab;
  }

  wireTab(tab) {
    const wc = tab.view.webContents;
    const emit = () => this.pushChrome();

    const update = () => {
      if (!wc || wc.isDestroyed()) return;
      tab.url = wc.getURL() || tab.url;
      tab.title = wc.getTitle() || tab.title || '新标签页';
      tab.isGame = this.isGameUrl(tab.url);
      emit();
    };

    wc.on('page-title-updated', (_e, title) => {
      tab.title = title || tab.title;
      emit();
    });
    wc.on('page-favicon-updated', (_e, icons) => {
      tab.favicon = icons?.[0] || tab.favicon;
      emit();
    });
    wc.on('did-start-loading', () => {
      tab.loading = true;
      emit();
    });
    wc.on('did-stop-loading', () => {
      tab.loading = false;
      update();
    });
    wc.on('did-navigate', (_e, url) => {
      tab.url = url;
      update();
      this.ctx.accelerator.warmFor(url);
    });
    wc.on('did-navigate-in-page', (_e, url) => {
      tab.url = url;
      emit();
    });
    wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      tab.loading = false;
      tab.title = '无法访问此页面';
      tab.url = url;
      emit();
      wc.loadFile(path.join(RENDERER, 'chrome', 'error.html'), {
        query: { code: String(code), desc: desc || '', url: url || '' }
      }).catch(() => {});
    });
    wc.on('media-started-playing', () => {
      tab.isGame = this.isGameUrl(tab.url) || tab.isGame;
    });

    wc.setWindowOpenHandler(({ url }) => {
      this.openTab(url);
      return { action: 'deny' };
    });

    wc.on('will-navigate', (e, url) => {
      if (url.startsWith('mailto:') || url.startsWith('tel:')) {
        e.preventDefault();
        electronShell.openExternal(url);
      }
    });

    wc.on('context-menu', (_e, params) => this.showContextMenu(tab, params));

    wc.on('before-input-event', (event, input) => {
      if (this.handleShortcut(input)) event.preventDefault();
    });

    wc.on('render-process-gone', () => {
      tab.loading = false;
      tab.title = '页面崩溃了';
      emit();
    });
  }

  isGameUrl(url) {
    if (!url) return false;
    if (/\.swf(\?|$)/i.test(url)) return true;
    try {
      const host = new URL(url).hostname;
      if (host.includes('mole') || host.includes('61.com') || host.includes('61player')) return true;
      return this.ctx.accelerator.isWhitelisted(url);
    } catch {
      return false;
    }
  }

  activeTab() {
    return this.tabs.find((t) => t.id === this.activeId) || null;
  }

  selectTab(id) {
    if (!this.tabs.some((t) => t.id === id)) return;
    this.activeId = id;
    this.layout();
    const t = this.activeTab();
    if (t) {
      t.view.webContents.focus();
      this.ctx.accelerator.tuneTabContents(t.view.webContents, { isGameTab: t.isGame });
    }
    this.pushChrome();
  }

  closeTab(id) {
    const idx = this.tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const [tab] = this.tabs.splice(idx, 1);
    try {
      this.win.contentView.removeChildView(tab.view);
    } catch {}
    try {
      tab.view.webContents.close();
    } catch {}

    if (this.activeId === id) {
      const next = this.tabs[idx] || this.tabs[idx - 1] || null;
      this.activeId = next ? next.id : null;
    }
    if (!this.tabs.length) {
      this.win.close();
      return;
    }
    this.layout();
    this.pushChrome();
  }

  /** 把标签从当前窗口摘下来，返回 view 交给新窗口收养 */
  detachTab(id) {
    const idx = this.tabs.findIndex((t) => t.id === id);
    if (idx === -1 || this.tabs.length <= 1) return null;
    const [tab] = this.tabs.splice(idx, 1);
    try {
      this.win.contentView.removeChildView(tab.view);
    } catch {}
    if (this.activeId === id) {
      const next = this.tabs[idx] || this.tabs[idx - 1];
      this.activeId = next ? next.id : null;
    }
    this.dragging = false;
    this.layout();
    this.pushChrome();
    return tab;
  }

  adoptTab(view, index = -1) {
    return this.createTab({ adopt: view, index });
  }

  openTab(url, { background = false } = {}) {
    const tab = this.createTab({ url, activate: !background });
    if (this.ctx.accelerator.enabled) this.ctx.accelerator.warmFor(url);
    return tab;
  }

  reorderTab(id, toIndex) {
    const from = this.tabs.findIndex((t) => t.id === id);
    if (from === -1) return;
    const [tab] = this.tabs.splice(from, 1);
    const clamped = Math.max(0, Math.min(this.tabs.length, toIndex));
    this.tabs.splice(clamped, 0, tab);
    this.pushChrome();
  }

  navigate(input, { tabId } = {}) {
    const tab = tabId ? this.tabs.find((t) => t.id === tabId) : this.activeTab();
    if (!tab) return;
    const { resolveInput } = require('./search');
    const engine = this.ctx.settings.get('searchEngine');
    const url = resolveInput(input, engine);
    this.ctx.accelerator.warmFor(url);
    tab.view.webContents.loadURL(url).catch(() => {});
    this.pushChrome();
  }

  goBack(tab = this.activeTab()) {
    if (tab && tab.view.webContents.navigationHistory.canGoBack()) tab.view.webContents.navigationHistory.goBack();
  }

  goForward(tab = this.activeTab()) {
    if (tab && tab.view.webContents.navigationHistory.canGoForward()) tab.view.webContents.navigationHistory.goForward();
  }

  reload(tab = this.activeTab()) {
    if (tab) tab.view.webContents.reload();
  }

  stop(tab = this.activeTab()) {
    if (tab) tab.view.webContents.stop();
  }

  zoom(tab, delta) {
    if (!tab) return;
    const cur = tab.view.webContents.getZoomFactor();
    const next = Math.min(3, Math.max(0.4, cur + delta));
    tab.view.webContents.setZoomFactor(next);
    this.pushChrome();
  }

  /* ---------------- 快捷键 ---------------- */

  bindShortcuts(wc) {
    wc.on('before-input-event', (event, input) => {
      if (this.handleShortcut(input)) event.preventDefault();
    });
  }

  rightAnchor() {
    const [w] = this.win.getContentSize();
    return { x: w, y: 40, width: 0, height: 0 };
  }

  cycleTab(delta) {
    if (this.tabs.length < 2) return;
    const idx = this.tabs.findIndex((t) => t.id === this.activeId);
    const next = (idx + delta + this.tabs.length) % this.tabs.length;
    this.selectTab(this.tabs[next].id);
  }

  handleShortcut(input) {
    if (input.type !== 'keyDown') return false;
    const ctrl = input.control || input.meta;
    const shift = input.shift;
    const key = String(input.key).toLowerCase();
    const tab = this.activeTab();

    if (input.key === 'F12') {
      tab?.view.webContents.toggleDevTools();
      return true;
    }
    if (input.key === 'F11') {
      this.win.setFullScreen(!this.win.isFullScreen());
      return true;
    }
    if (input.key === 'F5') {
      this.reload();
      return true;
    }

    if (ctrl && shift) {
      if (key === 'r') {
        tab?.view.webContents.reloadIgnoringCache();
        return true;
      }
      if (key === 'e') {
        this.openPopover('extensions', this.rightAnchor(), { width: 400, height: 520 });
        return true;
      }
      if (key === 'tab') {
        this.cycleTab(-1);
        return true;
      }
      return false;
    }

    if (ctrl) {
      switch (key) {
        case 't':
          this.openTab('ink://newtab');
          return true;
        case 'w':
          this.closeTab(this.activeId);
          return true;
        case 'n':
          this.ctx.hooks?.newWindow?.();
          return true;
        case 'r':
          this.reload();
          return true;
        case 'l':
          this.focusAddressBar();
          return true;
        case 'j':
          this.openPopover('downloads', this.rightAnchor(), { width: 420, height: 520 });
          return true;
        case 'o':
          this.ctx.hooks?.openSwf?.();
          return true;
        case ',':
          this.openTab('ink://settings');
          return true;
        case '=':
        case '+':
          this.zoom(tab, 0.1);
          return true;
        case '-':
          this.zoom(tab, -0.1);
          return true;
        case '0':
          tab?.view.webContents.setZoomFactor(1);
          return true;
        case 'tab':
          this.cycleTab(1);
          return true;
        default:
          return false;
      }
    }

    if (input.alt && key === 'arrowleft') {
      this.goBack();
      return true;
    }
    if (input.alt && key === 'arrowright') {
      this.goForward();
      return true;
    }
    return false;
  }

  /* ---------------- 布局 ---------------- */

  layout() {
    if (this.closed || !this.win || this.win.isDestroyed()) return;
    const [w, h] = this.win.getContentSize();
    const fullscreen = this.win.isFullScreen();
    const chromeH = fullscreen ? 0 : CHROME_H;
    for (const t of this.tabs) {
      if (!t.view) continue;
      const visible = t.id === this.activeId && !this.dragging;
      t.view.setVisible(visible);
      if (visible) t.view.setBounds({ x: 0, y: chromeH, width: w, height: Math.max(0, h - chromeH) });
    }
    this.sendToChrome('shell:layout', { chromeHeight: chromeH, fullscreen });
  }

  /** 拖动标签时临时隐藏页面视图，让指针事件继续落到外壳上（否则拖不出去） */
  setDragState(dragging) {
    this.dragging = Boolean(dragging);
    this.layout();
  }

  /* ---------------- 外壳通信 ---------------- */

  sendToChrome(channel, payload) {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send(channel, payload);
  }

  stateSnapshot() {
    const empty = { tabs: [], activeId: null, nav: null, chromeHeight: CHROME_H };
    if (!this.win || this.win.isDestroyed()) return empty;

    const active = this.activeTab();
    const liveActive = active && active.view && !active.view.webContents.isDestroyed() ? active : null;

    return {
      tabs: this.tabs
        .filter((t) => t.view && !t.view.webContents.isDestroyed())
        .map((t) => ({
          id: t.id,
          title: t.title || '新标签页',
          url: t.url,
          favicon: t.favicon,
          loading: t.loading,
          isGame: t.isGame
        })),
      activeId: this.activeId,
      chromeHeight: this.win.isFullScreen() ? 0 : CHROME_H,
      nav: liveActive
        ? {
            canGoBack: liveActive.view.webContents.navigationHistory.canGoBack(),
            canGoForward: liveActive.view.webContents.navigationHistory.canGoForward(),
            loading: liveActive.loading,
            url: liveActive.url,
            secure: /^https:/i.test(liveActive.url) || /^ink:/i.test(liveActive.url),
            zoom: liveActive.view.webContents.getZoomFactor()
          }
        : null
    };
  }

  pushChrome() {
    if (!this.win || this.win.isDestroyed()) return;
    try {
      this.sendToChrome('shell:state', this.stateSnapshot());
    } catch (err) {
      // 窗口正在销毁时可能拿不到 navigationHistory，忽略即可
    }
  }

  focusAddressBar() {
    this.sendToChrome('shell:focus-address');
  }

  /* ---------------- 弹层 ---------------- */

  openPopover(type, anchor, size = {}) {
    if (this.popover) {
      // 已打开 → 再点一次视为关闭
      this.closePopover();
      return;
    }
    // 点击按钮时弹层先失焦关闭，随后的 click 不应立刻又打开
    if (Date.now() - this.popoverClosedAt < 260) return;

    const wb = this.win.getContentBounds();
    const width = size.width || 380;
    const height = size.height || 480;
    const x = Math.round(wb.x + (anchor?.x || wb.width - width) + (anchor?.width || 0) - width);
    const y = Math.round(wb.y + (anchor?.y || CHROME_H) + (anchor?.height || 0) + 6);

    const pop = new BrowserWindow({
      x: Math.max(0, x),
      y,
      width,
      height,
      parent: this.win,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: true,
      show: false,
      webPreferences: {
        preload: POPOVER_PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false
      }
    });

    pop.loadFile(path.join(RENDERER, 'popover', 'index.html'), { query: { type } });
    pop.once('ready-to-show', () => pop.show());
    pop.on('blur', () => {
      this.popoverClosedAt = Date.now();
      this.closePopover(true);
    });
    pop.on('closed', () => {
      if (this.popover === pop) {
        this.popover = null;
        this.popoverType = null;
      }
    });

    this.popover = pop;
    this.popoverType = type;
  }

  closePopover(force = false) {
    if (!this.popover) return;
    const pop = this.popover;
    this.popover = null;
    this.popoverType = null;
    this.popoverClosedAt = Date.now();
    if (!pop.isDestroyed()) pop.close();
  }

  popoverContext() {
    return {
      settings: this.ctx.settings.all(),
      downloads: this.ctx.downloads.snapshot(),
      extensions: this.ctx.extensions.snapshot()
    };
  }

  showContextMenu(tab, params) {
    const { Menu, MenuItem } = require('electron');
    const menu = new Menu();
    if (params.linkURL) {
      menu.append(new MenuItem({ label: '在新标签页打开链接', click: () => this.openTab(params.linkURL, { background: true }) }));
      menu.append(new MenuItem({ label: '复制链接地址', click: () => require('electron').clipboard.writeText(params.linkURL) }));
      menu.append(new MenuItem({ type: 'separator' }));
    }
    if (params.selectionText) {
      menu.append(new MenuItem({ label: '复制', role: 'copy' }));
      menu.append(new MenuItem({ type: 'separator' }));
    }
    if (params.isEditable) {
      menu.append(new MenuItem({ label: '剪切', role: 'cut' }));
      menu.append(new MenuItem({ label: '粘贴', role: 'paste' }));
      menu.append(new MenuItem({ type: 'separator' }));
    }
    menu.append(new MenuItem({ label: '后退', enabled: tab.view.webContents.navigationHistory.canGoBack(), click: () => this.goBack(tab) }));
    menu.append(new MenuItem({ label: '前进', enabled: tab.view.webContents.navigationHistory.canGoForward(), click: () => this.goForward(tab) }));
    menu.append(new MenuItem({ label: '刷新', click: () => this.reload(tab) }));
    menu.append(new MenuItem({ type: 'separator' }));
    menu.append(new MenuItem({ label: '检查元素', click: () => tab.view.webContents.inspectElement(params.x, params.y) }));
    menu.popup({ window: this.win });
  }
}

module.exports = { Shell, CHROME_H, TABBAR_H, TOOLBAR_H };
