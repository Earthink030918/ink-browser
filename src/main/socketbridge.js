'use strict';

const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');

/**
 * TCP ↔ WebSocket 桥（Ruffle socketProxy 的服务端）。
 *
 * 为什么必须有这一层：
 *   Ruffle 的 web/wasm 版**不能**开原生 TCP —— 浏览器没有那个能力。它的
 *   Socket 实现只能把字节流塞进一个 WebSocket，由本地进程转发到真实服务器。
 *   配置项 `socketProxy: [{ host, port, proxyUrl }]`，内核收到
 *   `addSocketProxy(host, port, proxyUrl)` 后，SWF 里
 *   `new Socket(); connect('123.206.131.236', 1863)` 才会去连那个 ws://。
 *
 *   没有这一层，摩尔庄园的登录服（Server.xml 里的 DirSer/RegistSer/Visitor，
 *   都是 123.206.131.236:1863）根本连不上：客户端点「登录」后 socket 握手
 *   直接失败，界面表现就是「密码没错但登不进去」。安卓微端的 SocketBridge
 *   就是同一件事的 Java 实现，这里是 Node 版，协议对齐：
 *   二进制帧 = 原始 TCP 字节，close 帧 = 对端断开，ping/pong 原样应答。
 *
 * 协议细节（RFC 6455，服务端单向实现）：
 *   - 握手：Sec-WebSocket-Accept = base64(sha1(key + 258EAFA5-...))
 *   - 客户端→服务端：必定 masked，需逐帧去掩码；可能分片（continuation）
 *   - 服务端→客户端：不加掩码，长度 7 / 16 / 64 位三档
 * 安全边界：只转发白名单里的 host:port（见 ALLOWED_TARGETS）。页面拿不到
 *   通用 TCP 中继能力 —— 否则任意网页都能借本进程扫内网。
 */

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/* 来自官方 Server.xml 与平行服 ruffle-hosts.json（实测拉取，非猜测）：
   1863 是 Email / DirSer / RegistSer / Visitor 四合一登录服；
   1201 / 1865 / 1965 是平行服对局端口；3001 / 3200 是官服 GameSer。 */
const ALLOWED_TARGETS = [
  { host: '123.206.131.236', port: 1863 },
  { host: '123.206.131.236', port: 1201 },
  { host: '123.206.131.236', port: 1865 },
  { host: '123.206.131.236', port: 1965 },
  { host: '123.206.131.63', port: 3001 },
  { host: '123.206.131.63', port: 3200 },
  // 有些版本用域名连，别名一并放行（解析结果同上）
  { host: 'mole.61player.com', port: 1863 },
  { host: 'login.mole.61.com', port: 1863 },
  { host: 'mole.61.com', port: 1863 },
  { host: 'mole-mirror.kuro-smc.moe', port: 1863 }
];

const MAX_FRAME = 8 * 1024 * 1024; // 单帧上限，防畸形长度头把内存撑爆

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[1] = 127;
    header.writeUInt32BE(Math.floor(len / 4294967296), 2);
    header.writeUInt32BE(len >>> 0, 6);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

function encodeClose(code = 1000) {
  const body = Buffer.allocUnsafe(2);
  body.writeUInt16BE(code, 0);
  return encodeFrame(0x8, body);
}

class SocketBridge {
  constructor({ targets = ALLOWED_TARGETS, onLog = null } = {}) {
    this.allow = new Set(targets.map((t) => `${t.host}:${t.port}`));
    this.targets = targets;
    this.onLog = onLog;
    this.server = null;
    this.port = 0;
    this.connections = new Set();
    this.stats = { opens: 0, active: 0, bytesIn: 0, bytesOut: 0, denied: 0, errors: 0 };
  }

  log(msg) {
    if (this.onLog) {
      try {
        this.onLog(msg);
        return;
      } catch {}
    }
    console.log('[bridge]', msg);
  }

  /** 启动本地桥，返回实际监听端口（0 = 随机，避免和别的程序撞端口）。 */
  start() {
    if (this.server) return Promise.resolve(this.port);
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        res.writeHead(426, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('需要 WebSocket 升级');
      });

      server.on('upgrade', (req, socket) => this.handleUpgrade(req, socket));
      server.on('error', (err) => {
        this.stats.errors += 1;
        this.log(`监听失败: ${err.message}`);
        reject(err);
      });
      server.listen(0, '127.0.0.1', () => {
        this.server = server;
        this.port = server.address().port;
        this.log(`已监听 127.0.0.1:${this.port}（白名单 ${this.allow.size} 条）`);
        resolve(this.port);
      });
    });
  }

  /** 生成交给 Ruffle 的 socketProxy 数组。 */
  entries() {
    if (!this.port) return [];
    return this.targets.map((t) => ({
      host: t.host,
      port: t.port,
      proxyUrl: `ws://127.0.0.1:${this.port}/?host=${encodeURIComponent(t.host)}&port=${t.port}`
    }));
  }

  handleUpgrade(req, socket) {
    const deny = (code, text) => {
      this.stats.denied += 1;
      try {
        socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      } catch {}
      try {
        socket.destroy();
      } catch {}
    };

    const key = req.headers['sec-websocket-key'];
    if (!key) return deny(400, 'Bad Request');

    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      return deny(400, 'Bad Request');
    }
    const host = url.searchParams.get('host') || '';
    const port = Number(url.searchParams.get('port')) || 0;
    if (!host || !port) return deny(400, 'Bad Request');
    if (!this.allow.has(`${host}:${port}`)) {
      this.log(`拒绝 ${host}:${port}（不在白名单）`);
      return deny(403, 'Forbidden');
    }

    const accept = crypto.createHash('sha1').update(key + WS_MAGIC).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.setNoDelay(true);

    const upstream = net.connect({ host, port });
    upstream.setNoDelay(true);

    const state = {
      ws: socket,
      tcp: upstream,
      buf: Buffer.alloc(0),
      frag: [],
      closed: false
    };
    this.connections.add(state);
    this.stats.opens += 1;
    this.stats.active = this.connections.size;
    this.log(`隧道 ${host}:${port} 建立（活动 ${this.stats.active}）`);

    const shutdown = (code) => {
      if (state.closed) return;
      state.closed = true;
      this.connections.delete(state);
      this.stats.active = this.connections.size;
      try {
        if (code) socket.write(encodeClose(code));
      } catch {}
      try {
        socket.destroy();
      } catch {}
      try {
        upstream.destroy();
      } catch {}
    };
    state.shutdown = shutdown;

    /* ---- TCP → WS ---- */
    upstream.on('data', (chunk) => {
      if (state.closed) return;
      this.stats.bytesDown += chunk.length;
      try {
        socket.write(encodeFrame(0x2, chunk));
      } catch {
        shutdown(1011);
      }
    });
    upstream.on('end', () => shutdown(1000));
    upstream.on('error', (err) => {
      this.stats.errors += 1;
      this.log(`上游错误 ${host}:${port}: ${err.message}`);
      shutdown(1011);
    });
    upstream.on('close', () => shutdown(1000));

    /* ---- WS → TCP ---- */
    socket.on('data', (chunk) => this.feed(state, chunk));
    socket.on('error', () => shutdown(0));
    socket.on('close', () => shutdown(0));
  }

  /** 逐帧解析客户端数据（必定 masked）。支持分片与跨 TCP 包的半帧。 */
  feed(state, chunk) {
    state.buf = state.buf.length ? Buffer.concat([state.buf, chunk]) : chunk;

    for (;;) {
      const buf = state.buf;
      if (buf.length < 2) return;

      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const hi = buf.readUInt32BE(2);
        const lo = buf.readUInt32BE(6);
        if (hi !== 0) return this.stateFail(state, 1009, '帧过大');
        len = lo;
        offset = 10;
      }
      if (len > MAX_FRAME) return this.stateFail(state, 1009, '帧过大');

      let mask = null;
      if (masked) {
        if (buf.length < offset + 4) return;
        mask = buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buf.length < offset + len) return; // 半帧，等下一包

      let payload = buf.subarray(offset, offset + len);
      if (mask) {
        payload = Buffer.from(payload); // 不能就地改，subarray 与 buf 共享内存
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      state.buf = buf.subarray(offset + len);
      state.buf = state.buf.length ? Buffer.from(state.buf) : Buffer.alloc(0);

      this.onFrame(state, fin, opcode, payload);
      if (state.closed) return;
      if (state.buf.length < 2) return;
    }
  }

  stateFail(state, code, reason) {
    this.stats.errors += 1;
    this.log(`协议错误: ${reason}`);
    state.shutdown(code);
  }

  onFrame(state, fin, opcode, payload) {
    switch (opcode) {
      case 0x0: // continuation
        state.frag.push(payload);
        if (fin) {
          const all = Buffer.concat(state.frag);
          state.frag = [];
          if (all.length) this.toTcp(state, all);
        }
        return;
      case 0x1:
      case 0x2:
        if (!fin) {
          state.frag = [payload];
          return;
        }
        this.toTcp(state, payload);
        return;
      case 0x8:
        this.log('客户端关闭隧道');
        state.shutdown(1000);
        return;
      case 0x9: // ping
        try {
          state.ws.write(encodeFrame(0xa, payload));
        } catch {}
        return;
      case 0xa: // pong
        return;
      default:
        this.stateFail(state, 1002, `未知 opcode ${opcode}`);
    }
  }

  toTcp(state, payload) {
    if (!payload.length) return;
    this.stats.bytesIn += payload.length;
    try {
      if (state.tcp.writable) state.tcp.write(payload);
    } catch {
      state.shutdown(1011);
    }
  }

  stop() {
    for (const state of this.connections) {
      try {
        state.shutdown(1001);
      } catch {}
    }
    this.connections.clear();
    if (this.server) {
      try {
        this.server.close();
      } catch {}
      this.server = null;
      this.port = 0;
    }
  }
}

module.exports = { SocketBridge, ALLOWED_TARGETS };
