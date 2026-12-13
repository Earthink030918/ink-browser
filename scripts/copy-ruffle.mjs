import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'node_modules', '@ruffle-rs', 'ruffle');
const dest = path.join(root, 'src', 'renderer', 'vendor', 'ruffle');

const SKIP = new Set(['package.json', 'README.md', 'LICENSE.md', '.npmignore']);

// 只保留现代 wasm 构建：mvp 变体是给不支持 wasm 扩展指令的老浏览器用的，
// Chromium 130 用不上，砍掉能省 14MB。sourcemap 也不需要。
function shouldSkipFile(name) {
  if (SKIP.has(name)) return true;
  if (name.endsWith('.map')) return true;
  if (/wasm_mvp_bg\.\w+\.wasm$/.test(name)) return true;
  return false;
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (shouldSkipFile(entry.name)) continue;
    const s = path.join(from, entry.name);
    const d = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

if (!fs.existsSync(src)) {
  console.warn('[ruffle] 未找到 @ruffle-rs/ruffle，跳过复制。执行 npm install 后会自动复制。');
  process.exit(0);
}

fs.rmSync(dest, { recursive: true, force: true });
copyDir(src, dest);

const entry = path.join(dest, 'ruffle.js');
if (!fs.existsSync(entry)) {
  console.error('[ruffle] 复制完成但缺少 ruffle.js，请检查依赖版本。');
  process.exit(1);
}

let total = 0;
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else total += fs.statSync(p).size;
  }
};
walk(dest);

console.log(`[ruffle] 已复制到 src/renderer/vendor/ruffle (${(total / 1048576).toFixed(1)} MB)`);
