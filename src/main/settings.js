'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

/**
 * 摩尔庄园官方服 / 平行服的默认加速白名单。
 * 来源：官方客户端 resources/app/config.json 与 mole-client/config.json（本地只读提取）。
 * 用户可在设置页增删；不填则加速模块不预热任何主机。
 */
const DEFAULT_MOLE_HOSTS = [
  'mole.61.com',
  'mole.61player.com',
  'mole.61player.asia',
  'mole-sub.61player.com',
  '175.178.55.57',
  'mole-mirror.kuro-smc.moe'
];

const DEFAULTS = {
  version: 1,
  homepage: 'ink://newtab',
  searchEngine: 'bing',
  theme: 'system',
  downloadDir: '',
  askDownloadPath: false,
  acceleration: {
    enabled: true,
    level: 'balanced', // off | balanced | aggressive
    hosts: DEFAULT_MOLE_HOSTS.slice(),
    preconnectOnStartup: true
  },
  tabs: {
    backgroundThrottling: false,
    hibernateAfterMinutes: 30
  },
  extensions: {
    enabled: true
  },
  flash: {
    // 伪装 navigator.plugins / mimeTypes，让"检测本机 Flash"的入口页放行
    stealth: true,
    // 0 = 跟随 SWF 自身帧率；摩尔庄园系列固定 24（否则高刷屏会双倍速推进逻辑）
    frameRate: 0,
    wmode: 'opaque',
    allowNetworking: 'all',
    // 设备字体：'canvas' = 跟随系统字体（默认，中文正常显示）；
    // 'embedded' = 只用 Ruffle 自带字体集（无 CJK 字形，中文会消失）
    deviceFontRenderer: 'canvas',
    // Flash 的 Socket 必须经本地 TCP↔WS 桥转发；关掉等于游戏连不上服务器
    socketBridge: true,
    // 长跑纹理回收：主进程按渲染进程占用触发，页内自带冷却
    texPurge: true,
    purgeThresholdMB: 900,
    purgeGapMs: 240000,
    // 渲染分辨率预算（像素）。Ruffle 按 devicePixelRatio 生成 canvas 后备
    // 缓冲，高分屏（125%/150%/200% 缩放）上等于白烧几倍像素 —— 这是
    // 「风扇狂转 + 键盘烫 + 掉帧」的主因。预算 = 允许的后备缓冲像素上限，
    // 下限恒为 CSS 分辨率（只砍超采样，永不降采样，画面不会变虚）。
    //   2200000 接近原生 / 1200000 默认 / 800000 省电 / 0 关闭
    dprBudget: 1200000,
    // 文本度量记忆化：砍掉 Ruffle 计算字距时的 3N 次 measure_text
    textCache: true,
    // 静音 log/info/debug（warn/error 全留），减少跨 wasm 边界的字符串工作
    consoleQuiet: true
  }
};

function deepMerge(base, patch) {
  if (Array.isArray(base) || Array.isArray(patch)) return patch === undefined ? base : patch;
  if (typeof base !== 'object' || base === null) return patch === undefined ? base : patch;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof base[k] === 'object' && base[k] !== null) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

class Settings {
  constructor() {
    this.file = path.join(app.getPath('userData'), 'settings.json');
    this.data = deepMerge(DEFAULTS, {});
    this.listeners = new Set();
    this.load();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      this.data = deepMerge(DEFAULTS, JSON.parse(raw));
    } catch {
      this.data = deepMerge(DEFAULTS, {});
    }
    return this.data;
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), 'utf8');
    } catch (err) {
      console.error('[settings] save failed:', err.message);
    }
  }

  all() {
    return JSON.parse(JSON.stringify(this.data));
  }

  get(keyPath) {
    return keyPath.split('.').reduce((o, k) => (o == null ? undefined : o[k]), this.data);
  }

  patch(partial) {
    this.data = deepMerge(this.data, partial || {});
    this.save();
    this.emit();
    return this.all();
  }

  reset() {
    this.data = deepMerge(DEFAULTS, {});
    this.save();
    this.emit();
    return this.all();
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    const snapshot = this.all();
    for (const fn of this.listeners) {
      try {
        fn(snapshot);
      } catch (err) {
        console.error('[settings] listener error:', err.message);
      }
    }
  }
}

module.exports = { Settings, DEFAULT_MOLE_HOSTS, DEFAULTS };
