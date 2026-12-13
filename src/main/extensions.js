'use strict';

const fs = require('node:fs');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { app, dialog } = require('electron');

/**
 * 扩展管理器。
 *
 * 支持三条安装路径：
 *   1. Chrome 应用商店 / 本地 .crx —— 剥掉 CRX 头后按 zip 解包
 *   2. Firefox 附加组件 .xpi —— 本身就是 zip，做 manifest 适配后再加载
 *   3. 已解压目录
 *
 * 关于版本选择的说明：本浏览器锁定 Electron 33（Chromium 130），
 * 因为 Chromium 139 起已彻底移除 MV2 扩展支持，而绝大多数 Firefox
 * 附加组件仍是 MV2。这是"能装 Firefox 扩展"的前提条件。
 */

const FIREFOX_ONLY_PERMISSIONS = new Set([
  'menus',
  'menus.overrideContext',
  'contextualIdentities',
  'sessions',
  'theme',
  'browserSettings',
  'privacy',
  'proxy',
  'pkcs11',
  'captivePortal',
  'nativeMessaging',
  'dns',
  'webRequestFilterResponse',
  'tabHide',
  'identity.email'
]);

const FIREFOX_ONLY_MANIFEST_KEYS = [
  'browser_specific_settings',
  'applications',
  'sidebar_action',
  'page_action',
  'chrome_settings_overrides',
  'protocol_handlers',
  'user_scripts',
  'experiment_apis',
  'browser_url_overrides'
];

function stripCrx(buf) {
  if (buf.length < 16 || buf.subarray(0, 4).toString('latin1') !== 'Cr24') return buf;
  const version = buf.readUInt32LE(4);
  if (version === 3) {
    const headerLen = buf.readUInt32LE(8);
    return buf.subarray(12 + headerLen);
  }
  const pubLen = buf.readUInt32LE(8);
  const sigLen = buf.readUInt32LE(12);
  return buf.subarray(16 + pubLen + sigLen);
}

/** Firefox theme 颜色 → 外壳主题变量 */
function themeFromFirefox(theme) {
  const c = theme?.colors || {};
  const pick = (...keys) => keys.map((k) => c[k]).find(Boolean) || null;
  return {
    kind: 'firefox',
    frame: pick('frame', 'toolbar') || '#f7f7f9',
    toolbar: pick('toolbar', 'frame') || '#ffffff',
    text: pick('tab_background_text', 'toolbar_text', 'bookmark_text') || '#1c1b22',
    accent: pick('tab_line', 'toolbar_field_focus', 'button_background_hover') || '#5b5bd6',
    ntp: pick('ntp_background') || null
  };
}

class ExtensionManager {
  constructor(settings, session, onChange) {
    this.settings = settings;
    this.session = session;
    this.onChange = onChange || (() => {});
    this.root = path.join(app.getPath('userData'), 'extensions');
    this.indexFile = path.join(this.root, 'index.json');
    this.registry = []; // { id, name, version, source, dir, enabled, theme }
    this.loaded = new Map(); // id -> Electron Extension
    this.activeTheme = null;
    fs.mkdirSync(this.root, { recursive: true });
    this.readIndex();
  }

  readIndex() {
    try {
      this.registry = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
    } catch {
      this.registry = [];
    }
  }

  writeIndex() {
    fs.writeFileSync(this.indexFile, JSON.stringify(this.registry, null, 2), 'utf8');
  }

  async loadAll() {
    if (!this.settings.get('extensions.enabled')) return;
    for (const entry of this.registry) {
      if (!entry.enabled) continue;
      await this.loadOne(entry).catch((err) => console.error('[ext] load failed', entry.name, err.message));
    }
    this.recomputeTheme();
    this.onChange(this.snapshot());
  }

  async loadOne(entry) {
    const dir = path.join(this.root, entry.dir);
    if (!fs.existsSync(path.join(dir, 'manifest.json'))) throw new Error('manifest.json 缺失');
    const ext = await this.session.loadExtension(dir, { allowFileAccess: true });
    this.loaded.set(ext.id, ext);
    entry.loadedId = ext.id;
    return ext;
  }

  recomputeTheme() {
    const themed = this.registry.find((e) => e.enabled && e.theme);
    this.activeTheme = themed ? themed.theme : null;
    this.onChange(this.snapshot());
  }

  snapshot() {
    return {
      enabled: Boolean(this.settings.get('extensions.enabled')),
      items: this.registry.map((e) => ({
        id: e.id,
        name: e.name,
        version: e.version,
        source: e.source,
        enabled: e.enabled,
        isTheme: Boolean(e.theme),
        loaded: this.loaded.has(e.loadedId)
      })),
      theme: this.activeTheme
    };
  }

  /** 安装入口：自动识别 .crx / .xpi / .zip / 目录 */
  async installFromFile(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (!['.crx', '.xpi', '.zip'].includes(ext)) {
      return { ok: false, error: '只支持 .crx / .xpi / .zip' };
    }
    const source = ext === '.xpi' ? 'firefox' : ext === '.crx' ? 'chrome' : 'zip';
    const baseName = path.basename(filePath, ext).replace(/[^\w.-]+/g, '-').slice(0, 40) || 'ext';
    const dirName = `${baseName}-${Date.now().toString(36)}`;
    const target = path.join(this.root, dirName);
    fs.mkdirSync(target, { recursive: true });

    try {
      const raw = fs.readFileSync(filePath);
      const buf = stripCrx(raw);
      const zip = new AdmZip(buf);
      zip.extractAllTo(target, true);
      return await this.finalize(target, dirName, source, baseName);
    } catch (err) {
      fs.rmSync(target, { recursive: true, force: true });
      return { ok: false, error: `解包失败：${err.message}` };
    }
  }

  async installUnpacked(dirPath) {
    const baseName = path.basename(dirPath).replace(/[^\w.-]+/g, '-').slice(0, 40) || 'ext';
    const dirName = `${baseName}-${Date.now().toString(36)}`;
    const target = path.join(this.root, dirName);
    fs.cpSync(dirPath, target, { recursive: true });
    return this.finalize(target, dirName, 'local', baseName);
  }

  async finalize(dir, dirName, source, fallbackName) {
    let manifestPath = path.join(dir, 'manifest.json');
    let rootDir = dir;
    if (!fs.existsSync(manifestPath)) {
      // manifest 可能在压缩包内的一层子目录
      const found = this.findManifest(dir);
      if (!found) {
        fs.rmSync(dir, { recursive: true, force: true });
        return { ok: false, error: '压缩包里没有找到 manifest.json' };
      }
      rootDir = path.dirname(found);
      manifestPath = found;
    }

    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      return { ok: false, error: `manifest.json 解析失败：${err.message}` };
    }

    const isFirefoxTheme = Boolean(manifest.theme);
    if (isFirefoxTheme) {
      return this.installTheme(manifest, dirName, rootDir, manifestPath);
    }

    const adapted = this.adaptManifest(manifest, source);
    fs.writeFileSync(manifestPath, JSON.stringify(adapted.manifest, null, 2), 'utf8');

    const entry = {
      id: `${source}:${dirName}`,
      name: adapted.manifest.name || fallbackName,
      version: adapted.manifest.version || '0.0.0',
      source,
      dir: path.relative(this.root, rootDir) || dirName,
      enabled: true,
      warnings: adapted.warnings
    };

    try {
      await this.loadOne(entry);
    } catch (err) {
      entry.enabled = false;
      entry.warnings = [...(entry.warnings || []), `加载失败：${err.message}`];
    }

    this.registry = this.registry.filter((e) => e.dir !== entry.dir);
    this.registry.push(entry);
    this.writeIndex();
    this.onChange(this.snapshot());

    return { ok: true, entry: this.snapshot().items.find((i) => i.id === entry.id), warnings: entry.warnings };
  }

  installTheme(manifest, dirName, rootDir, manifestPath) {
    const theme = themeFromFirefox(manifest.theme);
    const entry = {
      id: `firefox-theme:${dirName}`,
      name: manifest.name || manifest.theme?.colors?.ntp_background || 'Firefox 主题',
      version: manifest.version || '0.0.0',
      source: 'firefox',
      dir: path.relative(this.root, rootDir) || dirName,
      enabled: true,
      theme,
      isThemeOnly: true
    };
    this.registry = this.registry.filter((e) => e.dir !== entry.dir);
    this.registry.push(entry);
    this.writeIndex();
    this.recomputeTheme();
    return { ok: true, entry: this.snapshot().items.find((i) => i.id === entry.id), warnings: ['Firefox 主题已映射到浏览器外壳配色'] };
  }

  /** Firefox manifest → Chromium 可读 manifest */
  adaptManifest(manifest, source) {
    const m = JSON.parse(JSON.stringify(manifest));
    const warnings = [];

    if (source === 'firefox' || m.browser_specific_settings || m.applications) {
      for (const key of FIREFOX_ONLY_MANIFEST_KEYS) delete m[key];

      if (m.browser_action && !m.action) {
        m.action = {
          default_title: m.browser_action.default_title,
          default_popup: m.browser_action.default_popup,
          default_icon: m.browser_action.default_icon
        };
        delete m.browser_action;
        warnings.push('browser_action 已映射为 action');
      }

      if (Array.isArray(m.permissions)) {
        const kept = m.permissions.filter((p) => !FIREFOX_ONLY_PERMISSIONS.has(p));
        const dropped = m.permissions.filter((p) => FIREFOX_ONLY_PERMISSIONS.has(p));
        if (dropped.length) warnings.push(`已移除 Firefox 专有权限：${dropped.join(', ')}`);
        m.permissions = kept;
      }

      if (m.background && m.background.scripts && m.background.service_worker) {
        delete m.background.service_worker;
      }

      if (m.background && m.background.page) {
        delete m.background.page;
        warnings.push('background.page 不受支持，已忽略');
      }

      if (typeof m.content_security_policy === 'string') {
        warnings.push('CSP 为字符串形式，已放宽为默认值');
        delete m.content_security_policy;
      }

      if (m.manifest_version === 3 && m.background?.scripts) {
        warnings.push('MV3 的 background.scripts 不被 Chromium 支持，需 service_worker');
      }
    }

    return { manifest: m, warnings };
  }

  findManifest(dir, depth = 0) {
    if (depth > 3) return null;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isFile() && e.name === 'manifest.json') return path.join(dir, e.name);
    }
    for (const e of entries) {
      if (e.isDirectory() && e.name !== '__MACOSX') {
        const found = this.findManifest(path.join(dir, e.name), depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  async setEnabled(id, enabled) {
    const entry = this.registry.find((e) => e.id === id);
    if (!entry) return this.snapshot();
    entry.enabled = enabled;
    if (enabled) {
      await this.loadOne(entry).catch((err) => {
        entry.enabled = false;
        entry.warnings = [...(entry.warnings || []), err.message];
      });
    } else if (entry.loadedId) {
      try {
        this.session.removeExtension(entry.loadedId);
      } catch {}
      this.loaded.delete(entry.loadedId);
    }
    this.writeIndex();
    this.recomputeTheme();
    return this.snapshot();
  }

  async remove(id) {
    const entry = this.registry.find((e) => e.id === id);
    if (!entry) return this.snapshot();
    if (entry.loadedId) {
      try {
        this.session.removeExtension(entry.loadedId);
      } catch {}
      this.loaded.delete(entry.loadedId);
    }
    const target = path.join(this.root, entry.dir);
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch {}
    this.registry = this.registry.filter((e) => e.id !== id);
    this.writeIndex();
    this.recomputeTheme();
    return this.snapshot();
  }

  async pickAndInstall(parentWindow) {
    const result = await dialog.showOpenDialog(parentWindow, {
      title: '选择扩展文件',
      properties: ['openFile'],
      filters: [
        { name: '浏览器扩展', extensions: ['crx', 'xpi', 'zip'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    });
    if (result.canceled || !result.filePaths.length) return { ok: false, cancelled: true };
    return this.installFromFile(result.filePaths[0]);
  }
}

module.exports = { ExtensionManager, themeFromFirefox };
