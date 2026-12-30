/* ============ region.js — dim + crosshair drag-select, done on mouse release ============ */
(function () {
  const ov = () => $('#regionOverlay');
  const cv = () => $('#regionCanvas');
  const box = () => $('#regionBox');

  let st = null, drag = null;

  function dispRect(s) {
    // fill the whole window edge-to-edge — like Windows Snipping Tool
    s = s || st;
    return { x: 0, y: 0, w: innerWidth, h: innerHeight, sx: innerWidth / s.srcW, sy: innerHeight / s.cropH };
  }

  // screen captures can carry extra garbage rows at the bottom (DPI-scale bug)
  // that render as a duplicated taskbar — measure the real screen portion
  function realCropH(s) {
    const exp = Math.round(s.srcW * (screen.height / screen.width));
    return Math.min(s.srcH, exp);
  }

  function drawSource(x, s, d) {
    try { x.drawImage(s.source, 0, 0, s.srcW, s.cropH, d.x, d.y, d.w, d.h); } catch (e) {}
  }

  function drawLoop() {
    if (!st || !st.live) return;
    const c = cv(), x = c.getContext('2d');
    if (c.width !== innerWidth || c.height !== innerHeight) { c.width = innerWidth; c.height = innerHeight; }
    const d = dispRect();
    x.clearRect(0, 0, c.width, c.height);
    drawSource(x, st, d);
    x.fillStyle = 'rgba(0,0,0,.35)'; // dim the desktop view
    x.fillRect(0, 0, c.width, c.height);
    // keep the source bright but dimmed area readable — draw again lightly dimmed
    x.globalAlpha = .55; drawSource(x, st, d);
    x.globalAlpha = 1;
    requestAnimationFrame(drawLoop);
  }

  function showBox() {
    const r = st.rect, b = box();
    if (!r || Math.abs(r.w) < 4 || Math.abs(r.h) < 4) { b.classList.add('hidden'); return; }
    const rr = { x: Math.min(r.x, r.x + r.w), y: Math.min(r.y, r.y + r.h), w: Math.abs(r.w), h: Math.abs(r.h) };
    b.classList.remove('hidden');
    b.style.left = rr.x + 'px'; b.style.top = rr.y + 'px';
    b.style.width = rr.w + 'px'; b.style.height = rr.h + 'px';
    const d = dispRect();
    $('#regionSize').textContent = Math.round(rr.w / d.sx) + ' × ' + Math.round(rr.h / d.sy);
  }

  function toSource(s, r) {
    const d = dispRect(s);
    const rr = { x: Math.min(r.x, r.x + r.w), y: Math.min(r.y, r.y + r.h), w: Math.abs(r.w), h: Math.abs(r.h) };
    return {
      x: Math.max(0, Math.round(rr.x / d.sx)),
      y: Math.max(0, Math.round(rr.y / d.sy)),
      w: Math.min(s.srcW, Math.round(rr.w / d.sx)),
      h: Math.min(s.cropH, Math.round(rr.h / d.sy))
    };
  }

  function finish(ok) {
    const s = st; st = null;
    ov().classList.add('hidden');
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    document.removeEventListener('keydown', onKey, true);
    if (!s) return;
    if (ok && s.rect && Math.abs(s.rect.w) > 6 && Math.abs(s.rect.h) > 6) s.onDone && s.onDone(toSource(s, s.rect));
    else s.onCancel && s.onCancel();
  }
  function onKey(e) { if (e.key === 'Escape') { finish(false); e.stopPropagation(); e.preventDefault(); } }

  function onDown(e) {
    if (!st) return;
    if (e.target === cv() || e.target === ov()) {
      st.rect = { x: e.clientX, y: e.clientY, w: 0, h: 0 };
      drag = { mode: 'new', sx: e.clientX, sy: e.clientY };
      showBox();
      e.preventDefault();
      return;
    }
    const t = e.target;
    if (t.classList.contains('rh')) {
      drag = { mode: t.classList[1], sx: e.clientX, sy: e.clientY, orig: { ...st.rect } };
      e.preventDefault();
    } else if (t === box()) {
      drag = { mode: 'move', sx: e.clientX, sy: e.clientY, orig: { ...st.rect } };
      e.preventDefault();
    }
  }
  function onMove(e) {
    if (!drag || !st) return;
    const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy, r = st.rect;
    if (drag.mode === 'new') { r.w = dx; r.h = dy; }
    else if (drag.mode === 'move') { r.x = drag.orig.x + dx; r.y = drag.orig.y + dy; }
    else {
      const o = drag.orig, m = drag.mode;
      let { x, y, w, h } = o;
      if (m.includes('e')) w = o.w + dx;
      if (m.includes('s')) h = o.h + dy;
      if (m.includes('w')) { x = o.x + dx; w = o.w - dx; }
      if (m.includes('n')) { y = o.y + dy; h = o.h - dy; }
      r.x = x; r.y = y; r.w = w; r.h = h;
    }
    showBox();
  }
  function onUp() {
    if (!st) return;
    const wasNew = drag && drag.mode === 'new';
    drag = null;
    // spec: releasing the mouse after selecting the area proceeds immediately
    if (wasNew && st.rect && Math.abs(st.rect.w) > 6 && Math.abs(st.rect.h) > 6) finish(true);
  }

  window.Region = {
    /* opts: {source(canvas|video), srcW, srcH, onDone(srcRect), onCancel, onChange} */
    select(opts) {
      if (st) finish(false);
      st = Object.assign({ rect: null, live: !!opts.source && opts.source.tagName === 'VIDEO' }, opts);
      st.cropH = realCropH(st);
      const c = cv();
      c.width = innerWidth; c.height = innerHeight;
      ov().classList.remove('hidden');
      $('#regionHint').textContent = opts.hint || '＋ Drag to select an area · ESC to cancel';
      if (st.source && !st.live) {
        const x = c.getContext('2d'), d = dispRect();
        drawSource(x, st, d);
        x.fillStyle = 'rgba(0,0,0,.35)'; x.fillRect(0, 0, c.width, c.height);
        x.globalAlpha = .55; drawSource(x, st, d); x.globalAlpha = 1;
      } else if (st.live) drawLoop();
      if (window.electronReady) window.electronReady(); // window was hidden to avoid the black flash — show it now, already painted
      ov().onmousedown = onDown;
      ov().oncontextmenu = e => { e.preventDefault(); finish(false); }; // right-click = cancel
      $('#regionCancel').onclick = () => finish(false);
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      document.addEventListener('keydown', onKey, true);
    },
    active: () => !!st,
    currentSrc() { return st && st.rect ? toSource(st, st.rect) : null; }
  };
  // live adjust callback
  setInterval(() => { if (st && st.live && st.onChange && st.rect && Math.abs(st.rect.w) > 6) st.onChange(toSource(st, st.rect)); }, 120);
})();
