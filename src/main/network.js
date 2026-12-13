'use strict';

const dns = require('node:dns').promises;
const { net } = require('electron');

/**
 * 网络加速模块。
 *
 * 明确的能力边界（不做的事）：
 *   - 不做代理 / VPN / 中间人解密，不改变数据包路径；
 *   - 不连接白名单以外的任何主机；
 *   - 不承诺"降低物理延迟"，只降低「首包等待」与「渲染抖动」。
 *
 * 真正做的事：
 *   1. 连接预热：启动与切页时对白名单主机做 DNS 解析 + TCP/TLS 预握手，
 *      把 RTT 从"用户点击后"提前到"用户点击前"。
 *   2. 会话复用：全浏览器共用一个 persist session，Socket 池与 TLS 会话票据复用。
 *   3. 资源预连接：向页面注入 <link rel=preconnect/dns-prefetch>。
 *   4. 渲染调度：游戏标签页关闭后台节流 / 遮挡降频，稳定 60fps 计时器。
 *   5. 磁盘缓存放大：减少重复资源回源。
 */

const SWITCHES = {
  common: [
    ['enable-gpu-rasterization', ''],
    ['enable-zero-copy', ''],
    ['disable-background-timer-throttling', ''],
    ['disable-renderer-backgrounding', ''],
    ['disable-backgrounding-occluded-windows', ''],
    ['disable-features', 'CalculateNativeWinOcclusion,HardwareMediaKeyHandling,MediaSessionService'],
    ['disk-cache-size', String(512 * 1024 * 1024)],
    ['media-cache-size', String(64 * 1024 * 1024)]
  ],
  aggressive: [
    ['enable-quic', ''],
    ['enable-features', 'NetworkServiceInProcess2,CanvasOopRasterization'],
    ['host-resolver-parallelism', '8']
  ]
};

function applyCommandLineSwitches(level) {
  const { app } = require('electron');
  const set = [...SWITCHES.common];
  if (level === 'aggressive') set.push(...SWITCHES.aggressive);
  for (const [key, value] of set) {
    if (value === '') app.commandLine.appendSwitch(key);
    else app.commandLine.appendSwitch(key, value);
  }
}

class NetworkAccelerator {
  constructor(settings, session) {
    this.settings = settings;
    this.session = session;
    this.warmed = new Map(); // host -> timestamp
    this.stats = { warmups: 0, failures: 0, lastWarmup: 0 };
  }

  get level() {
    return this.settings.get('acceleration.level') || 'balanced';
  }

  get enabled() {
    return Boolean(this.settings.get('acceleration.enabled')) && this.level !== 'off';
  }

  hosts() {
    const list = this.settings.get('acceleration.hosts') || [];
    return list.map((h) => String(h).trim()).filter(Boolean);
  }

  isWhitelisted(url) {
    try {
      const host = new URL(url).hostname;
      return this.hosts().some((h) => host === h || host.endsWith('.' + h));
    } catch {
      return false;
    }
  }

  /** 对单个主机做 DNS + TCP/TLS 预热。 */
  async warmHost(host) {
    const last = this.warmed.get(host) || 0;
    if (Date.now() - last < 60_000) return; // 1 分钟内不重复
    this.warmed.set(host, Date.now());
    this.stats.warmups += 1;
    this.stats.lastWarmup = Date.now();

    try {
      await dns.lookup(host, { all: true });
    } catch {
      this.stats.failures += 1;
    }

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      try {
        const req = net.request({ url: `https://${host}/`, method: 'HEAD', session: this.session });
        const timer = setTimeout(() => {
          try {
            req.abort();
          } catch {}
          finish();
        }, 2500);
        req.on('response', () => {
          clearTimeout(timer);
          try {
            req.abort();
          } catch {}
          finish();
        });
        req.on('error', () => {
          clearTimeout(timer);
          this.stats.failures += 1;
          finish();
        });
        req.end();
      } catch {
        finish();
      }
    });
  }

  /** 预热全部白名单主机（并发受限，避免抢占带宽）。 */
  async warmAll() {
    if (!this.enabled) return;
    const hosts = this.hosts();
    const limit = this.level === 'aggressive' ? 6 : 3;
    let i = 0;
    const worker = async () => {
      while (i < hosts.length) {
        const host = hosts[i++];
        await this.warmHost(host);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, hosts.length) }, worker));
  }

  /** 针对某个即将访问的 URL，提前预热其所在的白名单主机。 */
  warmFor(url) {
    if (!this.enabled) return;
    try {
      const host = new URL(url).hostname;
      if (this.hosts().includes(host)) this.warmHost(host);
    } catch {}
  }

  /** 给页面注入的预连接目标。 */
  preconnectTargets() {
    if (!this.enabled) return [];
    return this.hosts().slice(0, 8).map((h) => (h.match(/^\d+\.\d+\.\d+\.\d+$/) ? `http://${h}` : `https://${h}`));
  }

  /** 游戏标签页的渲染调度：关掉节流，锁定帧率。 */
  tuneTabContents(webContents, { isGameTab }) {
    try {
      webContents.setBackgroundThrottling(!isGameTab ? true : false);
    } catch {}
    if (isGameTab) {
      try {
        webContents.setFrameRate(60);
      } catch {}
      try {
        webContents.setAudioMuted(false);
      } catch {}
    }
  }

  statsSnapshot() {
    return { ...this.stats, hosts: this.hosts(), level: this.level, enabled: this.enabled };
  }
}

module.exports = { NetworkAccelerator, applyCommandLineSwitches };
