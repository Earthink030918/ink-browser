'use strict';

/**
 * 开发辅助：生成一个最小合法 SWF（纯色背景 + 一帧），用来验证 Ruffle 播放链路。
 * 不依赖任何 Flash 工具链。
 *
 *   node scripts/make-test-swf.js .tmp-downloads/test.swf
 */

const fs = require('node:fs');
const path = require('node:path');

const out = process.argv[2] || path.join('.tmp-downloads', 'test.swf');

function rectBits(xmin, xmax, ymin, ymax) {
  const nbits = 15;
  const bits = [];
  const push = (value, count) => {
    for (let i = count - 1; i >= 0; i--) bits.push((value >> i) & 1);
  };
  push(nbits, 5);
  push(xmin, nbits);
  push(xmax, nbits);
  push(ymin, nbits);
  push(ymax, nbits);
  while (bits.length % 8) bits.push(0);

  const bytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    bytes.push(b);
  }
  return Buffer.from(bytes);
}

function tag(type, body) {
  const len = body.length;
  const header = Buffer.alloc(len < 0x3f ? 2 : 6);
  if (len < 0x3f) {
    header.writeUInt16LE((type << 6) | len, 0);
  } else {
    header.writeUInt16LE((type << 6) | 0x3f, 0);
    header.writeUInt32LE(len, 2);
  }
  return Buffer.concat([header, body]);
}

// 背景色 #1B1B2F
const setBackground = tag(9, Buffer.from([0x1b, 0x1b, 0x2f]));
const showFrame = tag(1, Buffer.alloc(0));
const end = tag(0, Buffer.alloc(0));

const rect = rectBits(0, 11000, 0, 8000);
const frameRate = Buffer.from([0x00, 0x0c]); // 12 fps (8.8 fixed)
const frameCount = Buffer.from([0x01, 0x00]);

const body = Buffer.concat([rect, frameRate, frameCount, setBackground, showFrame, end]);
const header = Buffer.alloc(8);
header.write('FWS', 0, 'latin1');
header.writeUInt8(6, 3);
header.writeUInt32LE(8 + body.length, 4);

fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
fs.writeFileSync(out, Buffer.concat([header, body]));
console.log(`[swf] ${out} (${8 + body.length} bytes)`);
