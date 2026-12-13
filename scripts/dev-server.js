'use strict';

/**
 * 开发辅助：本地限速文件服务，用来验证下载进度条与图标跳动。
 * 只监听 127.0.0.1，不对外。
 *
 *   node scripts/dev-server.js            # 默认 8899
 *   node scripts/dev-server.js 9000
 */

const http = require('node:http');

const port = Number(process.argv[2]) || 8899;
const SIZE = 40 * 1024 * 1024;
const CHUNK = 64 * 1024;

/** 生成一个最小合法 SWF（深蓝背景 + 一帧），用于验证 Ruffle 播放链路 */
function buildTestSwf() {
  const rect = (() => {
    const bits = [];
    const push = (v, n) => {
      for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1);
    };
    push(15, 5);
    push(0, 15);
    push(11000, 15);
    push(0, 15);
    push(8000, 15);
    while (bits.length % 8) bits.push(0);
    const bytes = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      bytes.push(b);
    }
    return Buffer.from(bytes);
  })();

  const tag = (type, body) => {
    const header = Buffer.alloc(2);
    header.writeUInt16LE((type << 6) | body.length, 0);
    return Buffer.concat([header, body]);
  };

  const body = Buffer.concat([
    rect,
    Buffer.from([0x00, 0x0c]), // 12fps
    Buffer.from([0x01, 0x00]), // 1 帧
    tag(9, Buffer.from([0x1b, 0x1b, 0x2f])), // 背景色
    tag(1, Buffer.alloc(0)), // ShowFrame
    tag(0, Buffer.alloc(0)) // End
  ]);

  const header = Buffer.alloc(8);
  header.write('FWS', 0, 'latin1');
  header.writeUInt8(6, 3);
  header.writeUInt32LE(8 + body.length, 4);
  return Buffer.concat([header, body]);
}

const SWF = buildTestSwf();

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/big')) {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': SIZE,
      'Content-Disposition': 'attachment; filename="ink-test-40mb.bin"'
    });
    const chunk = Buffer.alloc(CHUNK, 7);
    let sent = 0;
    const timer = setInterval(() => {
      if (sent >= SIZE) {
        clearInterval(timer);
        res.end();
        return;
      }
      res.write(chunk);
      sent += chunk.length;
    }, 30);
    req.on('close', () => clearInterval(timer));
    return;
  }

  if (req.url.startsWith('/test.swf')) {
    res.writeHead(200, {
      'Content-Type': 'application/x-shockwave-flash',
      'Content-Length': SWF.length,
      'Cache-Control': 'no-store'
    });
    res.end(SWF);
    return;
  }

  if (req.url.startsWith('/swfpage')) {
    // 模拟 2010 年代门户页：<object> 直接嵌 SWF，页面脚本还会做 Flash 探测
    const html = `<!doctype html><meta charset="utf-8"><title>swfpage</title>
<body style="margin:0;background:#222;color:#ddd;font:13px system-ui">
<div id="probe" style="padding:8px 12px"></div>
<div id="wrap" style="padding:12px">
  <object id="movie" type="application/x-shockwave-flash" data="/test.swf" width="550" height="400">
    <param name="movie" value="/test.swf">
    <param name="wmode" value="opaque">
    <param name="allowScriptAccess" value="always">
    需要 Flash Player
  </object>
</div>
<script>
  var el = document.getElementById('movie');
  document.getElementById('probe').textContent =
    'plugins=' + navigator.plugins.length +
    ' | flash=' + !!navigator.plugins['Shockwave Flash'] +
    ' | GetVariable=' + (typeof el.GetVariable) +
    ' | version=' + (typeof el.GetVariable === 'function' ? el.GetVariable('$version') : '-');
  setTimeout(function(){
    var n = document.querySelectorAll('ruffle-object,ruffle-embed,ruffle-player');
    document.getElementById('probe').textContent += ' | ruffle接管=' + n.length;
  }, 2500);
</script>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  if (req.url.startsWith('/flashcheck')) {
    // 在解析阶段（document.write）就做检测，验证伪装是否早于页面脚本生效
    const html = `<!doctype html><meta charset="utf-8"><title>flashcheck</title>
<body style="font:14px/1.7 system-ui;padding:24px">
<h3>document-start 阶段的 Flash 探测结果</h3>
<pre id="out">running…</pre>
<script>
(function(){
  var e = document.createElement('embed');
  var r = {
    "navigator.plugins.length": navigator.plugins.length,
    "plugins['Shockwave Flash']": !!navigator.plugins['Shockwave Flash'],
    "mimeTypes['application/x-shockwave-flash']": !!navigator.mimeTypes['application/x-shockwave-flash'],
    "mime.enabledPlugin": !!(navigator.mimeTypes['application/x-shockwave-flash'] || {}).enabledPlugin,
    "plugin.description": (navigator.plugins['Shockwave Flash'] || {}).description || null,
    "typeof ActiveXObject": typeof window.ActiveXObject,
    "typeof swfobject": typeof window.swfobject,
    "typeof embed.GetVariable": typeof e.GetVariable,
    "GetVariable('$version')": typeof e.GetVariable === 'function' ? e.GetVariable('$version') : null,
    "typeof embed.PercentLoaded": typeof e.PercentLoaded
  };
  document.write('<pre id="result">' + JSON.stringify(r, null, 2) + '</pre>');
  document.getElementById('out').textContent = JSON.stringify(r, null, 2);
})();
</script>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><meta charset="utf-8"><h1>ink dev server</h1><p><a href="/big">下载 40MB 测试文件</a></p>');
});

server.listen(port, '127.0.0.1', () => console.log(`[dev-server] http://127.0.0.1:${port}`));
