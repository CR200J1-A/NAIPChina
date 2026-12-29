/**
 * Reusable floating Fenix A320 MCDU & Live Position bridge panel.
 * Works on enroute.html, index.html, and planner.html when served via local server.mjs.
 */
(function initFenixBridge() {
  if (window.__ndpFenixBridgeInitialized) return;
  window.__ndpFenixBridgeInitialized = true;

  const isLocal = location.hostname === '127.0.0.1' || location.hostname === 'localhost' || /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[0-1])\./.test(location.hostname);

  const style = document.createElement('style');
  style.textContent = `
    #ndpFenixFab {
      position: fixed; right: 16px; bottom: 18px; z-index: 2600;
      display: inline-flex; align-items: center; gap: 7px;
      padding: 8px 13px; border-radius: 999px;
      border: 1px solid #334155; background: rgba(15,23,42,0.92);
      color: #e2e8f0; font-size: 12px; font-weight: 700;
      cursor: pointer; box-shadow: 0 8px 24px rgba(0,0,0,0.45);
      backdrop-filter: blur(8px); transition: all 0.15s;
      font-family: "Microsoft YaHei", system-ui, sans-serif;
    }
    #ndpFenixFab:hover { border-color: #38bdf8; color: #fff; transform: translateY(-1px); }
    #ndpFenixDot {
      width: 8px; height: 8px; border-radius: 50%; background: #64748b;
      box-shadow: 0 0 0 2px rgba(100,116,139,0.25);
    }
    #ndpFenixDot.online { background: #10b981; box-shadow: 0 0 8px rgba(16,185,129,0.8); }
    #ndpFenixPanel {
      position: fixed; right: 16px; bottom: 60px; z-index: 2650;
      width: 390px; max-width: calc(100vw - 24px);
      background: rgba(15,23,42,0.96); color: #e2e8f0;
      border: 1px solid #334155; border-radius: 12px;
      box-shadow: 0 18px 42px rgba(0,0,0,0.55);
      backdrop-filter: blur(12px); overflow: hidden;
      font-family: "Microsoft YaHei", system-ui, sans-serif;
    }
    #ndpFenixPanel.hidden { display: none; }
    .ndp-fx-hdr {
      display: flex; align-items: center; justify-content: space-between;
      padding: 9px 12px; border-bottom: 1px solid #1e293b; background: #0f172a;
      font-size: 12.5px; font-weight: 700;
    }
    .ndp-fx-tabs { display: flex; gap: 4px; padding: 6px 10px; background: #0b1120; border-bottom: 1px solid #1e293b; }
    .ndp-fx-tab {
      flex: 1; padding: 5px 8px; border-radius: 6px; border: 1px solid #1e293b;
      background: transparent; color: #94a3b8; font-size: 11.5px; font-weight: 700; cursor: pointer;
    }
    .ndp-fx-tab.active { background: #0284c7; color: #fff; border-color: #38bdf8; }
    .ndp-fx-body { padding: 10px; }
    .ndp-fx-body.hidden { display: none; }
    .ndp-fx-btn {
      padding: 6px 10px; border-radius: 6px; border: 1px solid #334155;
      background: #1e293b; color: #e2e8f0; font-size: 11.5px; font-weight: 600; cursor: pointer;
    }
    .ndp-fx-btn:hover { border-color: #38bdf8; color: #fff; }
    .ndp-fx-btn.primary { background: #0284c7; border-color: #38bdf8; color: #fff; }
    .ndp-fx-mcdu-wrap {
      width: 100%; height: 470px; border: 1px solid #334155; border-radius: 8px;
      overflow: hidden; background: #000; margin-top: 8px; position: relative;
    }
    .ndp-fx-mcdu-wrap iframe { width: 100%; height: 100%; border: 0; background: #000; }
    .ndp-fx-status {
      font-size: 11px; color: #94a3b8; line-height: 1.5;
      background: #0b1120; border: 1px solid #1e293b; border-radius: 7px; padding: 8px;
    }
    .ndp-fx-code {
      display: block; margin-top: 6px; padding: 6px 8px; border-radius: 5px;
      background: #020617; color: #7dd3fc; font-family: ui-monospace, monospace; font-size: 10.5px;
      overflow-x: auto; white-space: pre;
    }
  `;
  document.head.appendChild(style);

  const fab = document.createElement('button');
  fab.id = 'ndpFenixFab';
  fab.type = 'button';
  fab.innerHTML = `<span id="ndpFenixDot"></span><span>Fenix / 实时飞机</span>`;
  document.body.appendChild(fab);

  const panel = document.createElement('div');
  panel.id = 'ndpFenixPanel';
  panel.className = 'hidden';
  panel.innerHTML = `
    <div class="ndp-fx-hdr">
      <span>🛩 Fenix A320 联动面板</span>
      <button type="button" class="ndp-fx-btn" id="ndpFxClose" style="padding:2px 8px;">×</button>
    </div>
    <div class="ndp-fx-tabs">
      <button type="button" class="ndp-fx-tab active" data-tab="pos">实时飞机位置</button>
      <button type="button" class="ndp-fx-tab" data-tab="mcdu">MCDU 交互</button>
    </div>
    <div class="ndp-fx-body" id="ndpFxTabPos">
      <div class="ndp-fx-status" id="ndpFxStateText">正在检测本地 Fenix A320 桥接服务...</div>
      <div style="display:flex;gap:6px;margin-top:8px;">
        <button type="button" class="ndp-fx-btn primary" id="ndpFxTrackNow" style="flex:1;">📍 在当前地图实时追踪飞机</button>
        <button type="button" class="ndp-fx-btn" id="ndpFxOpenTracker">更多源</button>
      </div>
      <div class="ndp-fx-status" style="margin-top:8px;">
        <div><b>支持全国航路图 / 终端区图 / 规划页同步显示</b></div>
        <div style="margin-top:4px;">外部 SimConnect 推送接口（每秒 POST 即可驱动飞机图标与轨迹记录）：</div>
        <code class="ndp-fx-code">POST ${location.origin}/api/fenix/position
{"lat":28.97,"lon":118.90,"alt_ft":12000,"gs_kt":320,"hdg_deg":355,"flight":"CCA1234"}</code>
      </div>
    </div>
    <div class="ndp-fx-body hidden" id="ndpFxTabMcdu">
      <div style="display:flex;gap:6px;align-items:center;">
        <button type="button" class="ndp-fx-btn primary" id="ndpFxReloadMcdu">🔄 加载/刷新 MCDU</button>
        <a class="ndp-fx-btn" href="http://localhost:8083/#/mcdu?cdu=1&fullscreen=false" target="_blank" rel="noopener" style="text-decoration:none;">↗ 独立窗口</a>
        <a class="ndp-fx-btn" href="http://localhost:8083/#/efb" target="_blank" rel="noopener" style="text-decoration:none;">EFB</a>
      </div>
      <div class="ndp-fx-mcdu-wrap" id="ndpFxMcduWrap">
        <div style="color:#94a3b8;font-size:12px;padding:18px;text-align:center;">
          点击上方「加载/刷新 MCDU」连接 Fenix Web MCDU。<br/><br/>
          需先启动 MSFS2024 + Fenix A320（监听 localhost:8083）。
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(panel);

  const dot = fab.querySelector('#ndpFenixDot');
  const stateText = panel.querySelector('#ndpFxStateText');
  const mcduWrap = panel.querySelector('#ndpFxMcduWrap');
  const tabs = panel.querySelectorAll('.ndp-fx-tab');
  const tabPos = panel.querySelector('#ndpFxTabPos');
  const tabMcdu = panel.querySelector('#ndpFxTabMcdu');

  fab.addEventListener('click', () => {
    panel.classList.toggle('hidden');
    if (!panel.classList.contains('hidden')) refreshStatus();
  });
  panel.querySelector('#ndpFxClose').addEventListener('click', () => panel.classList.add('hidden'));

  tabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      tabs.forEach((b) => b.classList.toggle('active', b === btn));
      tabPos.classList.toggle('hidden', btn.dataset.tab !== 'pos');
      tabMcdu.classList.toggle('hidden', btn.dataset.tab !== 'mcdu');
    });
  });

  panel.querySelector('#ndpFxTrackNow').addEventListener('click', () => {
    if (window.__ndpLiveTracker?.startFenixFeed) {
      window.__ndpLiveTracker.startFenixFeed();
      stateText.innerHTML = '✅ 已开启实时追踪（轮询 <code>./api/fenix/position</code>，1 秒刷新）。';
    } else {
      stateText.innerHTML = '⚠️ 当前页面未初始化轨迹追踪器。';
    }
  });

  panel.querySelector('#ndpFxOpenTracker').addEventListener('click', () => {
    panel.classList.add('hidden');
    window.__ndpLiveTracker?.openPanel?.();
  });

  panel.querySelector('#ndpFxReloadMcdu').addEventListener('click', () => {
    if (!isLocal) {
      mcduWrap.innerHTML = `<div style="color:#fda4af;font-size:12px;padding:18px;text-align:center;">当前是公网 HTTPS 页面，浏览器禁止直接访问本机 localhost:8083。<br/>请使用桌面快捷方式「NAIPChina 航图站」启动本地服务。</div>`;
      return;
    }
    mcduWrap.innerHTML = `<iframe src="./api/fenix/proxy/#/mcdu?cdu=1&fullscreen=false" title="Fenix MCDU"></iframe>`;
  });

  async function refreshStatus() {
    if (!isLocal) {
      dot.classList.remove('online');
      stateText.innerHTML = '当前在公网 HTTPS 页面打开。如需联动本机 Fenix MCDU 与 MSFS 实时位置，请双击桌面快捷方式 <b>「NAIPChina 航图站」</b>。';
      return;
    }
    try {
      const resp = await fetch('./api/fenix/status', { cache: 'no-store' });
      const data = await resp.json();
      const online = Boolean(data.fenixOnline || data.hasLivePosition);
      dot.classList.toggle('online', online);
      const parts = [
        `Fenix 网关 (8083)：<b style="color:${data.fenixOnline ? '#10b981' : '#94a3b8'}">${data.fenixOnline ? '在线' : '未启动'}</b>`,
        `实时坐标流：<b style="color:${data.hasLivePosition ? '#10b981' : '#94a3b8'}">${data.hasLivePosition ? '接收中' : '等待数据'}</b>`,
      ];
      stateText.innerHTML = parts.join('<br/>');
    } catch {
      dot.classList.remove('online');
      stateText.innerHTML = '⚠️ 本地桥接接口不可用，请确认 <code>server.mjs</code> 已启动。';
    }
  }

  refreshStatus();
  setInterval(refreshStatus, 5000);
})();
