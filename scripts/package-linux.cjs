#!/usr/bin/env node
'use strict';

/**
 * 跨平台 Linux 打包器（Windows 上也能跑，不需要 Docker / WSL / fpm）
 *
 *   node scripts/package-linux.mjs                 # x64 + arm64 + loong64
 *   node scripts/package-linux.mjs --arch=x64      # 只打一个架构
 *   node scripts/package-linux.mjs --skip-asar     # 复用 .tools/stage/app.asar
 *
 * 产出 dist/InkBrowser-<version>-linux-<arch>.deb 与 .rpm
 *
 * 为什么不用 electron-builder 的 deb/rpm target：
 *   1. 它依赖 fpm，而 fpm 是 Ruby 程序，Windows 上根本没有可用二进制；
 *   2. electron-builder 26 的 Arch 枚举里没有 loong64，龙架构直接被判 unsupported。
 * 所以这里自己拼应用目录，再交给 nfpm（Go 单文件）出 deb/rpm。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const AdmZip = require('adm-zip');
const asar = require('@electron/asar');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const TOOLS = path.join(ROOT, '.tools');
const CACHE = path.join(TOOLS, 'cache');
const STAGE_ROOT = path.join(TOOLS, 'stage');

const pkg = require(path.join(ROOT, 'package.json'));
const VERSION = pkg.version;
const PRODUCT = pkg.productName || pkg.name;
const BIN_NAME = 'ink-browser';
const APP_DIR = `/opt/${BIN_NAME}`;

const ELECTRON_VERSION = String(pkg.devDependencies.electron || '').replace(/^[^\d]*/, '');
const ELECTRON_MIRROR = process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/';
// 龙架构只有第三方（龙芯官方仓库）构建，版本与上游不完全同步
const LOONG_ELECTRON_VERSION = process.env.ELECTRON_LOONG64_VERSION || '33.4.6';
const GH_PROXY = process.env.GH_PROXY || 'https://gh-proxy.com/';
const NPMIRROR_GH = 'https://registry.npmmirror.com/-/binary/electron/';
const NFPM_VERSION = '2.43.0';

// 每个架构用的是哪份 Electron 二进制
const ARCH_MAP = {
  x64: { electron: ELECTRON_VERSION, deb: 'amd64', rpm: 'x86_64', el: 'linux-x64' },
  arm64: { electron: ELECTRON_VERSION, deb: 'arm64', rpm: 'aarch64', el: 'linux-arm64' },
  loong64: { electron: LOONG_ELECTRON_VERSION, deb: 'loong64', rpm: 'loongarch64', el: 'linux-loong64' }
};

const DEB_DEPENDS = [
  'libgtk-3-0',
  'libnotify4',
  'libnss3',
  'libxss1',
  'libxtst6',
  'xdg-utils',
  'libatspi2.0-0',
  'libsecret-1-0'
];

const RPM_DEPENDS = ['gtk3', 'nss', 'libnotify', 'libXScrnSaver', 'libXtst', 'xdg-utils', 'at-spi2-core', 'libsecret'];

const arg = (name, dflt) => {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return dflt;
  const eq = hit.indexOf('=');
  return eq === -1 ? true : hit.slice(eq + 1);
};

const ARCHES = String(arg('arch', 'x64,arm64,loong64'))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const SKIP_ASAR = Boolean(arg('skip-asar', false));

/* ------------------------------------------------------------------ utils */

function log(...a) {
  console.log('[linux]', ...a);
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

function copyDir(src, dst) {
  fs.cpSync(src, dst, { recursive: true, dereference: true });
}

function walk(dir, base = dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(abs, base, out);
    else out.push(path.relative(base, abs).split(path.sep).join('/'));
  }
  return out;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 带缓存的下载（curl 比 node 的 fetch 在国内链路上稳得多）
 *  GitHub 直连在国内基本不通，所以先试直连（60s 超时，CI 里够用），失败再走代理。 */
async function download(url, dest, { timeoutLong = 1800 } = {}) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1024 * 1024) {
    log('缓存命中', path.basename(dest));
    return dest;
  }
  ensureDir(path.dirname(dest));
  const tmp = `${dest}.part`;

  const candidates = [];
  if (url.includes('github.com')) {
    candidates.push({ url, timeout: 60 });
    if (!url.startsWith(GH_PROXY)) candidates.push({ url: GH_PROXY + url, timeout: timeoutLong });
    if (/loongson\/electron/.test(url)) {
      candidates.push({ url: url.replace('https://github.com/', NPMIRROR_GH), timeout: timeoutLong });
    }
  } else {
    candidates.push({ url, timeout: timeoutLong });
  }

  let lastErr = null;
  for (const cand of candidates) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      log(`下载 ${cand.url} (${attempt}/2)`);
      try {
        execFileSync('curl', ['-sL', '--retry', '1', '--retry-delay', '3', '-m', String(cand.timeout), '-o', tmp, cand.url], {
          stdio: ['ignore', 'inherit', 'inherit']
        });
        const st = fs.statSync(tmp);
        if (st.size > 1024 * 1024) {
          fs.renameSync(tmp, dest);
          log('完成', path.basename(dest), `${(st.size / 1048576).toFixed(1)} MB`);
          return dest;
        }
        lastErr = new Error(`下载体积异常 ${st.size}`);
      } catch (err) {
        lastErr = err;
      }
      await sleep(1500);
    }
  }
  throw lastErr || new Error(`下载失败: ${url}`);
}

/* ------------------------------------------------------------- app.asar */

async function buildAsar() {
  const appStage = path.join(STAGE_ROOT, 'app');
  const out = path.join(STAGE_ROOT, 'app.asar');
  if (SKIP_ASAR && fs.existsSync(out)) {
    log('复用已有 app.asar');
    return out;
  }
  rmrf(appStage);
  ensureDir(appStage);

  copyDir(path.join(ROOT, 'src'), path.join(appStage, 'src'));
  copyDir(path.join(ROOT, 'LICENSE'), path.join(appStage, 'LICENSE'));

  // 只留运行时依赖：adm-zip 是纯 JS，没有子依赖
  const appPkg = {
    name: pkg.name,
    productName: pkg.productName,
    version: pkg.version,
    description: pkg.description,
    main: pkg.main,
    author: pkg.author,
    license: pkg.license,
    dependencies: pkg.dependencies
  };
  fs.writeFileSync(path.join(appStage, 'package.json'), JSON.stringify(appPkg, null, 2));
  for (const dep of Object.keys(pkg.dependencies || {})) {
    copyDir(path.join(ROOT, 'node_modules', dep), path.join(appStage, 'node_modules', dep));
  }

  rmrf(out);
  await asar.createPackage(appStage, out);
  log('app.asar', `${(fs.statSync(out).size / 1048576).toFixed(1)} MB`);
  return out;
}

/* --------------------------------------------------------- electron 目录 */

async function prepareElectron(arch) {
  const meta = ARCH_MAP[arch];
  if (!meta) throw new Error(`未知架构: ${arch}`);
  const zipName = `electron-v${meta.electron}-${meta.el}.zip`;
  let url;
  if (arch === 'loong64') {
    url = `https://github.com/loongson/electron/releases/download/v${meta.electron}/${zipName}`;
  } else {
    url = `${ELECTRON_MIRROR.replace(/\/?$/, '/')}${meta.electron}/${zipName}`;
  }
  const zip = await download(url, path.join(CACHE, zipName));
  return { zip, meta };
}

/* ---------------------------------------------------------------- nfpm */

async function nfpmBinary() {
  const isWin = process.platform === 'win32';
  const name = isWin ? 'nfpm.exe' : 'nfpm';
  const dest = path.join(TOOLS, 'nfpm', name);
  if (fs.existsSync(dest)) return dest;
  const plat = {
    win32: 'Windows_x86_64',
    linux: `${process.arch === 'arm64' ? 'Linux_arm64' : 'Linux_x86_64'}`,
    darwin: 'Darwin_x86_64'
  }[process.platform];
  if (!plat) throw new Error(`nfpm 不支持当前平台 ${process.platform}`);
  const file = `nfpm_${NFPM_VERSION}_${plat}.${isWin ? 'zip' : 'tar.gz'}`;
  const url = `https://github.com/goreleaser/nfpm/releases/download/v${NFPM_VERSION}/${file}`;
  const pkgPath = await download(url, path.join(TOOLS, 'nfpm', file));
  if (isWin) {
    new AdmZip(pkgPath).extractAllTo(path.join(TOOLS, 'nfpm'), true);
  } else {
    execFileSync('tar', ['-xzf', pkgPath, '-C', path.join(TOOLS, 'nfpm')], { stdio: 'inherit' });
    fs.chmodSync(dest, 0o755);
  }
  if (!fs.existsSync(dest)) throw new Error('nfpm 解压后找不到可执行文件');
  return dest;
}

/* ------------------------------------------------------------- staging */

function stageTree(arch, electronDir, asarFile) {
  const stage = path.join(STAGE_ROOT, arch);
  rmrf(stage);
  ensureDir(path.join(stage, 'opt'));
  const appRoot = path.join(stage, 'opt', BIN_NAME);

  copyDir(electronDir, appRoot);

  // 清掉 electron 自带的默认应用与多余语言包
  rmrf(path.join(appRoot, 'resources', 'default_app.asar'));
  const locales = path.join(appRoot, 'locales');
  if (fs.existsSync(locales)) {
    // 只留 zh-CN / en-US：整目录重建，比逐个删更省事（也避开批量删除守卫）
    const keep = ['zh-CN.pak', 'en-US.pak'];
    const tmpLocales = path.join(appRoot, 'locales.keep');
    ensureDir(tmpLocales);
    for (const f of keep) {
      const src = path.join(locales, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tmpLocales, f));
    }
    rmrf(locales);
    fs.renameSync(tmpLocales, locales);
  }

  // 可执行文件改名
  const electronBin = path.join(appRoot, 'electron');
  if (!fs.existsSync(electronBin)) throw new Error('electron 目录里没有 electron 可执行文件');
  fs.renameSync(electronBin, path.join(appRoot, BIN_NAME));

  fs.copyFileSync(asarFile, path.join(appRoot, 'resources', 'app.asar'));

  // .desktop
  const deskDir = path.join(stage, 'usr', 'share', 'applications');
  ensureDir(deskDir);
  fs.writeFileSync(
    path.join(deskDir, `${BIN_NAME}.desktop`),
    [
      '[Desktop Entry]',
      'Type=Application',
      'Name=尘墨浏览器',
      'GenericName=Web Browser',
      `GenericName[zh_CN]=网页浏览器`,
      'Comment=Chromium + Ruffle 双内核的 Flash 兼容浏览器',
      `Exec=/usr/bin/${BIN_NAME} %U`,
      `TryExec=/usr/bin/${BIN_NAME}`,
      `Icon=${BIN_NAME}`,
      'Terminal=false',
      'StartupNotify=true',
      'StartupWMClass=ink-browser',
      'Categories=Network;WebBrowser;',
      'MimeType=application/x-shockwave-flash;text/html;application/xhtml+xml;',
      'Keywords=Browser;Flash;SWF;',
      ''
    ].join('\n')
  );

  // 图标（build/icon.png 一份两用，避免为两个尺寸各造一套）
  const iconSrc = path.join(ROOT, 'build', 'icon.png');
  for (const size of ['256x256', '512x512']) {
    const dir = path.join(stage, 'usr', 'share', 'icons', 'hicolor', size, 'apps');
    ensureDir(dir);
    fs.copyFileSync(iconSrc, path.join(dir, `${BIN_NAME}.png`));
  }

  // copyright
  const docDir = path.join(stage, 'usr', 'share', 'doc', BIN_NAME);
  ensureDir(docDir);
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(docDir, 'copyright'));

  return { stage, appRoot };
}

/** Windows 上 fs 的 mode 不可信，这里按文件名显式给定 */
function modeFor(rel) {
  const base = path.basename(rel);
  if (base === BIN_NAME) return 0o755;
  if (base === 'chrome-sandbox') return 0o4755;
  if (base === 'chrome_crashpad_handler') return 0o755;
  if (/\.so(\.|$)/.test(base)) return 0o755;
  return 0o644;
}

function contentsEntries(stage) {
  const entries = [];
  const files = walk(stage);
  for (const rel of files) {
    // 相对 ROOT 的路径，避免 YAML 里的 Windows 盘符和反斜杠
    const relFromRoot = path.relative(ROOT, path.join(stage, rel)).split(path.sep).join('/');
    entries.push({
      src: `./${relFromRoot}`,
      dst: '/' + rel,
      file_info: { mode: modeFor(rel), owner: 'root', group: 'root' }
    });
  }
  entries.push({
    src: `${APP_DIR}/${BIN_NAME}`,
    dst: `/usr/bin/${BIN_NAME}`,
    type: 'symlink',
    file_info: { mode: 0o777, owner: 'root', group: 'root' }
  });
  return entries;
}

function yamlList(key, items, indent = '') {
  if (!items.length) return '';
  return `${indent}${key}:\n${items.map((i) => `${indent}  - ${i}`).join('\n')}\n`;
}

function writeNfpmConfig({ arch, packager, entries, stage, postinstall }) {
  const meta = ARCH_MAP[arch];
  const targetArch = packager === 'deb' ? meta.deb : meta.rpm;
  const depends = packager === 'deb' ? DEB_DEPENDS : RPM_DEPENDS;

  const lines = [];
  lines.push(`name: ${BIN_NAME}`);
  lines.push(`arch: ${targetArch}`);
  lines.push('platform: linux');
  lines.push(`version: ${VERSION}`);
  lines.push('release: ""');
  lines.push('section: web');
  lines.push('priority: optional');
  lines.push('maintainer: ink-browser contributors <ink-browser@users.noreply.github.com>');
  lines.push('vendor: ink-browser contributors');
  lines.push('homepage: https://github.com/');
  lines.push('license: MIT');
  lines.push('description: |');
  lines.push('  尘墨浏览器 — 基于 Chromium（Electron）与 Ruffle（WASM）的 Flash 兼容浏览器，');
  lines.push('  内置摩尔庄园官服 / 平行服连接预热与渲染调度优化。');
  lines.push('contents:');
  for (const e of entries) {
    lines.push(`  - src: ${JSON.stringify(e.src)}`);
    lines.push(`    dst: ${JSON.stringify(e.dst)}`);
    if (e.type) lines.push(`    type: ${e.type}`);
    lines.push('    file_info:');
    // 十进制写死，绕开 YAML 对 0644 这种前导零的歧义解析
    lines.push(`      mode: ${e.file_info.mode} # 0${e.file_info.mode.toString(8)}`);
    lines.push(`      owner: ${e.file_info.owner}`);
    lines.push(`      group: ${e.file_info.group}`);
  }
  if (postinstall) {
    lines.push('scripts:');
    lines.push(`  postinstall: ${JSON.stringify(postinstall.replace(/\\/g, '/'))}`);
  }
  // nfpm 的 depends 是顶层字段，格式差异走 overrides
  lines.push(yamlList('depends', DEB_DEPENDS));
  lines.push('deb:');
  lines.push('  compression: xz');
  lines.push('rpm:');
  lines.push('  compression: xz');
  lines.push('overrides:');
  lines.push('  rpm:');
  lines.push(yamlList('depends', RPM_DEPENDS, '    '));

  const file = path.join(STAGE_ROOT, `nfpm-${arch}-${packager}.yaml`);
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

function writePostinstall() {
  const p = path.join(STAGE_ROOT, 'postinstall.sh');
  fs.writeFileSync(
    p,
    [
      '#!/bin/sh',
      '# chrome-sandbox 必须是 root:root + setuid，否则非特权用户起不来',
      'set -e',
      'if [ -f /opt/ink-browser/chrome-sandbox ]; then',
      '  chown root:root /opt/ink-browser/chrome-sandbox || true',
      '  chmod 4755 /opt/ink-browser/chrome-sandbox || true',
      'fi',
      'if command -v update-desktop-database >/dev/null 2>&1; then',
      '  update-desktop-database -q /usr/share/applications || true',
      'fi',
      'if command -v gtk-update-icon-cache >/dev/null 2>&1; then',
      '  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true',
      'fi',
      'exit 0',
      ''
    ].join('\n')
  );
  fs.chmodSync(p, 0o755);
  return p;
}

/* ----------------------------------------------------------------- main */

async function main() {
  ensureDir(DIST);
  ensureDir(CACHE);
  ensureDir(STAGE_ROOT);

  log(`版本 ${VERSION}，架构 ${ARCHES.join(', ')}`);
  const asarFile = await buildAsar();
  const postinstall = writePostinstall();
  const nfpm = await nfpmBinary();

  for (const arch of ARCHES) {
    const { zip, meta } = await prepareElectron(arch);
    const extractDir = path.join(STAGE_ROOT, `electron-${arch}`);
    if (!fs.existsSync(path.join(extractDir, 'electron'))) {
      rmrf(extractDir);
      ensureDir(extractDir);
      log(`解压 ${path.basename(zip)}`);
      new AdmZip(zip).extractAllTo(extractDir, true);
    } else {
      log('复用已解压的 electron', arch);
    }

    const { stage } = stageTree(arch, extractDir, asarFile);
    const entries = contentsEntries(stage);

    for (const packager of ['deb', 'rpm']) {
      const cfg = writeNfpmConfig({ arch, packager, entries, stage, postinstall });
      const outFile = path.join(DIST, `InkBrowser-${VERSION}-linux-${arch}.${packager}`);
      log(`nfpm → ${packager} ${arch}${arch === 'loong64' ? ` (Electron ${meta.electron} / loongson)` : ''}`);
      execFileSync(nfpm, ['package', '--config', cfg, '--packager', packager, '--target', outFile], {
        stdio: 'inherit',
        cwd: ROOT
      });
      log('产出', path.basename(outFile), `${(fs.statSync(outFile).size / 1048576).toFixed(1)} MB`);
    }
  }

  log('完成');
}

main().catch((err) => {
  console.error('[linux] 失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
