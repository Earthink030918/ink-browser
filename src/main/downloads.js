'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { shell, app } = require('electron');

/**
 * 下载管理器：进度、暂停/继续、取消、打开、定位。
 * 通过 onChange 把快照推给浏览器外壳 UI（右上角下载图标）。
 */
class DownloadManager {
  constructor(session, settings, onChange) {
    this.session = session;
    this.settings = settings;
    this.onChange = onChange || (() => {});
    this.items = new Map();
    this.handles = new Map(); // id -> Electron DownloadItem
    this.seq = 0;
    this.attached = false;
  }

  defaultDir() {
    const env = process.env.INK_DOWNLOAD_DIR;
    if (env && env.trim()) return env;
    const custom = this.settings.get('downloadDir');
    return custom && custom.trim() ? custom : app.getPath('downloads');
  }

  attach() {
    if (this.attached) return;
    this.attached = true;
    this.session.on('will-download', (event, item) => this.track(item));
  }

  track(item) {
    const id = ++this.seq;
    const record = {
      id,
      filename: item.getFilename(),
      url: item.getURL(),
      savePath: '',
      totalBytes: item.getTotalBytes(),
      receivedBytes: 0,
      state: 'progressing',
      startedAt: Date.now(),
      speed: 0,
      _lastBytes: 0,
      _lastTick: Date.now()
    };

    if (this.settings.get('askDownloadPath')) {
      // 让 Electron 弹系统保存框
    } else {
      const dir = this.defaultDir();
      let target = path.join(dir, record.filename);
      let n = 1;
      const ext = path.extname(record.filename);
      const base = path.basename(record.filename, ext);
      while (fs.existsSync(target)) target = path.join(dir, `${base} (${n++})${ext}`);
      try {
        item.setSavePath(target);
      } catch {}
    }

    this.items.set(id, record);
    this.handles.set(id, item);
    item._inkId = id;
    this.emit();

    item.on('updated', (_e, state) => {
      const r = this.items.get(id);
      if (!r) return;
      r.receivedBytes = item.getReceivedBytes();
      r.totalBytes = item.getTotalBytes();
      r.savePath = item.getSavePath() || r.savePath;
      r.state = state === 'interrupted' ? 'interrupted' : item.isPaused() ? 'paused' : 'progressing';

      const now = Date.now();
      const dt = (now - r._lastTick) / 1000;
      if (dt > 0.4) {
        r.speed = Math.max(0, (r.receivedBytes - r._lastBytes) / dt);
        r._lastBytes = r.receivedBytes;
        r._lastTick = now;
        this.emit();
      }
    });

    item.once('done', (_e, state) => {
      const r = this.items.get(id);
      if (!r) return;
      r.savePath = item.getSavePath() || r.savePath;
      r.receivedBytes = item.getReceivedBytes();
      r.state = state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted';
      r.finishedAt = Date.now();
      this.handles.delete(id);
      this.emit();
    });
  }

  find(id) {
    return this.items.get(Number(id));
  }

  pause(id) {
    const it = this.handles.get(Number(id));
    if (it && !it.isPaused()) it.pause();
  }

  resume(id) {
    const it = this.handles.get(Number(id));
    if (it && it.canResume()) it.resume();
  }

  cancel(id) {
    const it = this.handles.get(Number(id));
    if (it) it.cancel();
  }

  open(id) {
    const r = this.find(id);
    if (r && r.state === 'completed' && r.savePath) shell.openPath(r.savePath);
  }

  reveal(id) {
    const r = this.find(id);
    if (r && r.savePath) shell.showItemInFolder(r.savePath);
  }

  remove(id) {
    this.items.delete(Number(id));
    this.emit();
  }

  clearFinished() {
    for (const [id, r] of this.items) {
      if (r.state === 'completed' || r.state === 'cancelled' || r.state === 'interrupted') this.items.delete(id);
    }
    this.emit();
  }

  snapshot() {
    return {
      items: Array.from(this.items.values()).map(({ _lastBytes, _lastTick, ...rest }) => rest).reverse(),
      active: Array.from(this.items.values()).some((r) => r.state === 'progressing' || r.state === 'paused')
    };
  }

  emit() {
    this.onChange(this.snapshot());
  }
}

module.exports = { DownloadManager };
