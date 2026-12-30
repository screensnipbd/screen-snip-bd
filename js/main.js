/* ============ main.js — launcher widget + hotkeys ============ */

/* Electron bridge — no-ops in a plain browser tab.
 * Two windows: 'widget' (tiny launcher) and 'overlay' (fullscreen transparent
 * surface where snip/record actually run). EM.send relays a command to the
 * overlay window; EM.mode('widget') hides the overlay again. */
window.EM = {
  on: !!window.electronMode,
  overlay: location.search.includes('mode=overlay'),
  send(cmd) { if (window.electronSend) window.electronSend(cmd); },
  mode(m) {
    if (!window.electronMode) return Promise.resolve();
    window.electronMode(m);
    return new Promise(r => setTimeout(r, 250));
  },
  /* pass(true) = clicks go through the transparent overlay to the desktop */
  pass(on) { if (window.electronPass) window.electronPass(on); },
  /* during recording the widget window hosts the controls (it is excluded
   * from screen capture, so the UI never lands in the video) */
  recUI(on) { if (window.electronRecUI) electronRecUI(on); },
  recStatus(s) { if (window.electronRecStatus) electronRecStatus(s); },
  onRecAct(fn) { if (window.electronOnRecAct) electronOnRecAct(fn); },
  onRecStatus(fn) { if (window.electronOnRecStatus) electronOnRecStatus(fn); }
};

document.addEventListener('DOMContentLoaded', () => {
  if (EM.on) document.documentElement.classList.add('electron');
  if (EM.overlay) document.documentElement.classList.add('overlay-mode');
  if ('serviceWorker' in navigator && location.protocol !== 'file:')
    navigator.serviceWorker.register('sw.js').catch(() => {});

  if (EM.overlay) {
    // this hidden fullscreen window runs the actual snip/record flows
    if (window.electronOnCmd) window.electronOnCmd(c => {
      if (c === 'snip') Snip.go();
      else if (c === 'rec') Rec.go();
      else if (c === 'stop') Rec.stop();
      else if (c === 'pause') Rec.pause();
    });
    return; // no launcher here
  }

  // Install button — stream the setup with a live % on the button itself,
  // then save it; falls back to a plain download if streaming fails
  const dl = $('#dlWin');
  if (dl) dl.addEventListener('click', async e => {
    e.preventDefault();
    if (dl.dataset.busy) return;
    dl.dataset.busy = '1';
    const sub = $('#dlWinSub'), lbl = $('#dlWinLbl');
    try {
      const res = await fetch('https://github.com/screensnipbd/screen-snip-bd/releases/latest/download/ScreenSnipBD-Setup.exe');
      if (!res.ok || !res.body) throw 0;
      const total = +res.headers.get('content-length') || 0;
      const rd = res.body.getReader(), chunks = [];
      let got = 0;
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        chunks.push(value); got += value.length;
        if (lbl) lbl.textContent = total ? 'Downloading… ' + Math.floor(got / total * 100) + '%'
                                       : 'Downloading… ' + (got / 1048576).toFixed(0) + ' MB';
      }
      const url = URL.createObjectURL(new Blob(chunks, { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url; a.download = 'ScreenSnipBD-Setup.exe'; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      if (lbl) lbl.textContent = '✔ Downloaded';
      if (sub) sub.textContent = 'Open ScreenSnipBD-Setup.exe — it installs by itself';
    } catch (_) {
      location.href = 'https://github.com/screensnipbd/screen-snip-bd/releases/latest/download/ScreenSnipBD-Setup.exe';
      delete dl.dataset.busy;
    }
  });

  // widget window: mirror the recorder state into the control strip
  EM.onRecStatus(s => {
    if (s.toast) toast(s.toast);          // overlay toasts land here during recording
    if (s.on === undefined) return;
    document.body.classList.toggle('rec-ui', s.on);
    if (!s.on) {
      $('#recBar').classList.add('hidden'); $('#recBarMini').classList.add('hidden');
      $('#drawTools').classList.add('hidden');
      return;
    }
    if ($('#recBarMini').classList.contains('hidden')) $('#recBar').classList.remove('hidden');
    $('#rbTime').textContent = s.t;
    $('#rbMiniTime').textContent = s.t;
    $('#rbPause').textContent = s.paused ? '▶' : '⏸';
    $('#rbMic').classList.toggle('off', !s.mic);
    $('#rbSys').classList.toggle('off', !s.sys);
    $('#rbCam').classList.toggle('off', !s.cam);
    $('#rbDraw').classList.toggle('on', !!s.drawOn);
    $('#drawTools').classList.toggle('hidden', !s.drawOn);
    if (s.tool) $$('#drawTools [data-dt]').forEach(x => x.classList.toggle('on', x.dataset.dt === s.tool));
  });

  // drag the floating widget anywhere on the desktop
  const wEl = $('#widget');
  if (EM.on && wEl) {
    wEl.style.cursor = 'move';
    wEl.addEventListener('mousedown', e => {
      if (e.target.closest('button')) return;
      const mv = ev => window.electronMoveBy && electronMoveBy(ev.movementX, ev.movementY);
      const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
      window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
    });
  }

  $('#wSnip').onclick = () => EM.on ? EM.send('snip') : Snip.go();
  $('#wRec').onclick = () => EM.on ? EM.send('rec') : Rec.go();

  // minimize → taskbar in desktop app; tiny bubble in the browser version
  $('#wMin').onclick = () => {
    if (window.electronMin) { window.electronMin(); return; }
    $('#widget').classList.add('hidden'); $('#widgetMini').classList.remove('hidden');
  };
  $('#widgetMini').onclick = () => { $('#widgetMini').classList.add('hidden'); $('#widget').classList.remove('hidden'); };

  // close the widget (installed app window can really close)
  $('#wClose').onclick = () => {
    if (Rec.state() !== 'idle') return toast('Recording in progress — stop it first', 'err');
    window.close();
    // if the browser refuses (opened by user), collapse to bubble
    setTimeout(() => { $('#widget').classList.add('hidden'); $('#widgetMini').classList.remove('hidden'); }, 150);
  };

  // hotkeys — PrintScreen = snip, Ctrl+Shift+V = record, Ctrl+Shift+X = stop
  document.addEventListener('keyup', e => {
    if (e.code === 'PrintScreen') (EM.on ? EM.send('snip') : Snip.go());
  });
  document.addEventListener('keydown', e => {
    if (Region.active() || e.target.isContentEditable || e.target.matches('input,textarea,select')) return;
    const go = f => EM.on ? EM.send(f) : ({ snip: Snip.go, rec: Rec.go, stop: Rec.stop, pause: Rec.pause })[f]();
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyV') { e.preventDefault(); go('rec'); }
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyX') { e.preventDefault(); go('stop'); }
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyP') { e.preventDefault(); go('pause'); }
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyS') { e.preventDefault(); go('snip'); }
  });
});
