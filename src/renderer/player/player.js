'use strict';

const params = new URLSearchParams(location.search);
const file = params.get('file') || '';
const name = params.get('name') || file.split(/[\\/]/).pop() || 'Flash 影片';

const stage = document.getElementById('stage');
const boot = document.getElementById('boot');
document.getElementById('name').textContent = name;

function fail(msg) {
  boot.className = 'boot err';
  boot.textContent = msg;
}

(async function start() {
  if (!file) return fail('没有指定要播放的 SWF 文件。\n从菜单「文件 → 打开本地 SWF」重新选择。');

  try {
    window.RufflePlayer = window.RufflePlayer || {};
    window.RufflePlayer.config = Object.assign(
      {
        publicPath: 'ink://player/vendor/ruffle/',
        autoplay: 'on',
        unmuteOverlay: 'hidden',
        splashScreen: false,
        letterbox: 'on',
        scale: 'showAll',
        quality: 'high',
        favorFlash: true,
        wmode: 'opaque',
        allowScriptAccess: true,
        allowNetworking: 'all',
        openUrlMode: 'allow',
        upgradeToHttps: false,
        warnOnUnsupportedContent: false,
        contextMenu: 'on',
        logLevel: 'error',
        // 本地 SWF 一般自带帧率，这里不强行覆盖
        frameRate: Number(params.get('fps')) || null
      },
      window.RufflePlayer.config || {}
    );

    if (!window.RufflePlayer.newest) {
      return fail('Ruffle 引擎没有加载成功。\n请确认 src/renderer/vendor/ruffle/ 目录存在（执行 npm install 会自动复制）。');
    }

    const player = window.RufflePlayer.newest().createPlayer();
    player.style.width = '100%';
    player.style.height = '100%';
    player.style.display = 'block';
    boot.remove();
    stage.appendChild(player);

    player.load({ url: 'ink://player/swf?path=' + encodeURIComponent(file) });
  } catch (err) {
    fail('播放失败：' + err.message);
  }
})();
