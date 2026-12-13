'use strict';

/**
 * 生成应用图标 build/icon.png（512×512）。
 * 用 Electron 自己渲染 SVG，避免引入额外的图形依赖。
 *
 *   npx electron scripts/make-icon.js
 */

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const SVG = `
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#6f6ff0"/>
      <stop offset="55%" stop-color="#8f6bf2"/>
      <stop offset="100%" stop-color="#c06cf0"/>
    </linearGradient>
    <linearGradient id="drop" x1="0" y1="0" x2="0.6" y2="1">
      <stop offset="0%" stop-color="#ffffff"/>
      <stop offset="100%" stop-color="#ece9ff"/>
    </linearGradient>
  </defs>
  <rect x="16" y="16" width="480" height="480" rx="112" fill="url(#bg)"/>
  <path d="M256 96c64 78 120 138 120 208a120 120 0 0 1-240 0c0-70 56-130 120-208z" fill="url(#drop)"/>
  <path d="M256 214c31 38 56 68 56 100a56 56 0 0 1-112 0c0-32 25-62 56-100z" fill="#8f6bf2" opacity="0.92"/>
  <circle cx="352" cy="176" r="18" fill="#ffffff" opacity="0.8"/>
</svg>`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 512,
    height: 512,
    show: false,
    frame: false,
    backgroundColor: '#00000000',
    webPreferences: { offscreen: true }
  });

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;background:transparent;overflow:hidden}
  </style></head><body>${SVG}</body></html>`;

  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise((r) => setTimeout(r, 600));

  const image = await win.webContents.capturePage();
  const out = path.join(__dirname, '..', 'build', 'icon.png');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, image.toPNG());
  console.log('[icon] saved', out, image.getSize());
  app.quit();
});
