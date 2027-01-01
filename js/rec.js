/* ============ rec.js — screen video recorder ============ */
(function () {
  const R = {
    stream: null, video: null, micSt: null, camSt: null, camV: null,
    canvas: null, ctx: null, rec: null, chunks: [], crop: null,
    actx: null, dest: null, micGain: null, sysGain: null,
    shapes: [], redoSt: [], clicks: [], raf: 0, t0: 0, accT: 0, pauseT: 0, state: 'idle'
  };
  let drawTool = 'pen', drawing = null, drawOn = false, dtFill = false, selShape = null, selDrag = null;
  let busy = false;

  /* ---------- entry: pick area then start ---------- */
  async function go() {
    if (busy || R.state !== 'idle') return;
    busy = true;
    try {
      $('#regionOverlay').classList.add('hidden');
      $('#regionBox').classList.add('hidden');
      let stream;
      try { stream = await getScreen(true); }
      catch (e) { if (e.name !== 'NotAllowedError') toast(e.message, 'err'); busy = false; EM.mode('widget'); return; }
      try {
        R.stream = stream;
        R.video = await streamToVideo(stream);
        // frozen frame for selection — live feed would mirror our own overlay window
        const frame = await grabFrame(R.video);
        await EM.mode('overlay'); // fullscreen transparent window in desktop mode
        Region.select({
          source: frame, srcW: frame.width, srcH: frame.height,
          hint: '🎥 Drag the area to RECORD · release to continue · ESC cancel',
          onCancel() { busy = false; cleanup(); },
          onDone(r) { busy = false; R.crop = r; askOptions(); }
        });
      } catch (e) { busy = false; cleanup(); toast(e.message, 'err'); }
    } catch (e) { busy = false; throw e; }
  }

  /* ---------- quick options before start ---------- */
  function askOptions() {
    modal('Recording options', `
      <label><input type="checkbox" id="roSys" checked> System original sound</label>
      <label><input type="checkbox" id="roMic"> My voice (microphone)</label>
      <label><input type="checkbox" id="roCam"> My face (webcam)</label>
      <label>Countdown <select id="roCd"><option value="0">None</option><option value="3" selected>3s</option><option value="5">5s</option></select></label>`,
      [['Cancel', a => { a.close(); cleanup(); }],
       ['⏺ Start', async a => {
        a.close();
        await start({
          sys: a.el.querySelector('#roSys').checked,
          mic: a.el.querySelector('#roMic').checked,
          cam: a.el.querySelector('#roCam').checked,
          cd: +a.el.querySelector('#roCd').value
        });
      }, 'primary']]);
  }

  async function start(o) {
    try {
      if (o.mic) {
        try {
          R.micSt = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        } catch (e) { toast('Mic unavailable: ' + e.message, 'err'); }
      }
      if (o.cam) await enableCam();

      // audio graph
      const AC = window.AudioContext || window.webkitAudioContext;
      R.actx = new AC(); R.dest = R.actx.createMediaStreamDestination();
      const sysT = R.stream.getAudioTracks()[0];
      if (sysT && o.sys) {
        R.sysGain = R.actx.createGain();
        R.actx.createMediaStreamSource(new MediaStream([sysT])).connect(R.sysGain).connect(R.dest);
      }
      if (R.micSt) {
        R.micGain = R.actx.createGain();
        R.actx.createMediaStreamSource(R.micSt).connect(R.micGain).connect(R.dest);
      }

      // composite canvas
      const W = R.crop.w & ~1, H = R.crop.h & ~1;
      R.canvas = document.createElement('canvas');
      R.canvas.width = W; R.canvas.height = H;
      R.ctx = R.canvas.getContext('2d');

      await countdown(o.cd);
      R.state = 'recording'; R.t0 = performance.now(); R.accT = 0;

      const out = R.canvas.captureStream(30);
      const at = R.dest.stream.getAudioTracks()[0];
      if (at) out.addTrack(at);
      const mime = pickMime();
      R.chunks = [];
      R.rec = new MediaRecorder(out, { mimeType: mime, videoBitsPerSecond: 8e6 });
      R.rec.ondataavailable = e => e.data.size && R.chunks.push(e.data);
      R.rec.onstop = finalize;
      R.rec.start(1000);
      R.stream.getVideoTracks()[0].onended = () => { if (R.state !== 'idle') stop(); };

      draw();
      showBar(true);          // in Electron the widget window becomes the control strip
      const dl0 = $('#drawLayer');
      dl0.classList.remove('hidden');
      dl0.style.pointerEvents = 'none';
      showBoundary();
      // Windows hit-tests transparent windows per pixel: empty pixels pass
      // clicks to the desktop, painted pixels (marks/boundary/pip) take them.
      // Keep the window interactive for the whole session — no toggling.
      EM.pass(false);
      toast('Recording — draw tool lets you mark on screen', 'ok');
    } catch (e) { cleanup(); toast('Record failed: ' + e.message, 'err'); }
  }

  function pickMime() {
    for (const m of ['video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'])
      if (MediaRecorder.isTypeSupported(m)) return m;
    return '';
  }

  /* ---------- webcam pip ---------- */
  async function enableCam() {
    try {
      if (!R.camSt) R.camSt = await navigator.mediaDevices.getUserMedia({ video: { width: 1280 } });
      const pip = $('#camPip');
      pip.classList.remove('hidden');
      R.camV = $('#camVideo');
      R.camV.srcObject = R.camSt;
      $('#rbCam').classList.remove('off');
    } catch (e) { toast('Webcam unavailable: ' + e.message, 'err'); }
  }
  function disableCam(hide) {
    $('#camPip').classList.add('hidden');
    $('#rbCam').classList.add('off');
  }
  function camShape() {
    const p = $('#camPip');
    p.classList.toggle('rect');
    $('#camShape').textContent = p.classList.contains('rect') ? '▢' : '◯';
  }

  /* ---------- coordinate mapping ---------- */
  const evToVideo = e => ({
    x: e.clientX / innerWidth * (R.video ? R.video.videoWidth : innerWidth),
    y: e.clientY / innerHeight * (R.video ? R.video.videoHeight : innerHeight)
  });

  /* ---------- composite loop ---------- */
  function draw() {
    if (R.state === 'idle') return;
    const x = R.ctx, W = R.canvas.width, H = R.canvas.height, v = R.video, c = R.crop;
    x.fillStyle = '#000'; x.fillRect(0, 0, W, H);
    try { x.drawImage(v, c.x, c.y, c.w, c.h, 0, 0, W, H); } catch (e) {}
    // marks / textboxes / webcam are painted on the transparent overlay
    // window — the screen capture already contains them, nothing more to draw
    R.raf = requestAnimationFrame(draw);
  }

  function drawShape(x, s, c, W, H) {
    const X = v => (v - c.x) / c.w * W, Y = v => (v - c.y) / c.h * H;
    x.save();
    x.strokeStyle = s.color; x.fillStyle = s.color;
    x.lineWidth = s.thick; x.lineCap = 'round'; x.lineJoin = 'round';
    if (s.t === 'pen' || s.t === 'highlighter') {
      if (s.t === 'highlighter') { x.globalAlpha = .35; x.lineWidth = s.thick * 4; }
      x.beginPath();
      s.pts.forEach((p, i) => i ? x.lineTo(X(p.x), Y(p.y)) : x.moveTo(X(p.x), Y(p.y)));
      x.stroke();
    } else if (s.t === 'line' || s.t === 'arrow') {
      const a = { x: X(s.x1), y: Y(s.y1) }, b = { x: X(s.x2), y: Y(s.y2) };
      x.beginPath(); x.moveTo(a.x, a.y); x.lineTo(b.x, b.y); x.stroke();
      if (s.t === 'arrow') {
        const ang = Math.atan2(b.y - a.y, b.x - a.x), L = s.thick * 4 + 8;
        x.beginPath();
        x.moveTo(b.x, b.y); x.lineTo(b.x - L * Math.cos(ang - .42), b.y - L * Math.sin(ang - .42));
        x.moveTo(b.x, b.y); x.lineTo(b.x - L * Math.cos(ang + .42), b.y - L * Math.sin(ang + .42));
        x.stroke();
      }
    } else if (s.t === 'ellipse') {
      x.beginPath();
      x.ellipse(X((s.x1 + s.x2) / 2), Y((s.y1 + s.y2) / 2), Math.abs(s.x2 - s.x1) / c.w * W / 2, Math.abs(s.y2 - s.y1) / c.h * H / 2, 0, 0, 7);
      if (s.fillOn) { x.globalAlpha = .3; x.fill(); x.globalAlpha = 1; }
      x.stroke();
    } else if (s.t === 'rect' || s.t === 'rrect') {
      const rx = X(Math.min(s.x1, s.x2)), ry = Y(Math.min(s.y1, s.y2));
      const rw = Math.abs(s.x2 - s.x1) / c.w * W, rh = Math.abs(s.y2 - s.y1) / c.h * H;
      x.beginPath();
      x.roundRect(rx, ry, rw, rh, s.t === 'rrect' ? Math.min(14, Math.min(rw, rh) / 4) : 0);
      if (s.fillOn) { x.globalAlpha = .3; x.fill(); x.globalAlpha = 1; }
      x.stroke();
    } else if (s.t === 'check' || s.t === 'cross') {
      x.font = `bold ${Math.max(16, (s.size || 34) / c.h * H)}px "Segoe UI"`;
      x.textAlign = 'center'; x.textBaseline = 'middle';
      x.fillText(s.t === 'check' ? '✔' : '✖', X(s.x1), Y(s.y1));
    } else if (s.t === 'text') {
      x.font = `bold ${Math.max(16, s.size / c.h * H)}px "Segoe UI"`;
      x.fillText(s.text, X(s.x1), Y(s.y1));
    }
    x.restore();
  }

  /* ---------- pick & restyle marks on the video ---------- */
  function segDist(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y, L2 = dx * dx + dy * dy;
    let t = L2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
  }
  function hitShape(p) {
    const tol = 14;
    for (let i = R.shapes.length - 1; i >= 0; i--) {
      const s = R.shapes[i];
      if (s.pts) {
        for (let j = 1; j < s.pts.length; j++)
          if (segDist(p, s.pts[j - 1], s.pts[j]) < tol + s.thick) return s;
      } else if (s.t === 'line' || s.t === 'arrow') {
        if (segDist(p, { x: s.x1, y: s.y1 }, { x: s.x2, y: s.y2 }) < tol + s.thick) return s;
      } else if (s.t === 'ellipse') {
        const rx = Math.max(Math.abs(s.x2 - s.x1) / 2, .01), ry = Math.max(Math.abs(s.y2 - s.y1) / 2, .01);
        const cx = (s.x1 + s.x2) / 2, cy = (s.y1 + s.y2) / 2;
        const q = ((p.x - cx) / rx) ** 2 + ((p.y - cy) / ry) ** 2;
        if (s.fillOn ? q < 1 : Math.abs(q - 1) * Math.min(rx, ry) < tol + s.thick) return s;
      } else if (s.t === 'rect' || s.t === 'rrect') {
        const x = Math.min(s.x1, s.x2), y = Math.min(s.y1, s.y2), w = Math.abs(s.x2 - s.x1), h = Math.abs(s.y2 - s.y1);
        const inX = p.x > x - tol && p.x < x + w + tol, inY = p.y > y - tol && p.y < y + h + tol;
        const edge = Math.min(Math.abs(p.x - x), Math.abs(p.x - x - w), Math.abs(p.y - y), Math.abs(p.y - y - h));
        if (inX && inY && (s.fillOn ? true : edge < tol + s.thick)) return s;
      } else if (s.t === 'text' || s.t === 'check' || s.t === 'cross') {
        const h = (s.size || 34) * 1.2;
        if (Math.abs(p.x - s.x1) < h && Math.abs(p.y - s.y1) < h) return s;
      }
    }
    return null;
  }
  function shapeBounds(s) {
    if (s.pts) {
      const xs = s.pts.map(p => p.x), ys = s.pts.map(p => p.y);
      const x = Math.min(...xs), y = Math.min(...ys);
      return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
    }
    if (s.t === 'text' || s.t === 'check' || s.t === 'cross') {
      const h = (s.size || 34) * 1.4;
      return { x: s.x1 - h / 2, y: s.y1 - h / 2, w: h, h };
    }
    const x = Math.min(s.x1, s.x2), y = Math.min(s.y1, s.y2);
    return { x, y, w: Math.abs(s.x2 - s.x1), h: Math.abs(s.y2 - s.y1) };
  }
  function moveShape(s, dx, dy) {
    if (s.pts) s.pts.forEach(pt => { pt.x += dx; pt.y += dy; });
    if (s.x1 !== undefined) { s.x1 += dx; s.y1 += dy; }
    if (s.x2 !== undefined) { s.x2 += dx; s.y2 += dy; }
  }
  function restyleShape() {
    if (!selShape) return;
    selShape.color = $('#drawColor').value;
    if (selShape.thick !== undefined) selShape.thick = +$('#drawThick').value;
    if (selShape.size !== undefined) selShape.size = +$('#drawFont').value;
    drawPreview();
  }
  // undo/redo stacks for drawn marks
  function pushShape(s) { R.shapes.push(s); R.redoSt = []; }
  function undoShape() { const s = R.shapes.pop(); if (s) { R.redoSt.push(s); selShape = null; } drawPreview(); }
  function redoShape() { const s = R.redoSt.pop(); if (s) { R.shapes.push(s); selShape = null; } drawPreview(); }

  /* ---------- draw layer preview (DOM, same shapes in client px) ---------- */
  function drawPreview() {
    const dl = $('#drawLayer'), x = dl.getContext('2d');
    x.clearRect(0, 0, dl.width, dl.height);
    const vw = R.video ? R.video.videoWidth : 1, vh = R.video ? R.video.videoHeight : 1;
    const toC = p => ({ x: p.x / vw * innerWidth, y: p.y / vh * innerHeight });
    for (const s of R.shapes.concat(drawing ? [drawing] : [])) {
      x.save(); x.strokeStyle = s.color; x.fillStyle = s.color; x.lineWidth = s.thick; x.lineCap = 'round'; x.lineJoin = 'round';
      const a = toC({ x: s.x1, y: s.y1 }), b = toC({ x: s.x2 ?? s.x1, y: s.y2 ?? s.y1 });
      if (s.t === 'pen' || s.t === 'highlighter') {
        if (s.t === 'highlighter') { x.globalAlpha = .35; x.lineWidth = s.thick * 4; }
        x.beginPath(); s.pts.forEach((p, i) => { const q = toC(p); i ? x.lineTo(q.x, q.y) : x.moveTo(q.x, q.y); }); x.stroke();
      } else if (s.t === 'line' || s.t === 'arrow') {
        x.beginPath(); x.moveTo(a.x, a.y); x.lineTo(b.x, b.y); x.stroke();
        if (s.t === 'arrow') {
          const ang = Math.atan2(b.y - a.y, b.x - a.x), L = 14;
          x.beginPath();
          x.moveTo(b.x, b.y); x.lineTo(b.x - L * Math.cos(ang - .42), b.y - L * Math.sin(ang - .42));
          x.moveTo(b.x, b.y); x.lineTo(b.x - L * Math.cos(ang + .42), b.y - L * Math.sin(ang + .42)); x.stroke();
        }
      } else if (s.t === 'ellipse') {
        x.beginPath(); x.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2, Math.abs(b.x - a.x) / 2, Math.abs(b.y - a.y) / 2, 0, 0, 7);
        if (s.fillOn) { x.globalAlpha = .3; x.fill(); x.globalAlpha = 1; }
        x.stroke();
      } else if (s.t === 'rect' || s.t === 'rrect') {
        x.beginPath();
        x.roundRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y), s.t === 'rrect' ? Math.min(14, Math.min(Math.abs(b.x - a.x), Math.abs(b.y - a.y)) / 4) : 0);
        if (s.fillOn) { x.globalAlpha = .3; x.fill(); x.globalAlpha = 1; }
        x.stroke();
      } else if (s.t === 'check' || s.t === 'cross') {
        x.font = `bold ${Math.max(18, (s.size || 34) / vh * innerHeight)}px "Segoe UI"`;
        x.textAlign = 'center'; x.textBaseline = 'middle';
        x.fillText(s.t === 'check' ? '✔' : '✖', a.x, a.y);
      } else if (s.t === 'text') {
        x.font = `bold ${Math.max(16, (s.size || 34) / vh * innerHeight)}px "Segoe UI"`;
        x.fillText(s.text, a.x, a.y);
      }
      x.restore();
    }
    if (selShape) {
      const sb = shapeBounds(selShape), p = toC({ x: sb.x, y: sb.y }), q = toC({ x: sb.x + sb.w, y: sb.y + sb.h });
      x.save(); x.strokeStyle = '#38bdf8'; x.setLineDash([5, 4]); x.lineWidth = 1.5;
      x.strokeRect(p.x - 5, p.y - 5, q.x - p.x + 10, q.y - p.y + 10); x.restore();
    }
  }

  /* ---------- controls ---------- */
  function pause() {
    if (R.state === 'recording') {
      R.state = 'paused'; R.rec && R.rec.pause(); R.pauseT = performance.now();
      $('#rbPause').textContent = '▶';
    } else if (R.state === 'paused') {
      R.state = 'recording'; R.rec && R.rec.resume(); R.accT += performance.now() - R.pauseT;
      $('#rbPause').textContent = '⏸';
    }
  }
  async function stop() {   // stop & SAVE
    if (R.state === 'idle') return;
    R.state = 'stopping';
    cancelAnimationFrame(R.raf);
    showBar(false);
    try { R.rec && R.rec.state !== 'inactive' && R.rec.stop(); } catch (e) { finalize(); }
  }
  function cancel() {       // close WITHOUT saving
    R.chunks = []; R.discard = true;
    if (R.rec && R.rec.state !== 'inactive') { R.rec.onstop = () => { R.discard = false; cleanup(); }; try { R.rec.stop(); return; } catch (e) {} }
    cleanup();
  }
  async function finalize() {
    const mime = R.rec ? R.rec.mimeType : 'video/webm';
    const blob = new Blob(R.chunks, { type: mime.split(';')[0] });
    const keep = !R.discard;
    R.discard = false;
    cleanup();
    if (!keep || blob.size < 2000) { if (keep) toast('Recording too short — discarded'); return; }
    const ext = mime.includes('mp4') ? 'mp4' : 'webm';
    const name = 'rec-' + stamp() + '.' + ext;
    const ok = await saveBlob(blob, name);
    toast(ok ? 'Saved: ' + name + (window._saveDir ? ' → ' + window._saveDir : '') : 'Save canceled', ok ? 'ok' : 'err');
  }
  /* ---------- snip-style live textbox on the video ---------- */
  function makeRecTbox(p) {
    const vw = R.video.videoWidth, vh = R.video.videoHeight;
    const fs = +$('#drawFont').value, col = $('#drawColor').value;
    const b = document.createElement('div');
    b.className = 'tbox rtbox';
    b.style.cssText = `position:fixed;z-index:934;left:${p.x / vw * innerWidth}px;top:${p.y / vh * innerHeight}px;width:${Math.max(150, fs * 6)}px;height:${Math.max(42, fs * 1.6)}px`;
    b.innerHTML = `<div class="tb-drag">▤</div><div class="tb-x">✕</div><div class="tb-text" contenteditable="true" style="font:${fs}px 'Segoe UI';color:${col}"></div><div class="tb-rs"></div>`;
    document.body.appendChild(b);
    wireRecBox(b);
    b.querySelector('.tb-text').focus();
  }
  function wireRecBox(b) {
    const drag = b.querySelector('.tb-drag'), xx = b.querySelector('.tb-x'), rs = b.querySelector('.tb-rs');
    xx.onclick = () => b.remove();
    const start = (e, mode) => {
      e.preventDefault(); e.stopPropagation();
      const sx = e.clientX, sy = e.clientY, L = b.offsetLeft, T = b.offsetTop, W = b.offsetWidth, H = b.offsetHeight;
      const mv = ev => {
        if (mode === 'move') { b.style.left = L + ev.clientX - sx + 'px'; b.style.top = T + ev.clientY - sy + 'px'; }
        else { b.style.width = Math.max(60, W + ev.clientX - sx) + 'px'; b.style.height = Math.max(30, H + ev.clientY - sy) + 'px'; }
      };
      const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
      window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
    };
    drag.addEventListener('mousedown', e => start(e, 'move'));
    rs.addEventListener('mousedown', e => start(e, 'size'));
    const tx = b.querySelector('.tb-text');
    tx.addEventListener('mousedown', e => e.stopPropagation());
    tx.addEventListener('input', () => {
      b.style.width = Math.max(b.offsetWidth, Math.min(tx.scrollWidth + 16, innerWidth * .9)) + 'px';
      b.style.height = Math.max(b.offsetHeight, tx.scrollHeight + 12) + 'px';
    });
  }

  /* ---------- recording boundary: drag / resize / close ---------- */
  let bDrag = false;
  function wireBoundary() {
    const b = $('#recBoundary');
    b.addEventListener('mousedown', e => {
      if (e.target.closest('.recb-x') || !R.crop || !R.video) return;
      const h = e.target.closest('.bh');
      const mode = h ? h.classList[1] : 'move';
      const v = R.video, kx = v.videoWidth / innerWidth, ky = v.videoHeight / innerHeight;
      const sx = e.clientX, sy = e.clientY, o = { ...R.crop };
      bDrag = true;
      const mv = ev => {
        const dx = (ev.clientX - sx) * kx, dy = (ev.clientY - sy) * ky;
        let { x, y, w, h } = o;
        if (mode === 'move') { x = o.x + dx; y = o.y + dy; }
        else {
          if (mode.includes('e')) w = o.w + dx;
          if (mode.includes('s')) h = o.h + dy;
          if (mode.includes('w')) { x = o.x + dx; w = o.w - dx; }
          if (mode.includes('n')) { y = o.y + dy; h = o.h - dy; }
        }
        w = Math.max(80, Math.min(v.videoWidth, w)); h = Math.max(80, Math.min(v.videoHeight, h));
        x = Math.max(0, Math.min(v.videoWidth - w, x)); y = Math.max(0, Math.min(v.videoHeight - h, y));
        R.crop.x = x; R.crop.y = y; R.crop.w = w; R.crop.h = h;
        showBoundary();
      };
      const up = () => { bDrag = false; window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
      window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
      e.preventDefault(); e.stopPropagation();
    });
  }

  function showBoundary() {
    const b = $('#recBoundary'), c = R.crop, v = R.video;
    if (!b || !c || !v) return;
    const sx = innerWidth / v.videoWidth, sy = innerHeight / v.videoHeight;
    b.style.left = c.x * sx + 'px'; b.style.top = c.y * sy + 'px';
    b.style.width = c.w * sx + 'px'; b.style.height = c.h * sy + 'px';
    b.classList.remove('hidden');
    armTint(); // keep the click film glued to the moved/resized region
  }

  function cleanup() {
    EM.pass(false); EM.mode('widget');
    $('#recBoundary').classList.add('hidden');
    cancelAnimationFrame(R.raf);
    [R.stream, R.micSt, R.camSt].forEach(s => s && s.getTracks().forEach(t => t.stop()));
    if (R.actx) R.actx.close().catch(() => {});
    R.stream = R.video = R.micSt = R.camSt = R.camV = R.rec = R.actx = R.dest = null;
    R.crop = null; R.shapes = []; R.redoSt = []; drawing = null; selShape = null; selDrag = null; R.state = 'idle';
    const f = $('#drawFilm'); if (f) f.remove();
    $('#camPip').classList.add('hidden');
    const dl = $('#drawLayer');
    dl.classList.add('hidden');
    dl.style.pointerEvents = 'none';
    dl.getContext('2d').clearRect(0, 0, dl.width, dl.height); // wipe leftover marks
    $('#drawTools').classList.add('hidden');
    $$('.rtbox').forEach(b => b.remove());
    drawOn = false;
    showBar(false);
  }
  function elapsed() {
    return R.state === 'idle' ? 0 : (performance.now() - R.t0 - R.accT - (R.state === 'paused' ? performance.now() - R.pauseT : 0)) / 1000;
  }

  /* ---------- mic / sys toggles ---------- */
  async function toggleMic() {
    if (!R.micGain) {
      // enable mid-recording
      try {
        R.micSt = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        R.micGain = R.actx.createGain();
        R.actx.createMediaStreamSource(R.micSt).connect(R.micGain).connect(R.dest);
        $('#rbMic').classList.remove('off');
        toast('Mic ON', 'ok');
      } catch (e) { toast('Mic unavailable: ' + e.message, 'err'); }
      return;
    }
    R.micGain.gain.value = R.micGain.gain.value ? 0 : 1;
    $('#rbMic').classList.toggle('off', !R.micGain.gain.value);
  }
  function toggleSys() {
    if (!R.sysGain) return toast('No system audio captured');
    R.sysGain.gain.value = R.sysGain.gain.value ? 0 : 1;
    $('#rbSys').classList.toggle('off', !R.sysGain.gain.value);
  }
  function toggleCam() {
    if ($('#camPip').classList.contains('hidden')) enableCam();
    else disableCam();
  }

  /* ---------- bar ---------- */
  // In Electron the controls live in the widget window (capture-protected);
  // in a browser they stay on the page like before.
  function showBar(on) {
    if (EM.on) { EM.recUI(on); sendStatus(); return; }
    $('#recBar').classList.toggle('hidden', !on);
    if (!on) $('#recBarMini').classList.add('hidden');
    else { $('#rbPause').textContent = '⏸'; $('#rbMic').classList.toggle('off', !R.micGain); $('#rbSys').classList.toggle('off', !R.sysGain); }
  }
  function sendStatus() {
    if (!EM.overlay || !window.electronRecStatus) return; // only the real recorder reports
    EM.recStatus({
      on: R.state !== 'idle',
      t: fmtTime(elapsed()),
      paused: R.state === 'paused',
      mic: !!(R.micGain && R.micGain.gain.value !== 0),
      sys: !!(R.sysGain && R.sysGain.gain.value !== 0),
      cam: !$('#camPip').classList.contains('hidden'),
      drawOn, tool: drawTool
    });
  }
  function toggleDraw() {
    drawOn = !drawOn;
    // drawLayer stays visible during recording so the marks reach the capture;
    // only its interactivity toggles with the tools panel.
    const dl = $('#drawLayer');
    dl.style.pointerEvents = drawOn ? 'auto' : 'none';
    if (!EM.on) $('#drawTools').classList.toggle('hidden', !drawOn);
    $('#rbDraw').classList.toggle('on', drawOn);
    if (drawOn) { dl.width = innerWidth; dl.height = innerHeight; }
    else { selShape = selDrag = null; }
    armTint();
    drawPreview();
    sendStatus();
  }
  // a ~2% white film over JUST the recording region makes those pixels
  // grabbable (invisible to eye & video) so clicks reach the draw layer.
  // Outside the region every pixel stays transparent → desktop keeps working.
  // 'select' drops the film: inside the region only drawn marks stay grabbable.
  function armTint() {
    let f = $('#drawFilm');
    const on = drawOn && drawTool !== 'select';
    if (on && R.crop) {
      if (!f) { f = document.createElement('div'); f.id = 'drawFilm'; document.body.appendChild(f); }
      const c = R.crop, v = R.video;
      const sx = innerWidth / (v ? v.videoWidth : innerWidth), sy = innerHeight / (v ? v.videoHeight : innerHeight);
      // the overlay's painted pixels swallow clicks on Windows — keep the film
      // short of the right-edge control strip so its buttons stay clickable
      const rightLimit = EM.on ? innerWidth - 160 : innerWidth;
      const w = Math.max(0, Math.min(c.w * sx, rightLimit - c.x * sx));
      f.style.cssText = `position:fixed;left:${c.x * sx}px;top:${c.y * sy}px;width:${w}px;height:${c.h * sy}px;background:rgba(255,255,255,0.02);pointer-events:none;z-index:4`;
    } else if (f) f.remove();
  }
  // the tool stays armed after each mark (snip-style) — Esc or ⌖ releases it
  // so the mouse is free for the desktop again
  function disarm() {
    drawTool = 'select';
    $$('#drawTools [data-dt]').forEach(x => x.classList.toggle('on', x.dataset.dt === 'select'));
    armTint(); sendStatus();
  }

  /* ---------- wiring ---------- */
  document.addEventListener('DOMContentLoaded', () => {
    // widget window: this page is only a control strip — relay every action
    // to the overlay, where the real recording lives
    if (EM.on && !EM.overlay) {
      const act = a => window.electronRecAct && electronRecAct(a);
      $('#rbPause').onclick = () => act('pause');
      $('#rbStop').onclick = () => act('stop');
      $('#rbClose').onclick = () => act('close');
      $('#rbDraw').onclick = () => act('draw');
      $('#rbMic').onclick = () => act('mic');
      $('#rbSys').onclick = () => act('sys');
      $('#rbCam').onclick = () => act('cam');
      $('#rbMin').onclick = () => { $('#recBar').classList.add('hidden'); $('#drawTools').classList.add('hidden'); $('#recBarMini').classList.remove('hidden'); act('min'); };
      $('#rbExpand').onclick = () => { $('#recBarMini').classList.add('hidden'); $('#recBar').classList.remove('hidden'); act('expand'); };
      $('#drawClose').onclick = () => act('drawclose');
      $('#dtFill').onclick = function () { this.classList.toggle('on'); act('fill'); };
      $('#dtUndo').onclick = () => act('undo');
      $('#dtRedo').onclick = () => act('redo');
      $$('#drawTools [data-dt]').forEach(b => b.onclick = () => act({ dt: b.dataset.dt }));
      $('#drawColor').addEventListener('input', e => act({ k: 'color', v: e.target.value }));
      $('#drawThick').addEventListener('input', e => act({ k: 'thick', v: e.target.value }));
      $('#drawFont').addEventListener('input', e => act({ k: 'font', v: e.target.value }));
      return;
    }
    // bar buttons (the Video launcher button is wired in main.js)
    $('#rbPause').onclick = pause;
    $('#rbStop').onclick = stop;
    $('#rbClose').onclick = cancel;
    $('#rbDraw').onclick = toggleDraw;
    $('#rbMic').onclick = toggleMic;
    $('#rbSys').onclick = toggleSys;
    $('#rbCam').onclick = toggleCam;
    $('#rbMin').onclick = () => { $('#recBar').classList.add('hidden'); $('#recBarMini').classList.remove('hidden'); };
    $('#rbExpand').onclick = () => { $('#recBarMini').classList.add('hidden'); $('#recBar').classList.remove('hidden'); };
    $('#camHide').onclick = disableCam;
    $('#camShape').onclick = camShape;
    $('#recbClose').onclick = stop;
    wireBoundary();

    // draggable pip + resize handle via CSS resize
    const pip = $('#camPip');
    pip.addEventListener('mousedown', e => {
      if (e.target.closest('.cam-x,.cam-shape')) return;
      const sx = e.clientX - pip.offsetLeft, sy = e.clientY - pip.offsetTop;
      const mv = ev => { pip.style.left = ev.clientX - sx + 'px'; pip.style.top = ev.clientY - sy + 'px'; pip.style.right = 'auto'; pip.style.bottom = 'auto'; };
      const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
      window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
      e.preventDefault();
    });
    // corner resize
    const rs = $('#camRs');
    rs.addEventListener('mousedown', e => {
      e.preventDefault(); e.stopPropagation();
      const sx = e.clientX, sy = e.clientY, W = pip.offsetWidth, H = pip.offsetHeight;
      const mv = ev => {
        const w = Math.max(90, W + ev.clientX - sx), h = Math.max(70, H + ev.clientY - sy);
        pip.style.width = w + 'px'; pip.style.height = h + 'px';
      };
      const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
      window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
    });

    // bar drag
    const bar = $('#recBar'), grip = bar.querySelector('.rb-grip');
    grip.addEventListener('mousedown', e => {
      const sx = e.clientX - bar.offsetLeft, sy = e.clientY - bar.offsetTop;
      const mv = ev => { bar.style.left = ev.clientX - sx + 'px'; bar.style.top = ev.clientY - sy + 'px'; bar.style.bottom = 'auto'; bar.style.right = 'auto'; bar.style.transform = 'none'; };
      const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
      window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
      e.preventDefault();
    });

    // draw tools
    $$('#drawTools [data-dt]').forEach(b => b.onclick = () => {
      if (b.dataset.dt === 'clear') { R.shapes = []; R.redoSt = []; selShape = null; drawPreview(); return; }
      selShape = null;
      $$('#drawTools [data-dt]').forEach(x => x.classList.remove('on'));
      b.classList.add('on'); drawTool = b.dataset.dt; armTint();
    });
    $('#dtFill').onclick = function () {
      dtFill = !dtFill;
      this.classList.toggle('on', dtFill);
      if (selShape) { selShape.fillOn = dtFill; drawPreview(); }
    };
    $('#dtUndo').onclick = undoShape;
    $('#dtRedo').onclick = redoShape;
    $('#drawColor').addEventListener('input', restyleShape);
    $('#drawThick').addEventListener('input', restyleShape);
    $('#drawFont').addEventListener('input', restyleShape);
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && drawOn && drawTool !== 'select') disarm();
      if (e.key === 'Delete' && selShape && drawOn) {
        R.shapes = R.shapes.filter(s => s !== selShape); selShape = null; drawPreview(); e.preventDefault();
      }
    });
    $('#drawClose').onclick = toggleDraw;

    const dl = $('#drawLayer');
    dl.addEventListener('mousedown', e => {
      if (R.state === 'idle') return;
      const p = evToVideo(e), col = $('#drawColor').value, th = +$('#drawThick').value;
      // a click that lands on a drawn mark selects/drags it — even while a
      // draw tool stays armed; only empty space starts a new mark
      const hit = drawTool === 'select' ? hitShape(p) : null; // only the select tool picks marks — armed tools always draw
      if (hit) {
        selShape = hit;
        selDrag = { last: p };
        $('#drawColor').value = hit.color;
        if (hit.thick !== undefined) $('#drawThick').value = Math.min(24, hit.thick);
        if (hit.size !== undefined) $('#drawFont').value = hit.size;
        drawPreview(); return;
      }
      selShape = null;
      if (drawTool === 'select') { drawPreview(); return; }
      if (drawTool === 'text') { makeRecTbox(p); return; }
      if (drawTool === 'check' || drawTool === 'cross') {
        pushShape({ t: drawTool, x1: p.x, y1: p.y, color: col, thick: th, size: +$('#drawFont').value });
        drawPreview(); return;
      }
      drawing = { t: drawTool, x1: p.x, y1: p.y, x2: p.x, y2: p.y, pts: [p], color: col, thick: th, fillOn: dtFill, size: +$('#drawFont').value };
    });
    dl.addEventListener('mousemove', e => {
      if (selDrag && selShape) {
        const p = evToVideo(e);
        moveShape(selShape, p.x - selDrag.last.x, p.y - selDrag.last.y);
        selDrag.last = p; drawPreview(); return;
      }
      if (!drawing) return;
      const p = evToVideo(e);
      drawing.x2 = p.x; drawing.y2 = p.y;
      if (drawing.pts) drawing.pts.push(p);
      drawPreview();
    });
    window.addEventListener('mouseup', () => {
      if (selDrag) { selDrag = null; return; }
      if (drawing) { pushShape(drawing); drawing = null; drawPreview(); }
    });

    // timer
    setInterval(() => {
      const t = elapsed();
      $('#rbTime').textContent = fmtTime(t);
      $('#rbMiniTime').textContent = fmtTime(t);
      sendStatus();
    }, 500);

    // remote actions relayed from the widget-window control strip
    if (EM.overlay) EM.onRecAct(a => {
      if (a === 'stop') return stop();
      if (a === 'pause') return pause();
      if (a === 'close') return cancel();
      if (a === 'draw') return toggleDraw();
      if (a === 'mic') return toggleMic();
      if (a === 'sys') return toggleSys();
      if (a === 'cam') return toggleCam();
      if (a === 'min') return EM.recUI('mini');
      if (a === 'expand') return EM.recUI(true);
      if (a === 'fill') return $('#dtFill').click();
      if (a === 'undo') { undoShape(); return; }
      if (a === 'redo') { redoShape(); return; }
      if (a === 'drawclose') { if (drawOn) toggleDraw(); return; }
      if (a.dt === 'clear') { R.shapes = []; R.redoSt = []; selShape = null; return drawPreview(); }
      if (a.dt) {
        selShape = null; drawTool = a.dt;
        $$('#drawTools [data-dt]').forEach(x => x.classList.toggle('on', x.dataset.dt === a.dt));
        if (!drawOn) toggleDraw(); else { armTint(); sendStatus(); }
        return;
      }
      if (a.k === 'color') { $('#drawColor').value = a.v; restyleShape(); }
      if (a.k === 'thick') { $('#drawThick').value = a.v; restyleShape(); }
      if (a.k === 'font') { $('#drawFont').value = a.v; restyleShape(); }
    });
  });

  window.Rec = { go, stop, pause, state: () => R.state, _r: R };
})();
