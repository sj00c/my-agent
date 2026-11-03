// Self-contained capture overlay page. It is loaded as a data: URL in sandboxed, frameless windows that
// cover each display, receives only the narrow `agentDeskCapture` bridge, and never touches the network.
const html = String.raw`<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
html,body{margin:0;height:100%;overflow:hidden;background:#000;user-select:none;-webkit-user-select:none;font:13px -apple-system,BlinkMacSystemFont,system-ui,sans-serif;color:#fff}
body{cursor:crosshair}
#shot{position:fixed;inset:0;width:100%;height:100%;object-fit:fill;pointer-events:none}
#dim{position:fixed;inset:0;background:rgba(0,0,0,.4);pointer-events:none}
#sel{position:fixed;display:none;border:1px solid #fff;box-shadow:0 0 0 100vmax rgba(0,0,0,.4);pointer-events:none}
#size{position:fixed;display:none;background:#111;border:1px solid #444;padding:2px 6px;border-radius:5px;font-size:11px;pointer-events:none}
#bar{position:fixed;top:28px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:4px;background:#111;border:1px solid #444;border-radius:11px;padding:4px;cursor:default;box-shadow:0 8px 30px rgba(0,0,0,.5)}
#bar button{font:inherit;color:#fff;background:transparent;border:0;border-radius:8px;padding:6px 12px;cursor:pointer}
#bar button[aria-pressed=true]{background:#fff;color:#111}
#bar button:focus-visible{outline:2px solid #fff;outline-offset:2px}
#hint{padding:0 10px;color:#bbb;font-size:12px;white-space:nowrap}
#windows{position:fixed;inset:88px 48px 48px;display:none;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px;overflow:auto;align-content:start;cursor:default}
#windows p{grid-column:1/-1;text-align:center;color:#ccc}
.win{display:flex;flex-direction:column;gap:6px;background:#111;color:#fff;border:1px solid #444;border-radius:10px;padding:8px;cursor:pointer;font:inherit;text-align:left}
.win img{width:100%;height:140px;object-fit:contain;background:#000;border-radius:6px}
.win span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.win:hover,.win:focus-visible{outline:2px solid #fff;outline-offset:1px}
body.windows #dim{background:rgba(0,0,0,.72)}
body.windows{cursor:default}
</style></head>
<body>
<img id="shot" alt="">
<div id="dim"></div><div id="sel"></div><div id="size"></div>
<div id="bar" role="toolbar"><button id="region" type="button" aria-pressed="true"></button><button id="window" type="button" aria-pressed="false"></button><span id="hint"></span><button id="cancel" type="button"></button></div>
<div id="windows" role="list"></div>
<script>
(() => {
  const api = window.agentDeskCapture;
  const $ = id => document.getElementById(id);
  let locale = 'ko';
  let mode = 'region';
  let start = null;
  let rect = null;
  let done = false;
  const t = (ko, en) => locale === 'ko' ? ko : en;
  const finish = action => { if (done) return; done = true; action().catch(() => {}); };
  const setMode = next => {
    mode = next;
    document.body.classList.toggle('windows', mode === 'window');
    $('region').setAttribute('aria-pressed', String(mode === 'region'));
    $('window').setAttribute('aria-pressed', String(mode === 'window'));
    $('windows').style.display = mode === 'window' ? 'grid' : 'none';
    $('sel').style.display = 'none'; $('size').style.display = 'none'; start = null; rect = null;
    $('hint').textContent = mode === 'region' ? t('드래그해서 영역 선택 · Esc 취소', 'Drag to select a region · Esc to cancel') : t('캡처할 창 선택 · Esc 취소', 'Choose a window · Esc to cancel');
    if (mode === 'window') $('windows').querySelector('button')?.focus();
  };
  api.init().then(init => {
    locale = init.locale;
    $('shot').src = init.screenshot;
    $('region').textContent = t('영역', 'Region');
    $('window').textContent = t('창', 'Window');
    $('cancel').textContent = t('취소', 'Cancel');
    if (!init.primary) $('window').hidden = true;
    const list = $('windows');
    if (!init.windows.length) { const empty = document.createElement('p'); empty.textContent = t('캡처할 수 있는 창이 없습니다.', 'No windows available to capture.'); list.append(empty); }
    for (const source of init.windows) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'win'; button.setAttribute('role', 'listitem');
      const image = document.createElement('img'); image.alt = ''; image.src = source.thumbnail;
      const name = document.createElement('span'); name.textContent = source.name; button.title = source.name;
      button.append(image, name);
      button.addEventListener('click', () => finish(() => api.selectWindow(source.id)));
      list.append(button);
    }
    setMode('region');
  }).catch(() => finish(() => api.cancel()));
  $('region').addEventListener('click', () => setMode('region'));
  $('window').addEventListener('click', () => setMode('window'));
  $('cancel').addEventListener('click', () => finish(() => api.cancel()));
  document.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); finish(() => api.cancel()); } });
  document.addEventListener('contextmenu', event => event.preventDefault());
  document.addEventListener('mousedown', event => {
    if (mode !== 'region' || event.button !== 0 || event.target.closest('#bar')) return;
    start = { x: event.clientX, y: event.clientY };
    rect = { x: start.x, y: start.y, width: 0, height: 0 };
  });
  document.addEventListener('mousemove', event => {
    if (!start) return;
    rect = { x: Math.min(start.x, event.clientX), y: Math.min(start.y, event.clientY), width: Math.abs(event.clientX - start.x), height: Math.abs(event.clientY - start.y) };
    const sel = $('sel'); const size = $('size');
    Object.assign(sel.style, { display: 'block', left: rect.x + 'px', top: rect.y + 'px', width: rect.width + 'px', height: rect.height + 'px' });
    $('dim').style.display = 'none';
    size.textContent = Math.round(rect.width) + ' × ' + Math.round(rect.height);
    Object.assign(size.style, { display: 'block', left: rect.x + 'px', top: Math.max(0, rect.y - 24) + 'px' });
  });
  document.addEventListener('mouseup', () => {
    if (!start) return;
    start = null;
    if (rect && rect.width >= 4 && rect.height >= 4) { const chosen = rect; finish(() => api.selectRegion(chosen)); return; }
    rect = null; $('sel').style.display = 'none'; $('size').style.display = 'none'; $('dim').style.display = 'block';
  });
})();
</script>
</body></html>`;

export const captureOverlayUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
