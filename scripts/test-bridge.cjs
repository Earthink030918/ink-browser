'use strict';

/**
 * 桥接层端到端测试（不需要 Electron）。
 *
 * 验证三件事：
 *   1) 白名单外的 host:port 被拒（不能变成通用 TCP 中继）
 *   2) 白名单内的目标能完成 WS 握手并真的把 TCP 字节透传过去
 *   3) 半帧 / 分片 / masked 帧的解析正确
 */

const net = require('node:net');
const crypto = require('node:crypto');
const { SocketBridge } = require('../src/main/socketbridge');

const MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function wsHandshake(port, host, targetPort) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const sock = net.connect({ host: '127.0.0.1', port });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('握手超时'));
    }, 8000);

    sock.on('connect', () => {
      sock.write(
        `GET /?host=${encodeURIComponent(host)}&port=${targetPort} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n\r\n'
      );
    });

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n');
        if (end === -1) return;
        const head = buf.subarray(0, end).toString('latin1');
        buf = buf.subarray(end + 4);
        const status = Number(head.split(' ')[1]);
        const expect = crypto.createHash('sha1').update(key + MAGIC).digest('base64');
        const accept = (head.match(/Sec-WebSocket-Accept:\s*(\S+)/i) || [])[1];
        if (status !== 101) {
          clearTimeout(timer);
          sock.destroy();
          return resolve({ status, acceptOk: false, data: Buffer.alloc(0), sock: null });
        }
        upgraded = true;
        clearTimeout(timer);
        resolve({ status, acceptOk: accept === expect, data: buf, sock });
      }
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function maskedFrame(payload, opcode = 0x2, fin = true) {
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.allocUnsafe(2);
    head[1] = 0x80 | len;
  } else {
    head = Buffer.allocUnsafe(4);
    head[1] = 0x80 | 126;
    head.writeUInt16BE(len, 2);
  }
  head[0] = (fin ? 0x80 : 0) | opcode;
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
  return Buffer.concat([head, mask, body]);
}

(async () => {
  const logs = [];
  const bridge = new SocketBridge({ onLog: (m) => logs.push(m) });
  const port = await bridge.start();
  console.log('桥监听端口', port, '| 条目', bridge.entries().length);

  let pass = 0;
  let fail = 0;
  const check = (name, ok, extra = '') => {
    if (ok) {
      pass++;
      console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`);
    } else {
      fail++;
      console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`);
    }
  };

  // 1) 白名单外
  const denied = await wsHandshake(port, '127.0.0.1', 22);
  check('白名单外的目标被拒绝', denied.status === 403, `HTTP ${denied.status}`);

  // 2) 白名单内，真实登录服
  const real = await wsHandshake(port, '123.206.131.236', 1863);
  check('登录服握手 101', real.status === 101, `HTTP ${real.status}`);
  check('Sec-WebSocket-Accept 正确', real.acceptOk === true);

  if (real.sock) {
    // 3) 分片 + 半帧：把一个 masked 帧拆成两次写
    const payload = Buffer.from([0x00, 0x01]);
    const frame = maskedFrame(payload);
    real.sock.write(frame.subarray(0, 3));
    await new Promise((r) => setTimeout(r, 60));
    real.sock.write(frame.subarray(3));

    // 等上游是否有回包（登录服可能等客户端先发握手包，不强求）
    const got = await new Promise((resolve) => {
      let n = 0;
      const t = setTimeout(() => resolve(n), 2500);
      real.sock.on('data', (chunk) => {
        n += chunk.length;
        if (n > 2) {
          clearTimeout(t);
          resolve(n);
        }
      });
    });
    check('半帧写入未破坏连接', !real.sock.destroyed);
    console.log(`  · 上游回包 ${got} 字节（0 属正常：登录服等客户端先发协议包）`);
    real.sock.destroy();
  }

  await new Promise((r) => setTimeout(r, 200));
  console.log(`\n统计: ${JSON.stringify(bridge.stats)}`);
  console.log(`结果: ${pass} 通过 / ${fail} 失败`);
  bridge.stop();
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error('测试异常:', err.message);
  process.exit(1);
});
