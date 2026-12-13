'use strict';

/**
 * 开发辅助：把屏幕截图写到指定路径后退出。
 * 只在设置了 INK_CAPTURE 环境变量时被 require，不参与正常启动流程。
 *
 *   INK_CAPTURE=D:\shot.png npx electron .
 */

const fs = require('node:fs');
const { desktopCapturer, app, nativeImage, BrowserWindow } = require('electron');

module.exports = function capture(outPath, delay = 3500) {
  setTimeout(async () => {
    try {
      const wins = BrowserWindow.getAllWindows();
      console.log('[capture] windows:', wins.length);

      const metrics = app.getAppMetrics();
      const sum = (key) => metrics.reduce((s, p) => s + (p.memory?.[key] || 0), 0) / 1024;
      console.log(
        '[capture] processes:', metrics.length,
        '| private:', sum('privateBytes').toFixed(0) + ' MB',
        '| workingSet:', sum('workingSetSize').toFixed(0) + ' MB'
      );
      for (const m of metrics) {
        const mem = m.memory || {};
        console.log(
          '   -', m.type,
          'private', ((mem.privateBytes || 0) / 1024).toFixed(0) + ' MB',
          'workingSet', ((mem.workingSetSize || 0) / 1024).toFixed(0) + ' MB'
        );
      }
      for (const w of wins) {
        console.log(
          '[capture] bounds=', JSON.stringify(w.getBounds()),
          'content=', JSON.stringify(w.getContentBounds()),
          'menuVisible=', w.isMenuBarVisible(),
          'fullscreen=', w.isFullScreen()
        );
      }

      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: 1920, height: 1080 }
      });
      if (!sources.length) throw new Error('no screen source');
      const png = sources[0].thumbnail.toPNG();
      fs.writeFileSync(outPath, png);

      // 额外存一张顶部裁切图，方便核对标题栏/标签栏细节
      const img = nativeImage.createFromBuffer(png);
      const size = img.getSize();
      const cropped = img.crop({ x: 0, y: 0, width: Math.min(size.width, 1100), height: 130 });
      fs.writeFileSync(outPath.replace(/\.png$/i, '_top.png'), cropped.toPNG());

      // 外壳页面自身的渲染结果（不含原生层）
      const shellPng = await wins[0]?.webContents.capturePage();
      if (shellPng) fs.writeFileSync(outPath.replace(/\.png$/i, '_chrome.png'), shellPng.toPNG());

      console.log('[capture] saved', outPath);
    } catch (err) {
      console.error('[capture] failed', err.message);
    } finally {
      app.quit();
    }
  }, delay);
};
