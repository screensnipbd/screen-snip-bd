/* ============ snip.js — screenshot + edit panel ============ */
(function () {
  let base = null, ops = [], undoSt = [], redoSt = [];
  let tool = null, drawing = null, fillOn = false, selOp = null, selDrag = null;
  let stageScale = 1, fitScale = 1; // image px -> display px (fitScale = the auto-fit size)

  const cv = () => $('#editCanvas');
  const objLayer = () => $('#objLayer');
  const opt = () => ({
    color: $('#eoColor').value, thick: +$('#eoThick').value,
    font: +$('#eoFont').value, family: $('#eoFontFamily').value, fillOn
  });

  /* ---------- capture flow ---------- */
  async function go() {
    if ($('#editStage') && !$('#editStage').classList.contains('hidden')) return; // already editing
    // clear any leftover selection UI so the previous snip never reappears
    $('#regionOverlay').classList.add('hidden');
    $('#regionBox').classList.add('hidden');
    let stream;
    try { stream = await getScreen(false); }
    catch (e) { if (e.name !== 'NotAllowedError') toast(e.message, 'err'); EM.mode('widget'); return; }
    try {
      const v = await streamToVideo(stream);
      const frame = await grabFrame(v);
      stream.getTracks().forEach(t => t.stop());
      await EM.mode('overlay');
      Region.select({
        source: frame, srcW: frame.width, srcH: frame.height,
        hint: '📷 Drag to snip an area · release to open editor · ESC cancel',
        onCancel() { EM.mode('widget'); },
        onDone(r) {
          const c = document.createElement('canvas');
          c.width = r.w; c.height = r.h;
          c.getContext('2d').drawImage(frame, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
          openEditor(c);
        }
      });
    } catch (e) { stream.getTracks().forEach(t => t.stop()); toast(e.message, 'err'); EM.mode('widget'); }
  }

  /* ---------- edit stage ---------- */
  function openEditor(imgCanvas) {
    base = imgCanvas;
    ops = []; undoSt = []; redoSt = []; drawing = null; selOp = null; selDrag = null;
    objLayer().innerHTML = '';
    const maxW = innerWidth * .92, maxH = innerHeight * .78;
    stageScale = Math.min(maxW / base.width, maxH / base.height, 1);
    fitScale = stageScale;
    cv().style.width = base.width * stageScale + 'px';
    cv().style.height = base.height * stageScale + 'px';
    $('#editWrap').style.width = base.width * stageScale + 'px';
    $('#editWrap').style.height = base.height * stageScale + 'px';
    // bar matches the snip's width, but never narrower than the tools need
    $('#editBar').style.width = Math.round(base.width * stageScale) + 'px';
    $('#editBar').style.minWidth = Math.min(720, innerWidth - 40) + 'px';
    $('#editStage').classList.remove('hidden');
    setTool('arrow');
    render();
  }
  function closeEditor() { $('#editStage').classList.add('hidden'); EM.mode('widget'); }

  /* Ctrl + / Ctrl - zoom — scales the canvas and every box by the same ratio */
  function zoomBy(f) {
    if (!base) return;
    const ns = Math.min(8, Math.max(0.05, stageScale * f)), r = ns / stageScale;
    if (r === 1) return;
    stageScale = ns;
    cv().style.width = base.width * stageScale + 'px';
    cv().style.height = base.height * stageScale + 'px';
    $('#editWrap').style.width = base.width * stageScale + 'px';
    $('#editWrap').style.height = base.height * stageScale + 'px';
    $('#editBar').style.width = Math.min(Math.round(base.width * stageScale), Math.round(innerWidth * .94)) + 'px';
    objLayer().querySelectorAll('.tbox,.imgbox').forEach(b => {
      b.style.left = parseFloat(b.style.left) * r + 'px';
      b.style.top = parseFloat(b.style.top) * r + 'px';
      b.style.width = parseFloat(b.style.width) * r + 'px';
      b.style.height = parseFloat(b.style.height) * r + 'px';
      const tx = b.querySelector('.tb-text');
      if (tx) {
        ['fontSize', 'paddingLeft', 'paddingTop'].forEach(p => { if (tx.style[p]) tx.style[p] = parseFloat(tx.style[p]) * r + 'px'; });
        tx.querySelectorAll('*').forEach(el => { if (el.style.fontSize) el.style.fontSize = parseFloat(el.style.fontSize) * r + 'px'; });
      }
    });
  }

  function render() {
    const c = cv(), x = c.getContext('2d');
    c.width = base.width; c.height = base.height;
    x.drawImage(base, 0, 0);
    for (const s of ops) drawOp(x, s);
    if (drawing && drawing.kind === 'op') drawOp(x, drawing.op);
    if (drawing && (drawing.kind === 'patch' || drawing.kind === 'editbox' || drawing.kind === 'clonebox')) {
      x.save(); x.strokeStyle = '#3b82f6'; x.setLineDash([6, 4]); x.lineWidth = 2;
      x.strokeRect(drawing.x, drawing.y, drawing.w, drawing.h); x.restore();
    }
    if (selOp) {
      const b = opBounds(selOp);
      x.save(); x.strokeStyle = '#38bdf8'; x.setLineDash([5, 4]); x.lineWidth = 1.5;
      x.strokeRect(b.x - 4, b.y - 4, b.w + 8, b.h + 8); x.restore();
    }
  }

  /* ---------- pick & restyle existing marks ---------- */
  function segDist(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y, L2 = dx * dx + dy * dy;
    let t = L2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
  }
  function hitOp(p) {
    const tol = 8;
    for (let i = ops.length - 1; i >= 0; i--) {
      const s = ops[i];
      if (s.t === 'clean') continue; // baked into the image, not restylable
      if (s.pts) {
        for (let j = 1; j < s.pts.length; j++)
          if (segDist(p, s.pts[j - 1], s.pts[j]) < tol + s.thick) return s;
      } else if (s.t === 'line' || s.t === 'arrow') {
        if (segDist(p, { x: s.x1, y: s.y1 }, { x: s.x2, y: s.y2 }) < tol + s.thick) return s;
      } else if (s.t === 'ellipse') {
        const rx = Math.max(s.w / 2, .01), ry = Math.max(s.h / 2, .01);
        const q = ((p.x - s.x - s.w / 2) / rx) ** 2 + ((p.y - s.y - s.h / 2) / ry) ** 2;
        if (s.fillOn ? q < 1 : Math.abs(q - 1) * Math.min(rx, ry) < tol + s.thick) return s;
      } else if (s.t === 'rect' || s.t === 'rrect') {
        const inX = p.x > s.x - tol && p.x < s.x + s.w + tol, inY = p.y > s.y - tol && p.y < s.y + s.h + tol;
        const edge = Math.min(Math.abs(p.x - s.x), Math.abs(p.x - s.x - s.w), Math.abs(p.y - s.y), Math.abs(p.y - s.y - s.h));
        if (inX && inY && (s.fillOn ? edge < Math.max(s.w, s.h) : edge < tol + s.thick)) return s;
      } else if (s.t === 'check' || s.t === 'cross') {
        const h = s.font * 1.2;
        if (Math.abs(p.x - s.x) < h && Math.abs(p.y - s.y) < h) return s;
      }
    }
    return null;
  }
  function opBounds(s) {
    if (s.pts) {
      const xs = s.pts.map(p => p.x), ys = s.pts.map(p => p.y);
      const x1 = Math.min(...xs), y1 = Math.min(...ys);
      return { x: x1, y: y1, w: Math.max(...xs) - x1, h: Math.max(...ys) - y1 };
    }
    if (s.t === 'line' || s.t === 'arrow')
      return { x: Math.min(s.x1, s.x2), y: Math.min(s.y1, s.y2), w: Math.abs(s.x2 - s.x1), h: Math.abs(s.y2 - s.y1) };
    if (s.t === 'check' || s.t === 'cross') { const h = s.font * 1.2; return { x: s.x - h, y: s.y - h, w: h * 2, h: h * 2 }; }
    return { x: s.x, y: s.y, w: s.w, h: s.h };
  }
  function moveOp(s, dx, dy) {
    if (s.pts) s.pts.forEach(pt => { pt.x += dx; pt.y += dy; });
    if (s.x1 !== undefined) { s.x1 += dx; s.y1 += dy; }
    if (s.x2 !== undefined) { s.x2 += dx; s.y2 += dy; }
    if (s.x !== undefined) s.x += dx;
    if (s.y !== undefined) s.y += dy;
  }
  // style bar → applies live onto the picked mark
  function restyleOp() {
    if (!selOp) return;
    const o = opt();
    selOp.color = o.color;
    if (selOp.thick !== undefined) selOp.thick = o.thick;
    if (selOp.font !== undefined) selOp.font = o.font;
    if (selOp.family !== undefined) selOp.family = o.family;
    render();
  }
  function syncBarToOp(s) {
    if (s.color) { $('#eoColor').value = s.color; $('#eoColor2').value = s.color; }
    if (s.thick !== undefined) { $('#eoThick').value = Math.min(30, s.thick); $('#eoThickV').textContent = Math.min(30, s.thick); }
    if (s.font !== undefined) { $('#eoFont').value = s.font; $('#eoFontV').textContent = s.font; }
    if (s.family) $('#eoFontFamily').value = s.family;
  }

  function drawOp(x, s) {
    if (s.t === 'clean') return; // stain remover writes directly onto base
    x.save();
    x.strokeStyle = s.color; x.fillStyle = s.color;
    x.lineWidth = s.thick; x.lineCap = 'round'; x.lineJoin = 'round';
    if (s.t === 'pen' || s.t === 'highlighter' || s.t === 'clean') {
      if (s.t === 'highlighter') { x.globalAlpha = .35; x.lineWidth = s.thick * 4; }
      x.beginPath();
      s.pts.forEach((p, i) => i ? x.lineTo(p.x, p.y) : x.moveTo(p.x, p.y));
      x.stroke();
    } else if (s.t === 'line' || s.t === 'arrow') {
      x.beginPath(); x.moveTo(s.x1, s.y1); x.lineTo(s.x2, s.y2); x.stroke();
      if (s.t === 'arrow') {
        const a = Math.atan2(s.y2 - s.y1, s.x2 - s.x1), L = s.thick * 4 + 8;
        x.beginPath();
        x.moveTo(s.x2, s.y2); x.lineTo(s.x2 - L * Math.cos(a - .42), s.y2 - L * Math.sin(a - .42));
        x.moveTo(s.x2, s.y2); x.lineTo(s.x2 - L * Math.cos(a + .42), s.y2 - L * Math.sin(a + .42));
        x.stroke();
      }
    } else if (s.t === 'rect' || s.t === 'rrect') {
      x.beginPath();
      x.roundRect(s.x, s.y, s.w, s.h, s.t === 'rrect' ? Math.min(18, Math.min(s.w, s.h) / 4) : 0);
      if (s.fillOn) { x.globalAlpha = .3; x.fill(); x.globalAlpha = 1; }
      x.stroke();
    } else if (s.t === 'ellipse') {
      x.beginPath(); x.ellipse(s.x + s.w / 2, s.y + s.h / 2, Math.abs(s.w / 2), Math.abs(s.h / 2), 0, 0, 7);
      if (s.fillOn) { x.globalAlpha = .3; x.fill(); x.globalAlpha = 1; }
      x.stroke();
    } else if (s.t === 'check' || s.t === 'cross') {
      x.font = `bold ${s.font * 1.8}px "${s.family}"`; x.textAlign = 'center'; x.textBaseline = 'middle';
      x.fillText(s.t === 'check' ? '✔' : '✖', s.x, s.y);
    }
    x.restore();
  }

  const undoSnap = () => ({ img: base.getContext('2d').getImageData(0, 0, base.width, base.height), ops: JSON.parse(JSON.stringify(ops)) });
  function pushUndo() { undoSt.push(undoSnap()); if (undoSt.length > 40) undoSt.shift(); redoSt = []; }
  function applyUndo(u) {
    base.getContext('2d').putImageData(u.img, 0, 0); ops = u.ops;
    cv().width = base.width; cv().height = base.height; render();
  }
  function undo() { const u = undoSt.pop(); if (!u) return; redoSt.push(undoSnap()); applyUndo(u); }
  function redo() { const u = redoSt.pop(); if (!u) return; undoSt.push(undoSnap()); applyUndo(u); }

  function pos(e) {
    const r = cv().getBoundingClientRect();
    return { x: (e.clientX - r.left) / stageScale, y: (e.clientY - r.top) / stageScale };
  }
  function posD(e) { // display px inside objLayer
    const r = objLayer().getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  /* ---------- mouse handling on canvas ---------- */
  /* click outside → commit textboxes (frame/handles vanish); double-click text to edit again */
  function flattenBoxes() {
    $$('.tbox').forEach(b => {
      b.classList.add('flat');
      const tx = b.querySelector('.tb-text');
      if (tx) tx.contentEditable = 'false';
    });
    $$('.imgbox').forEach(b => b.classList.add('flat'));
    selBox = null;
  }

  cv().addEventListener('mousedown', e => {
    if (!tool || e.button !== 0) return;
    flattenBoxes();
    const p = pos(e), o = opt();
    if (tool === 'select') {
      selOp = hitOp(p);
      if (selOp) { selDrag = { last: p }; syncBarToOp(selOp); }
      render(); return;
    }
    if (tool === 'text') { makeTbox(e); return; }
    if (tool === 'image') { pickImage(e); return; }
    if (tool === 'patch') { drawing = { kind: 'patch', x: p.x, y: p.y, w: 0, h: 0 }; return; }
    if (tool === 'edit') { drawing = { kind: 'editbox', x: p.x, y: p.y, w: 0, h: 0 }; return; }
    if (tool === 'clone') { drawing = { kind: 'clonebox', x: p.x, y: p.y, w: 0, h: 0 }; return; }
    if (tool === 'clean') {
      pushUndo(); drawing = { kind: 'op', op: { t: 'clean', pts: [p], color: '#fff', thick: o.thick * 5 } };
      cleanAt(p, o.thick * 6); return;
    }
    if (tool === 'check' || tool === 'cross') {
      pushUndo(); ops.push(Object.assign({ t: tool, x: p.x, y: p.y }, o)); render(); return;
    }
    if (tool === 'pen' || tool === 'highlighter') drawing = { kind: 'op', op: Object.assign({ t: tool, pts: [p] }, o) };
    else drawing = { kind: 'op', op: Object.assign({ t: tool, x1: p.x, y1: p.y, x2: p.x, y2: p.y, x: p.x, y: p.y, w: 0, h: 0 }, o) };
    render();
  });
  window.addEventListener('mousemove', e => {
    if (selDrag && selOp) {
      const p = pos(e);
      moveOp(selOp, p.x - selDrag.last.x, p.y - selDrag.last.y);
      selDrag.last = p; render(); return;
    }
    if (!drawing) return;
    const p = pos(e);
    if (drawing.kind === 'patch' || drawing.kind === 'editbox' || drawing.kind === 'clonebox') { drawing.w = p.x - drawing.x; drawing.h = p.y - drawing.y; render(); return; }
    if (drawing.kind === 'cutline') { drawing = null; render(); return; }
    const op = drawing.op;
    if (op.pts) {
      op.pts.push(p);
      if (op.t === 'clean') cleanAt(p, $('#eoThick').value * 6);
      render(); return;
    }
    op.x2 = p.x; op.y2 = p.y;
    if (['rect', 'rrect', 'ellipse'].includes(op.t)) {
      op.x = Math.min(op.x1, p.x); op.y = Math.min(op.y1, p.y);
      op.w = Math.abs(p.x - op.x1); op.h = Math.abs(p.y - op.y1);
    }
    render();
  });
  window.addEventListener('mouseup', e => {
    if (selDrag) { selDrag = null; return; }
    if (!drawing) return;
    if (drawing.kind === 'patch') {
      const r = normRect(drawing); drawing = null;
      if (r.w > 4 && r.h > 4) applyPatch(r);
      render(); return;
    }
    if (drawing.kind === 'editbox') {
      const r = normRect(drawing); drawing = null;
      if (r.w > 12 && r.h > 8) {
        // select a line → a transparent typing box covers it; Backspace then
        // cuts the original text char-by-char and retyping matches font+colour
        const x = base.getContext('2d');
        const ring = dominantColor(x, r, 4);           // dominant = real bg, not an average
        const b = spawnTbox(r.x * stageScale, r.y * stageScale,
          Math.max(60, r.w * stageScale), Math.max(34, r.h * stageScale));
        b.classList.add('naked');
        b._bg = `rgb(${ring.r},${ring.g},${ring.b})`;
        b._ring = ring;                  // keep the bg sample for line re-detection
        // segment only the FIRST text line — a page-wide selection would
        // otherwise merge every line's ink into giant slabs
        const bands = lineBands(x, r, ring);
        if (bands.length) {
          const lr = { x: r.x, y: bands[0].y0, w: r.w, h: bands[0].y1 - bands[0].y0 };
          b._chars = inkChars(lr, ring);
          b._eraseY = lr.y; b._eraseH = lr.h;
        } else {
          b._chars = inkChars(r, ring);
          b._eraseY = r.y; b._eraseH = r.h;
        }
        b._eraseX = r.x; b._cutX = r.x;  // cut cursor starts at the left edge
        b._eraseR = r.x + r.w; b._eraseL = r.x;
        b._boxL = r.x; b._boxT = r.y;    // the box's own anchor for move-checks
        const tx = b.querySelector('.tb-text');
        if (tx) {
          tx.style.color = darkestInRect(r);                       // same ink colour
          const bh = bands.length ? bands[0].y1 - bands[0].y0 : r.h;
          matchLineFont(tx, bh, b._ring || ring,
            bands.length ? { x: r.x, y: bands[0].y0, w: r.w, h: bh } : r);
          if (bands.length) seatOnBaseline(tx, bands[0], b._boxT);
        }
        selectBox(b);
        toast(b._chars.length ? b._chars.length + ' letters selected — Backspace cuts, then type' : 'No letters found here', 'ok');
      }
      render(); return;
    }
    if (drawing.kind === 'clonebox') {
      const r = normRect(drawing); drawing = null;
      if (r.w > 6 && r.h > 6) cloneArea(r);
      render(); return;
    }
    const op = drawing.op; drawing = null;
    // a bare click (no drag) must not drop a zero-size mark like an arrow head
    const moved = op.pts ? op.pts.length > 2
      : Math.hypot((op.x2 || 0) - op.x1, (op.y2 || 0) - op.y1) > 3;
    if (moved) { pushUndo(); ops.push(op); }
    render();
  });
  function normRect(d) {
    return { x: Math.min(d.x, d.x + d.w), y: Math.min(d.y, d.y + d.h), w: Math.abs(d.w), h: Math.abs(d.h) };
  }

  /* ---------- patch: cover an area with surrounding color ---------- */
  function applyPatch(r) {
    pushUndo();
    const x = base.getContext('2d');
    // average the border pixels just outside the rect → natural cover color
    const ring = sampleRing(x, r, 4);
    x.fillStyle = `rgb(${ring.r},${ring.g},${ring.b})`;
    x.fillRect(r.x, r.y, r.w, r.h);
    render();
  }
  // pick the darkest colour inside a rect — i.e. the ink of the covered text
  function darkestInRect(r) {
    try {
      const x = base.getContext('2d');
      const x0 = Math.max(0, Math.min(base.width - 1, r.x | 0));
      const y0 = Math.max(0, Math.min(base.height - 1, r.y | 0));
      const w0 = Math.max(1, Math.min(base.width - x0, r.w | 0));
      const h0 = Math.max(1, Math.min(base.height - y0, r.h | 0));
      const d = x.getImageData(x0, y0, w0, h0).data;
      let br = 40, bg = 40, bb = 60, bl = 1e9;
      for (let i = 0; i < d.length; i += 12) {
        const l = d[i] * .3 + d[i + 1] * .59 + d[i + 2] * .11;
        if (l < bl) { bl = l; br = d[i]; bg = d[i + 1]; bb = d[i + 2]; }
      }
      return `rgb(${br},${bg},${bb})`;
    } catch (e) { return '#222'; }
  }
  // rows carrying ink form bands = the text lines inside a rect
  function lineBands(x, r, ring) {
    try {
      const w = r.w | 0, h = r.h | 0;
      const d = x.getImageData(r.x | 0, r.y | 0, w, h).data;
      const bgLum = ring.r * .3 + ring.g * .59 + ring.b * .11;
      const bands = [];
      let cur = null;
      for (let cy = 0; cy < h; cy++) {
        let n = 0;
        for (let cx = 0; cx < w; cx += 2) {
          const i = (cy * w + cx) * 4;
          const l = d[i] * .3 + d[i + 1] * .59 + d[i + 2] * .11;
          if (Math.abs(l - bgLum) > 45 && d[i + 3] > 40) n++;
        }
        if (n > 0) { cur ? cur.y1 = cy : cur = { y0: cy, y1: cy }; }
        else if (cur) { bands.push(cur); cur = null; }
      }
      if (cur) bands.push(cur);
      const merged = [];
      for (const bd of bands) {
        const last = merged[merged.length - 1];
        if (last && bd.y0 - last.y1 <= 3) last.y1 = bd.y1;
        else merged.push(bd);
      }
      return merged.map(bd => ({ y0: r.y + bd.y0, y1: r.y + bd.y1 + 1 }));
    } catch (e) { return []; }
  }
  // which text line a click landed on
  function lineBandAt(x, r, ring, py) {
    const hit = lineBands(x, r, ring).find(bd => py >= bd.y0 - 3 && py <= bd.y1 + 3);
    return hit || null;
  }
  let _mctx = null;
  const mctx = () => _mctx || (_mctx = document.createElement('canvas').getContext('2d'));
  // fraction of a rect covered by ink — dense strokes mean a bolder weight
  function inkDensity(r, ring) {
    try {
      const x = base.getContext('2d');
      const w = Math.max(2, r.w | 0), h = Math.max(2, r.h | 0);
      const d = x.getImageData(r.x | 0, r.y | 0, w, h).data;
      const bgLum = ring.r * .3 + ring.g * .59 + ring.b * .11;
      let n = 0;
      for (let i = 0; i < d.length; i += 8) {
        const l = d[i] * .3 + d[i + 1] * .59 + d[i + 2] * .11;
        if (Math.abs(l - bgLum) > 45 && d[i + 3] > 40) n++;
      }
      return n / (d.length / 8);
    } catch (e) { return 0; }
  }
  // pick a font that looks like the detected line — size is band*1.05 because
  // the band spans cap-height→descender (~0.93em), not a full em
  function matchLineFont(tx, bandH, ring, bandRect) {
    tx.style.fontFamily = "Arial,'Nirmala UI','SolaimanLipi',sans-serif";
    tx.style.lineHeight = '1em';
    const f = Math.max(5, bandH * stageScale * 1.05);
    tx.style.fontSize = f.toFixed(1) + 'px';
    tx.style.fontWeight = bandRect && inkDensity(bandRect, ring) > .28 ? '700' : '400';
  }
  // seat the text's BASELINE on the line's own baseline (~78% down the band)
  // — paddingTop alone puts the glyph top there and the text rides high
  function seatOnBaseline(tx, band, boxT) {
    const f = parseFloat(getComputedStyle(tx).fontSize) || 12;
    const m = (mctx().font = f + 'px Arial', mctx().measureText('Ag'));
    const asc = m.fontBoundingBoxAscent || m.actualBoundingBoxAscent || f * .9;
    const padT = (band.y0 + (band.y1 - band.y0) * .78 - boxT) * stageScale - asc;
    tx.style.paddingTop = Math.max(0, padT) + 'px';
  }
  // detect the ACTUAL characters inside a line rect — scan columns for ink
  // (pixels far from the background) so only the letters get selected/cut,
  // never the background between them
  function inkChars(r, ring) {
    const x = base.getContext('2d');
    const w = r.w | 0, h = r.h | 0;
    if (w < 2 || h < 2) return [];
    let d;
    try { d = x.getImageData(r.x | 0, r.y | 0, w, h).data; } catch (e) { return []; }
    const bgLum = ring.r * .3 + ring.g * .59 + ring.b * .11;
    const runs = [];
    let cur = null;
    for (let cx = 0; cx < w; cx++) {
      let n = 0;
      for (let cy = 0; cy < h; cy++) {
        const i = (cy * w + cx) * 4;
        const l = d[i] * .3 + d[i + 1] * .59 + d[i + 2] * .11;
        if (Math.abs(l - bgLum) > 45 && d[i + 3] > 40) n++;
      }
      if (n > 1) { cur ? cur.x1 = cx : cur = { x0: cx, x1: cx }; }
      else if (cur) { runs.push(cur); cur = null; }
    }
    if (cur) runs.push(cur);
    // merge hair-gaps (≤4px) that belong to one glyph
    const chars = [];
    for (const run of runs) {
      const last = chars[chars.length - 1];
      if (last && run.x0 - last.x1 <= 4) last.x1 = run.x1;
      else chars.push({ x0: run.x0, x1: run.x1 });
    }
    // scripts whose letters join into one long run (e.g. Bengali matra) come
    // back as a single wide "char" — split at ink VALLEYS (the low-ink seams
    // between letters). A genuinely wide glyph like 'w' has no seam inside,
    // so it stays whole instead of being cut in half
    const unit = Math.max(8, h * .5);
    const out = [];
    for (const c of chars) {
      const w2 = c.x1 - c.x0 + 1;
      if (w2 <= unit * 1.5) { out.push({ x0: r.x + c.x0, x1: r.x + c.x1 }); continue; }
      // ink load of every column inside this run
      const cw = new Array(w2).fill(0);
      let peak = 0;
      for (let cx = 0; cx < w2; cx++) {
        for (let cy = 0; cy < h; cy++) {
          const i = (cy * w + c.x0 + cx) * 4;
          const l = d[i] * .3 + d[i + 1] * .59 + d[i + 2] * .11;
          if (Math.abs(l - bgLum) > 45 && d[i + 3] > 40) cw[cx]++;
        }
        peak = Math.max(peak, cw[cx]);
      }
      // seams = lowest column of each below-quarter-peak zone
      const seams = [];
      let lo = -1;
      for (let cx = 1; cx < w2 - 1; cx++) {
        if (cw[cx] <= peak * .25) { if (lo < 0 || cw[cx] < cw[lo]) lo = cx; }
        else if (lo >= 0) { seams.push(lo); lo = -1; }
      }
      if (lo >= 0) seams.push(lo);
      const kept = [];
      let last = -1e9;
      for (const s of seams) if (s - last >= unit * .6) { kept.push(s); last = s; }
      if (!kept.length) {
        // no seams at all — truly fused glyphs; fall back to width slices
        const n = Math.round(w2 / unit);
        for (let k = 0; k < n; k++)
          out.push({ x0: r.x + c.x0 + Math.round(k * w2 / n), x1: r.x + c.x0 + Math.round((k + 1) * w2 / n) - 1, split: true });
        continue;
      }
      let prev = 0;
      for (const s of kept.concat(w2)) {
        out.push({ x0: r.x + c.x0 + prev, x1: r.x + c.x0 + s - 1, split: true });
        prev = s;
      }
    }
    out.unit = unit;   // remember one letter's width for the cut limit
    return out;
  }
  // most-frequent colour around a rect — the true background, immune to
  // coloured pixels that would skew a plain average (e.g. green links)
  function dominantColor(x, r, pad) {
    try {
      const d = x.getImageData(
        Math.max(0, r.x - pad), Math.max(0, r.y - pad),
        Math.min(base.width, r.x + r.w + pad) - Math.max(0, r.x - pad),
        Math.min(base.height, r.y + r.h + pad) - Math.max(0, r.y - pad)).data;
      const buckets = {};
      for (let i = 0; i < d.length; i += 16) {
        if (d[i + 3] < 40) continue;
        const k = ((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4);
        const bk = buckets[k] || (buckets[k] = { n: 0, r: 0, g: 0, b: 0 });
        bk.n++; bk.r += d[i]; bk.g += d[i + 1]; bk.b += d[i + 2];
      }
      let best = null;
      for (const k in buckets) if (!best || buckets[k].n > best.n) best = buckets[k];
      return best ? { r: best.r / best.n | 0, g: best.g / best.n | 0, b: best.b / best.n | 0 } : { r: 255, g: 255, b: 255 };
    } catch (e) { return { r: 255, g: 255, b: 255 }; }
  }
  // cut the character next to the CUT CURSOR — Backspace cuts left of it,
  // Delete cuts right of it — wherever the user clicked, cutting starts there.
  // Live scan: each letter is its own ink component (a gap of >2 ink-free
  // columns ends the glyph) — so 'w' cuts whole, 'was' cuts letter by letter,
  // and only genuinely fused glyphs (Bengali joins) split at an ink valley
  function cutChar(b, dir) {
    if (b._cutX === undefined) return;
    const x = base.getContext('2d');
    const ring = b._ring || dominantColor(x, { x: b._eraseL | 0, y: b._eraseY | 0, w: 4, h: 4 }, 1);
    const bgLum = ring.r * .3 + ring.g * .59 + ring.b * .11;
    const y0 = Math.max(0, Math.floor(b._eraseY - 2));
    const y1 = Math.min(base.height, Math.ceil(b._eraseY + b._eraseH + 2));
    const H = y1 - y0, W = base.width;
    let d;
    try { d = x.getImageData(0, y0, W, H).data; } catch (e) { return; }
    const colInk = cx => {
      let n = 0;
      for (let yy = 0; yy < H; yy++) {
        const i = (yy * W + cx) * 4;
        const l = d[i] * .3 + d[i + 1] * .59 + d[i + 2] * .11;
        if (Math.abs(l - bgLum) > 45 && d[i + 3] > 40) n++;
      }
      return n;
    };
    const unit = Math.max(8, b._eraseH * .5);
    // first ink column on the asked side of the cursor; none → other side
    const find = st => {
      const lim = b._cutX + st * unit * 4;
      for (let cx = Math.round(b._cutX) + (st < 0 ? -1 : 0);
           st < 0 ? cx >= Math.max(0, lim) : cx <= Math.min(W - 1, lim); cx += st)
        if (colInk(cx) > 0) return cx;
      return -1;
    };
    let side = dir, edge = find(side);
    if (edge < 0) { side = -dir; edge = find(side); }
    if (edge < 0) { toast('No letters left to cut', 'err'); return; }
    // grow the glyph: ink columns joined by ≤2px hair gaps are one letter
    let l = edge, rr = edge;
    for (let cx = edge - 1, g = 0; cx >= 0 && g <= 2; cx--) colInk(cx) ? (l = cx, g = 0) : g++;
    for (let cx = edge + 1, g = 0; cx < W && g <= 2; cx++) colInk(cx) ? (rr = cx, g = 0) : g++;
    let x0 = l, x1 = rr;
    // a run far wider than a letter = fused glyphs — take ~one letter from
    // the edge nearest the cursor, stopping at the first ink valley
    if (rr - l > unit * 1.3) {
      const st = side < 0 ? -1 : 1, near = side < 0 ? rr : l;
      const span = Math.min(unit * 1.7 | 0, rr - l);
      let peak = 0;
      for (let i = 0; i <= span; i++) peak = Math.max(peak, colInk(near + i * st));
      let bound = near + st * (unit | 0);
      for (let i = unit * .5 | 0; i <= span; i++)
        if (colInk(near + i * st) <= peak * .2) { bound = near + i * st; break; }
      if (side < 0) x0 = bound; else x1 = bound;
    }
    if (!b._erased) { b._erased = true; pushUndo(); }
    x.fillStyle = b._bg || `rgb(${ring.r},${ring.g},${ring.b})`;
    x.fillRect(x0 - 2, b._eraseY - 2, (x1 - x0) + 4, b._eraseH + 4);
    if (side < 0) {
      b._cutX = x0;                       // the caret follows the cut spot
      const tx = b.querySelector('.tb-text');
      if (tx) { tx.style.paddingLeft = Math.max(4, (b._cutX - b._eraseL) * stageScale) + 'px'; growBox(b); }
    }
    render();
  }
  // caret character-position inside a contenteditable (0 = very start)
  function caretOffset(el) {
    const sel = window.getSelection();
    if (!sel.rangeCount) return 0;
    const r = sel.getRangeAt(0);
    if (!el.contains(r.startContainer)) return 0;
    const pre = r.cloneRange();
    pre.selectNodeContents(el);
    pre.setEnd(r.startContainer, r.startOffset);
    return pre.toString().length;
  }
  // a "naked" replace box keeps its area covered when it grows or is dragged —
  // so freshly typed text never overlaps uncovered original text
  function coverUnderBox(b) {
    if (!b.classList || !b.classList.contains('naked') || !base || b._eraseX === undefined) return;
    const left = parseFloat(b.style.left) / stageScale;
    const top = parseFloat(b.style.top) / stageScale;
    const right = left + parseFloat(b.style.width) / stageScale;
    const bottom = top + parseFloat(b.style.height) / stageScale;
    // move-detection uses the BOX's own last position — _eraseY may be a
    // line-band deep inside the box, so it must never be the anchor
    if (Math.abs(left - b._boxL) > 1 || Math.abs(top - b._boxT) > 1) {
      const x = base.getContext('2d');
      const r = { x: left, y: top, w: right - left, h: bottom - top };
      const ring = dominantColor(x, r, 4);
      b._bg = `rgb(${ring.r},${ring.g},${ring.b})`;
      b._ring = ring;
      const bands = lineBands(x, r, ring);
      const lr = bands.length
        ? { x: left, y: bands[0].y0, w: right - left, h: bands[0].y1 - bands[0].y0 }
        : r;
      b._chars = inkChars(lr, ring);
      b._eraseY = lr.y; b._eraseH = lr.h;
      b._eraseL = left; b._eraseR = right; b._eraseX = left; b._cutX = left;
      b._boxL = left; b._boxT = top;
      return;
    }
    // never paint here — growing the box must not erase other lines;
    // just keep the working bounds in sync
    if (right > b._eraseR + 0.5) b._eraseR = right;
  }
  // cover the ORIGINAL text sitting exactly under what was just typed —
  // typing in a replace box behaves like real "typeover"
  function coverTypedArea(b) {
    if (!b.classList || !b.classList.contains('naked')) return;
    const tx = b.querySelector('.tb-text');
    if (!tx) return;
    const cs = getComputedStyle(tx);
    const padL = parseFloat(cs.paddingLeft) || 0;
    const g = coverTypedArea._g || (coverTypedArea._g = document.createElement('canvas').getContext('2d'));
    g.font = cs.font;
    let tw = 0;
    tx.innerText.split('\n').forEach(l => { tw = Math.max(tw, g.measureText(l).width); });
    if (tw < 1) return;
    const x = base.getContext('2d');
    x.fillStyle = b._bg || '#fff';
    const x0 = b._eraseL + padL / stageScale;
    x.fillRect(x0 - 1, b._eraseY - 2, (tw + 10) / stageScale, b._eraseH + 4);
  }
  // copy a patch of the page as a movable image box (clone a word anywhere)
  function cloneArea(r) {
    const c = document.createElement('canvas');
    c.width = r.w | 0; c.height = r.h | 0;
    c.getContext('2d').drawImage(base, r.x, r.y, r.w, r.h, 0, 0, c.width, c.height);
    const b = document.createElement('div');
    b.className = 'imgbox';
    b.style.left = r.x * stageScale + 'px'; b.style.top = r.y * stageScale + 'px';
    b.style.width = r.w * stageScale + 'px'; b.style.height = r.h * stageScale + 'px';
    b.innerHTML = `<div class="tb-drag">▤</div><div class="tb-x">✕</div><img src="${c.toDataURL()}"><div class="tb-rs"></div>`;
    objLayer().appendChild(b);
    wireBox(b);
  }
  function sampleRing(x, r, pad) {
    let R = 0, G = 0, B = 0, n = 0;
    const d = x.getImageData(
      Math.max(0, r.x - pad), Math.max(0, r.y - pad),
      Math.min(base.width - r.x + pad, r.w + pad * 2), Math.min(base.height - r.y + pad, r.h + pad * 2)
    ).data;
    for (let i = 0; i < d.length; i += 4 * 7) { R += d[i]; G += d[i + 1]; B += d[i + 2]; n++; }
    return n ? { r: R / n | 0, g: G / n | 0, b: B / n | 0 } : { r: 255, g: 255, b: 255 };
  }

  /* ---------- stain/spot remover brush ---------- */
  function cleanAt(p, r) {
    const x = base.getContext('2d');
    const ring = sampleRing(x, { x: p.x - r, y: p.y - r, w: r * 2, h: r * 2 }, 5);
    x.save(); x.fillStyle = `rgb(${ring.r},${ring.g},${ring.b})`;
    x.beginPath(); x.arc(p.x, p.y, r, 0, 7); x.fill(); x.restore();
  }

  /* ---------- "make old document look new" ---------- */
  function docEnhance() {
    if (!base) return;
    pushUndo();
    const x = base.getContext('2d');
    const d = x.getImageData(0, 0, base.width, base.height), a = d.data;
    for (let i = 0; i < a.length; i += 4) {
      const lum = (a[i] * .3 + a[i + 1] * .59 + a[i + 2] * .11);
      // levels: push light→white, dark→black  (removes yellowing/stains look)
      const v = lum < 150 ? Math.max(0, lum * .45) : Math.min(255, lum * 1.1 + 38);
      a[i] = a[i + 1] = a[i + 2] = v;
    }
    x.putImageData(d, 0, 0);
    render(); toast('Document enhanced', 'ok');
  }

  /* ---------- movable text box ---------- */
  function makeTbox(e) {
    const d = posD(e), o = opt();
    spawnTbox(d.x, d.y, Math.max(120, o.font * 6), Math.max(34, o.font * 1.5));
  }
  function spawnTbox(dx, dy, dw, dh) {
    const o = opt();
    const b = document.createElement('div');
    b.className = 'tbox';
    b.style.left = dx + 'px'; b.style.top = dy + 'px';
    b.style.width = dw + 'px'; b.style.height = dh + 'px';
    b.innerHTML = `<div class="tb-drag">▤</div><div class="tb-x">✕</div>
      <div class="tb-text" contenteditable="true" style="font:${o.font}px '${o.family}';color:${o.color}"></div>
      <div class="tb-rs"></div><div class="tb-fs"><span class="fsb" data-f="-2">A−</span><span class="fsb" data-f="2">A+</span></div>`;
    objLayer().appendChild(b);
    wireBox(b);
    b.querySelector('.tb-text').focus();
    return b;
  }
  // Replace tool: rect is in image px — place the textbox exactly over it
  function makeTboxAt(r) {
    spawnTbox(r.x * stageScale, r.y * stageScale,
      Math.max(80, r.w * stageScale), Math.max(34, r.h * stageScale));
  }
  function pickImage() {
    // Electron: native dialog (the <input> one hides behind the overlay)
    if (window.electronPickImage) {
      electronPickImage().then(r => { if (r) addImgBox('data:image/png;base64,' + r.data); });
      return;
    }
    const f = $('#filePick');
    f.value = '';
    f.onchange = async () => {
      if (!f.files[0]) return;
      addImgBox(URL.createObjectURL(f.files[0]));
    };
    f.click();
  }
  function addImgBox(url) {
    const b = document.createElement('div');
    b.className = 'imgbox';
    b.style.left = '30px'; b.style.top = '30px';
    b.style.width = '180px'; b.style.height = '140px';
    b.innerHTML = `<div class="tb-drag">▤</div><div class="tb-x">✕</div><img src="${url}"><div class="tb-rs"></div>`;
    objLayer().appendChild(b);
    wireBox(b);
  }
  function wireBox(b) {
    const drag = b.querySelector('.tb-drag'), xx = b.querySelector('.tb-x'), rs = b.querySelector('.tb-rs');
    xx.onclick = () => b.remove();
    const start = (e, mode) => {
      e.preventDefault(); e.stopPropagation();
      const sx = e.clientX, sy = e.clientY, L = b.offsetLeft, T = b.offsetTop, W = b.offsetWidth, H = b.offsetHeight;
      const mv = ev => {
        if (mode === 'move') { b.style.left = L + ev.clientX - sx + 'px'; b.style.top = T + ev.clientY - sy + 'px'; }
        else { b.style.width = Math.max(50, W + ev.clientX - sx) + 'px'; b.style.height = Math.max(28, H + ev.clientY - sy) + 'px'; }
        coverUnderBox(b);
      };
      const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
      window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
    };
    drag.addEventListener('mousedown', e => start(e, 'move'));
    rs.addEventListener('mousedown', e => start(e, 'size'));
    const tx = b.querySelector('.tb-text');
    if (tx) {
      tx.addEventListener('focus', () => selectBox(b));
      tx.addEventListener('mousedown', e => {
        e.stopPropagation();
        // in a replace box the click POINT becomes the cut cursor — and the
        // clicked LINE is re-detected, so even a page-wide box works: the
        // font size/colour of that line is picked up automatically
        if (b.classList.contains('naked') && b._cutX !== undefined) {
          const tr = tx.getBoundingClientRect();
          const clickX = b._boxL + (e.clientX - tr.left) / stageScale;
          const clickY = b._boxT + (e.clientY - tr.top) / stageScale;
          const x = base.getContext('2d');
          const band = lineBandAt(x, { x: b._eraseL, y: b._boxT, w: b._eraseR - b._eraseL, h: parseFloat(b.style.height) / stageScale }, b._ring || dominantColor(x, { x: b._eraseL, y: b._boxT, w: 4, h: 4 }, 1), clickY);
          if (band) {
            const lr = { x: b._eraseL, y: band.y0, w: b._eraseR - b._eraseL, h: band.y1 - band.y0 };
            const ring = dominantColor(x, lr, 2);
            b._bg = `rgb(${ring.r},${ring.g},${ring.b})`;
            b._ring = ring;
            b._chars = inkChars(lr, ring);
            b._eraseY = band.y0; b._eraseH = band.y1 - band.y0;
            if (!tx.innerText.trim()) {
              tx.style.color = darkestInRect(lr);                        // that line's ink
              matchLineFont(tx, lr.h, ring, lr);
            }
          }
          b._cutX = clickX;
          if (!tx.innerText.trim()) {
            tx.style.paddingLeft = Math.max(4, e.clientX - tr.left) + 'px';
            // put the typed baseline on the clicked line's own baseline —
            // seating the glyph TOP there makes the text ride too high
            if (band) seatOnBaseline(tx, band, b._boxT);
            else tx.style.paddingTop = Math.max(0, e.clientY - tr.top) + 'px';
            growBox(b);
          }
        }
      });
      // grow the box to fit every line typed — nothing gets clipped;
      // in a replace box the original letters under new text fade out too
      tx.addEventListener('input', () => { growBox(b); coverTypedArea(b); });
      // replace-box: Backspace at the start cuts the letter left of the cut
      // cursor; Delete at the end cuts the letter right of it — elsewhere the
      // keys edit the typed text normally
      tx.addEventListener('keydown', e => {
        if (!b.classList.contains('naked')) return;
        if (e.key === 'Backspace' && caretOffset(tx) === 0) { e.preventDefault(); cutChar(b, -1); }
        else if (e.key === 'Delete' && caretOffset(tx) >= tx.innerText.length) { e.preventDefault(); cutChar(b, 1); }
      });
      // hover → floating chip shows the font under the cursor
      let fsTip = null;
      tx.addEventListener('mousemove', e => {
        const rr = document.caretRangeFromPoint && document.caretRangeFromPoint(e.clientX, e.clientY);
        if (!rr) return;
        const el = rr.startContainer.nodeType === 3 ? rr.startContainer.parentElement : rr.startContainer;
        if (!el || !tx.contains(el)) return;
        const cs = getComputedStyle(el);
        if (!fsTip) { fsTip = document.createElement('div'); fsTip.className = 'fs-tip'; document.body.appendChild(fsTip); }
        fsTip.textContent = cs.fontFamily.replace(/["']/g, '').split(',')[0] + ' · ' + Math.round(parseFloat(cs.fontSize)) + 'px';
        fsTip.style.left = (e.clientX + 14) + 'px';
        fsTip.style.top = (e.clientY - 28) + 'px';
        fsTip.style.display = 'block';
      });
      tx.addEventListener('mouseleave', () => { if (fsTip) fsTip.style.display = 'none'; });
      // A− / A+ chips resize the selected text (or the whole box)
      b.querySelectorAll('.fsb').forEach(ch => ch.addEventListener('mousedown', e => {
        e.preventDefault(); e.stopPropagation();
        selectBox(b);
        bumpFont(tx, +ch.dataset.f);
      }));
      // double-click a committed text → the box comes back for editing/moving
      b.addEventListener('dblclick', e => {
        if (!b.classList.contains('flat')) return;
        b.classList.remove('flat');
        tx.contentEditable = 'true';
        selectBox(b); tx.focus();
        e.stopPropagation();
      });
    } else {
      // images: drag ANYWHERE on the picture to move it (not just the handle)
      b.addEventListener('mousedown', e => {
        if (b.classList.contains('flat')) return;
        if (e.target.closest('.tb-x,.tb-rs,.tb-drag,.tb-fs')) return;
        e.preventDefault(); e.stopPropagation();
        selectBox(b);
        const sx = e.clientX, sy = e.clientY, L = b.offsetLeft, T = b.offsetTop;
        const mv = ev => { b.style.left = L + ev.clientX - sx + 'px'; b.style.top = T + ev.clientY - sy + 'px'; };
        const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
        window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
      });
      // double-click a committed image → handles come back for moving/deleting
      b.addEventListener('dblclick', e => {
        if (!b.classList.contains('flat')) return;
        b.classList.remove('flat');
        selectBox(b);
        e.stopPropagation();
      });
    }
  }
  let selBox = null;
  // grow/shrink font: inside a text selection → that part only, else whole box
  function bumpFont(tx, d) {
    const sel = window.getSelection();
    const r = sel.rangeCount ? sel.getRangeAt(0) : null;
    const inside = r && !r.collapsed && tx.contains(r.commonAncestorContainer);
    const anchor = inside ? (r.startContainer.nodeType === 3 ? r.startContainer.parentElement : r.startContainer) : tx;
    const cur = parseFloat(getComputedStyle(anchor).fontSize) || 22;
    const nv = Math.min(120, Math.max(8, cur + d));
    if (inside && styleRange(r, 'fontSize', nv + 'px')) { /* selection restyled */ }
    else {
      tx.style.fontSize = nv + 'px';
      // spans inside keep their own size — nudge them by the same amount
      tx.querySelectorAll('*').forEach(el => {
        if (el.style.fontSize) {
          const f = parseFloat(getComputedStyle(el).fontSize);
          el.style.fontSize = Math.min(120, Math.max(8, f + d)) + 'px';
        }
      });
    }
    $('#eoFont').value = Math.round(nv); $('#eoFontV').textContent = Math.round(nv);
    growBox(selBox);
  }
  function growBox(b) {
    const tx = b.querySelector('.tb-text');
    if (!tx) return;
    const maxW = objLayer().clientWidth * .9;
    // measure the real width of the longest line so the box hugs the text —
    // never balloons wider than what is actually written
    const g = growBox._g || (growBox._g = document.createElement('canvas').getContext('2d'));
    const cs = getComputedStyle(tx);
    g.font = cs.font;
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    let need = 40;
    tx.innerText.split('\n').forEach(l => { need = Math.max(need, g.measureText(l).width + padX + 30); });
    // a replace box never shrinks — typed text must keep running rightward
    if (b.classList.contains('naked')) need = Math.max(need, b.offsetWidth);
    b.style.width = Math.min(need, maxW) + 'px';
    // tx is height:100% of the box, so scrollHeight would return the box's own
    // height, not the text's — auto-size it first to get real content height
    tx.style.height = 'auto';
    const th = tx.scrollHeight;
    tx.style.height = '';
    b.style.height = Math.max(34, th + 10) + 'px';
    tx.scrollTop = 0; // keep the first line visible
    coverUnderBox(b); // a replace box keeps covering whatever it grows over
  }
  function selectBox(b) {
    selBox = b;
    $$('.tbox,.imgbox').forEach(x => x.style.zIndex = x === b ? 5 : 1);
  }
  // option bar applies to the active textbox — or just the selected text
  // inside it, so one line can mix several fonts/sizes/colors
  function applyOptsToBox(prop) {
    if (!selBox || !selBox.isConnected) return;
    const tx = selBox.querySelector('.tb-text');
    if (!tx) return;
    const vals = {
      fontSize: $('#eoFont').value + 'px',
      fontFamily: "'" + $('#eoFontFamily').value + "'",
      color: $('#eoColor').value
    };
    const props = prop ? [prop] : Object.keys(vals);
    const sel = window.getSelection();
    const r = sel.rangeCount ? sel.getRangeAt(0) : null;
    const inside = r && !r.collapsed && tx.contains(r.commonAncestorContainer);
    for (const p of props) {
      if (inside && styleRange(r, p, vals[p])) continue;
      tx.style[p] = vals[p];
    }
    growBox(selBox);
  }
  function styleRange(range, prop, val) {
    try {
      const span = document.createElement('span');
      span.style[prop] = val;
      range.surroundContents(span);
      // keep the styled text selected so repeated clicks keep working
      window.getSelection().selectAllChildren(span);
      return true;
    } catch (e) {
      try {
        const frag = range.extractContents();
        const span = document.createElement('span');
        span.style[prop] = val;
        span.appendChild(frag);
        range.insertNode(span);
        window.getSelection().selectAllChildren(span);
        return true;
      } catch (e2) { return false; }
    }
  }

  /* ---------- composite DOM objects onto an offscreen canvas ---------- */
  async function bakeOut() {
    render(); // flatten ops onto visible canvas first
    const c = cv();
    const cr = c.getBoundingClientRect();
    // bake text/image boxes onto an OFFSCREEN copy — drawing them on the visible
    // canvas made every label appear twice (once baked, once as the live DOM box)
    const out = document.createElement('canvas');
    out.width = c.width; out.height = c.height;
    const x = out.getContext('2d');
    x.drawImage(c, 0, 0);
    // textboxes — mixed fonts/colors inside one box are baked run by run.
    // Bake where the TEXT actually sits: the .tb-text rect + its padding —
    // replace boxes position their typing via paddingLeft/paddingTop, so
    // ignoring it bakes the words at the box corner instead of the cut spot
    for (const b of $$('.tbox')) {
      const tx = b.querySelector('.tb-text');
      if (!tx || !tx.innerText.trim()) continue;
      const tr = tx.getBoundingClientRect(), cs = getComputedStyle(tx);
      const padL = parseFloat(cs.paddingLeft) || 0, padT = parseFloat(cs.paddingTop) || 0,
        padR = parseFloat(cs.paddingRight) || 0;
      const px = (tr.left - cr.left + padL) / stageScale, py = (tr.top - cr.top + padT) / stageScale;
      x.save();
      x.textBaseline = 'top';
      drawTxRuns(x, tx, px, py, (tr.width - padL - padR) / stageScale, 1 / stageScale);
      x.restore();
    }
    // image boxes
    for (const b of $$('.imgbox')) {
      const img = b.querySelector('img'), r = b.getBoundingClientRect();
      await new Promise(res => { if (img.complete) res(); else { img.onload = res; img.onerror = res; } });
      try { x.drawImage(img, (r.left - cr.left) / stageScale, (r.top - cr.top) / stageScale, r.width / stageScale, r.height / stageScale); } catch (e) {}
    }
    return out;
  }

  /* ---------- bake DOM objects into canvas & save ---------- */
  async function finishSave(copyOnly) {
    const out = await bakeOut();
    const blob = await new Promise(r => out.toBlob(r, 'image/png'));
    const name = 'snip-' + stamp() + '.png';
    if (copyOnly) { (await copyImageToClipboard(blob)) ? toast('Copied to clipboard', 'ok') : toast('Copy failed', 'err'); }
    else {
      if (await saveBlob(blob, name)) {
        await copyImageToClipboard(blob);
        toast('Saved: ' + name + (window._saveDir ? ' → ' + window._saveDir : '') + ' (also copied)', 'ok');
        closeEditor();
      } else toast('Save canceled', 'err');
    }
  }

  /* ---------- print the snip on any paper size ----------
   * Prints through the real system dialog: a #printSheet div holds only the
   * finished image, and an injected @page rule sets the chosen paper size so
   * the printer gets an exact A4/Letter/etc page — not the editor UI. */
  const PAPER = [
    ['A4', 210, 297], ['A3', 297, 420], ['A5', 148, 210], ['A6', 105, 148],
    ['B4', 250, 353], ['B5', 176, 250],
    ['Letter', 215.9, 279.4], ['Legal', 215.9, 355.6], ['Ledger / Tabloid', 279.4, 431.8],
    ['Executive', 184.2, 266.7],
    ['Photo 4 x 6 in', 101.6, 152.4], ['Photo 5 x 7 in', 127, 177.8],
    ['Envelope DL', 110, 220], ['Envelope C5', 162, 229]
  ];
  function printSnip() {
    let m = document.getElementById('printMenu');
    if (m) { m.remove(); return; }
    m = document.createElement('div');
    m.id = 'printMenu';
    m.style.cssText = 'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:99999;background:#111827;color:#e5e7eb;' +
      'border:1px solid #374151;border-radius:10px;padding:16px;font:13px system-ui,sans-serif;' +
      'box-shadow:0 8px 30px rgba(0,0,0,.55);display:flex;flex-direction:column;' +
      'width:' + Math.min(760, innerWidth * 0.94, innerHeight - 16) + 'px;height:' + Math.min(760, innerWidth * 0.94, innerHeight - 16) + 'px'; // square — same height & width
    const opts = PAPER.map((p, i) => `<option value="${i}">${p[0]}  (${p[1]} x ${p[2]} mm)</option>`).join('');
    // margin stepper rows: [side, css-left] â€” value shown in mm, +/- 1mm steps
    const sides = [['t', 'Top'], ['r', 'Right'], ['b', 'Bottom'], ['l', 'Left']];
    const mg = { t: 10, r: 10, b: 10, l: 10 }; // default 10mm all around
    m.innerHTML =
      '<div style="font-weight:600;margin-bottom:10px">Print snip</div>' +
      '<div style="flex:1;min-height:0;display:flex;gap:16px;align-items:stretch">' +
      // live paper preview: outer box = paper, inner dashed box = printable area,
      // image sits inside it exactly as it will on the page
      '<div id="prScroll" style="flex:1;min-width:0;overflow:auto;background:#0b1220;border:1px solid #374151;border-radius:8px;padding:14px">' +
      '<div id="prPrev" style="position:relative;margin:0 auto;background:#fff;border:1px solid #4b5563;' +
      'box-shadow:0 1px 4px rgba(0,0,0,.4);overflow:hidden">' +
      '<div id="prPrevIn" style="position:absolute;outline:1px dashed #94a3b8;overflow:hidden;display:flex;align-items:center;justify-content:center">' +
      '<img id="prPrevImg" alt="" style="width:100%;height:100%;object-fit:contain;display:block"></div></div></div>' +
      '<div style="width:250px;flex:none;overflow:auto">' +
      '<label style="display:block;margin-bottom:4px;color:#9ca3af">Paper size</label>' +
      `<select id="prSize" style="width:100%;margin-bottom:8px;padding:6px;background:#1f2937;color:#e5e7eb;border:1px solid #4b5563;border-radius:6px">${opts}</select>` +
      '<label style="display:block;margin-bottom:4px;color:#9ca3af">Orientation</label>' +
      '<select id="prOrient" style="width:100%;margin-bottom:10px;padding:6px;background:#1f2937;color:#e5e7eb;border:1px solid #4b5563;border-radius:6px">' +
      '<option value="p">Portrait</option><option value="l">Landscape</option></select>' +
      '<div id="prDims" style="color:#9ca3af;font-size:11px;margin:0 0 8px"></div>' +
      '<div style="color:#9ca3af;margin-bottom:6px">Margins (mm)</div>' +
      '<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px 10px;margin-bottom:12px">' +
      sides.map(([k, n]) =>
        `<div style="display:flex;align-items:center;gap:4px">` +
        `<span style="width:42px;color:#9ca3af">${n}</span>` +
        `<button data-mg="${k}" data-d="-1" style="width:22px;padding:2px 0;background:#374151;color:#e5e7eb;border:0;border-radius:4px;cursor:pointer">-</button>` +
        `<b id="mgV_${k}" style="width:22px;text-align:center">10</b>` +
        `<button data-mg="${k}" data-d="1" style="width:22px;padding:2px 0;background:#374151;color:#e5e7eb;border:0;border-radius:4px;cursor:pointer">+</button></div>`).join('') +
      '</div>' +
      '<div style="display:flex;gap:8px">' +
      '<button id="prGo" style="flex:1;padding:7px;background:#2563eb;color:#fff;border:0;border-radius:6px;cursor:pointer;font-weight:600">Print</button>' +
      '<button id="prNo" style="flex:1;padding:7px;background:#374151;color:#e5e7eb;border:0;border-radius:6px;cursor:pointer">Cancel</button></div>' +
      '</div></div>';
    document.body.appendChild(m);
    const sel = () => [+m.querySelector('#prSize').value, m.querySelector('#prOrient').value === 'l'];
    const pv = m.querySelector('#prPrev'), pin = m.querySelector('#prPrevIn'), sc = m.querySelector('#prScroll');
    let K = 1;
    const cur = () => {
      const [i, land] = sel(), p = PAPER[i];
      return { w: land ? p[2] : p[1], h: land ? p[1] : p[2] };
    };
    // paper px scale + inner printable box, all in true proportions
    const layoutPaper = () => {
      const d = cur();
      pv.style.width = Math.round(d.w * K) + 'px';
      pv.style.height = Math.round(d.h * K) + 'px';
      pin.style.left = Math.round(mg.l * K) + 'px';
      pin.style.top = Math.round(mg.t * K) + 'px';
      pin.style.width = Math.max(4, Math.round((d.w - mg.l - mg.r) * K)) + 'px';
      pin.style.height = Math.max(4, Math.round((d.h - mg.t - mg.b) * K)) + 'px';
      const dims = m.querySelector('#prDims');
      if (dims) dims.textContent = Math.round(d.w) + ' x ' + Math.round(d.h) + ' mm';
    };
    const fit = () => {
      const d = cur();
      K = Math.min((sc.clientWidth - 32) / d.w, (sc.clientHeight - 32) / d.h); // fit the paper in view, no scrollbars
      layoutPaper();
    };
    m.querySelector('#prSize').onchange = fit;
    m.querySelector('#prOrient').onchange = fit;
    m.querySelector('#prNo').onclick = () => m.remove();
    m.querySelectorAll('[data-mg]').forEach(b => b.onclick = () => {
      const k = b.dataset.mg;
      mg[k] = Math.max(0, Math.min(60, mg[k] + (+b.dataset.d)));
      m.querySelector('#mgV_' + k).textContent = mg[k];
      fit();
    });
    fit();
    // bake once â€” the same image feeds both the preview and the real print
    const bakeP = bakeOut();
    bakeP.then(out => {
      if (!document.body.contains(m)) return;
      if (out.width > out.height) { m.querySelector('#prOrient').value = 'l'; fit(); }
      m.querySelector('#prPrevImg').src = out.toDataURL('image/png');
    });
    m.querySelector('#prGo').onclick = async () => {
      const d = cur();
      m.remove();
      const w = d.w, h = d.h;
      const out = await bakeP;
      const st = document.createElement('style');
      st.textContent = `@page{size:${w}mm ${h}mm;margin:${mg.t}mm ${mg.r}mm ${mg.b}mm ${mg.l}mm}` +
        '@media print{body>*:not(#printSheet){display:none!important}#printSheet{display:flex!important;position:fixed;inset:0;align-items:center;justify-content:center;overflow:hidden}' +
        '#printSheet img{width:100%;height:100%;object-fit:contain}}';
      document.head.appendChild(st);
      const holder = document.createElement('div');
      holder.id = 'printSheet';
      holder.style.display = 'none';
      const img = document.createElement('img');
      holder.appendChild(img);
      document.body.appendChild(holder);
      const done = () => { st.remove(); holder.remove(); window.onafterprint = null; };
      window.onafterprint = done;
      img.onload = () => { window.print(); setTimeout(done, 60000); };
      img.src = out.toDataURL('image/png');
      if (img.complete) img.onload();
    };
  }
  function wrapText(x, text, px, py, maxW, lh) {
    const words = text.split(/\n|\s/).filter(Boolean);
    let line = '', yy = py;
    for (const w of words) {
      const t = line ? line + ' ' + w : w;
      if (x.measureText(t).width > maxW && line) { x.fillText(line, px, yy); line = w; yy += lh; }
      else line = t;
    }
    if (line) x.fillText(line, px, yy);
  }

  /* mixed-style text → canvas: walk the box's nodes into styled runs,
     then lay out word-by-word honoring each run's own font/size/color */
  function txRuns(tx) {
    const runs = [];
    const root = getComputedStyle(tx);
    const base = { size: parseFloat(root.fontSize), family: root.fontFamily, color: root.color };
    const walk = (node, st) => {
      if (node.nodeType === 3) { if (node.data) runs.push({ text: node.data, st }); return; }
      if (node.nodeType !== 1) return;
      const cs = getComputedStyle(node);
      const nst = { size: parseFloat(cs.fontSize), family: cs.fontFamily, color: cs.color };
      if (/^(DIV|P|LI)$/.test(node.tagName) && runs.length && !/\n$/.test(runs[runs.length - 1].text))
        runs.push({ text: '\n', st: nst });
      node.childNodes.forEach(c => walk(c, nst));
      if (node.tagName === 'BR') runs.push({ text: '\n', st: nst });
    };
    tx.childNodes.forEach(c => walk(c, base));
    return runs;
  }
  function drawTxRuns(x, tx, px, py, maxW, k) {
    let cx = px, cy = py, lh = 0;
    const nl = () => { cx = px; cy += Math.max(lh, 8 * k); lh = 0; };
    for (const r of txRuns(tx)) {
      const size = r.st.size * k;
      x.font = `${size}px ${r.st.family}`;
      x.fillStyle = r.st.color;
      const segs = r.text.split('\n');
      segs.forEach((seg, i) => {
        if (i > 0) nl();
        for (const w of seg.split(/(\s+)/)) {
          if (!w) continue;
          const ww = x.measureText(w).width;
          if (!/^\s+$/.test(w) && cx + ww > px + maxW && cx > px) nl();
          lh = Math.max(lh, size * 1.25);
          x.fillText(w, cx, cy); cx += ww;
        }
      });
    }
  }

  /* ---------- tool switching ---------- */
  function setTool(t) {
    if (t !== 'select') selOp = null;
    tool = t;
    $$('#editBar [data-et]').forEach(b => b.classList.toggle('on', b.dataset.et === t));
    const RED_X = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="26" height="26"><path d="M13 1v24M1 13h24" stroke="#ff0000" stroke-width="1"/></svg>')}") 13 13, crosshair`;
    cv().style.cursor = t === 'select' ? 'default' : (t === 'edit' ? RED_X : 'crosshair');
    render();
  }

  /* ---------- wiring ---------- */
  document.addEventListener('DOMContentLoaded', () => {
    const fam = $('#eoFontFamily');
    fam.innerHTML = FONTS.map(f => `<option value="${f}">${f}</option>`).join('');
    $$('#editBar [data-et]').forEach(b => b.onclick = () => {
      // 🖼 opens the picker right away — no extra canvas click needed
      if (b.dataset.et === 'image') { pickImage(); return; }
      setTool(b.dataset.et);
    });
    $('#ebSave').onclick = () => finishSave(false);
    $('#ebCopy').onclick = () => finishSave(true);
    $('#ebPrint').onclick = printSnip;
    if ($('#ebMoreBtn')) $('#ebMoreBtn').onclick = () => $('#ebMore').classList.toggle('hidden');
    $('#ebCancel').onclick = closeEditor;
    // — hides the overlay (desktop mode) or closes the stage (browser)
    $('#ebMin').onclick = () => { EM.on ? EM.mode('widget') : closeEditor(); };
    $('#ebUndo').onclick = undo; $('#ebRedo').onclick = redo;
    $('#ebClear').onclick = () => { if (!ops.length) return; pushUndo(); ops = []; render(); toast('All marks removed', 'ok'); };
    $('#ebDocNew').onclick = docEnhance;
    $('#eoThick').oninput = e => { $('#eoThickV').textContent = e.target.value; applyOptsToBox(); restyleOp(); };
    $('#eoFont').oninput = e => { $('#eoFontV').textContent = e.target.value; applyOptsToBox('fontSize'); restyleOp(); };
    $('#eoFontFamily').onchange = () => { applyOptsToBox('fontFamily'); restyleOp(); };
    $('#eoColor').oninput = function () { $('#eoColor2').value = this.value; applyOptsToBox('color'); restyleOp(); };
    $('#eoColor2').oninput = function () { $('#eoColor').value = this.value; applyOptsToBox('color'); restyleOp(); };
    $('#eoFillOn').onclick = function () {
      fillOn = !fillOn;
      this.textContent = fillOn ? '◼ Fill: on' : '◼ Fill: off';
    };
    document.addEventListener('keydown', e => {
      if ($('#editStage').classList.contains('hidden')) return;
      if (e.ctrlKey && e.code === 'KeyZ' && !e.shiftKey) { undo(); e.preventDefault(); }
      if (e.ctrlKey && (e.code === 'KeyY' || (e.shiftKey && e.code === 'KeyZ'))) { redo(); e.preventDefault(); }
      if (e.ctrlKey && (e.key === '=' || e.key === '+')) { zoomBy(1.15); e.preventDefault(); }
      if (e.ctrlKey && e.key === '-') { zoomBy(1 / 1.15); e.preventDefault(); }
      if (e.ctrlKey && e.key === '0') { zoomBy(fitScale / stageScale); e.preventDefault(); }
      if (e.key === 'Delete' && selOp && !e.target.isContentEditable) {
        pushUndo(); ops = ops.filter(o => o !== selOp); selOp = null; render(); e.preventDefault();
      }
      if (selBox && selBox.isConnected && selBox.classList && selBox.classList.contains('naked') && !e.target.isContentEditable) {
        if (e.key === 'Backspace') { cutChar(selBox, -1); e.preventDefault(); }
        if (e.key === 'Delete') { cutChar(selBox, 1); e.preventDefault(); }
      }
      if (e.key === 'Escape' && !e.target.isContentEditable) closeEditor();
    });
    $('#objLayer').addEventListener('mousedown', () => { selBox = null; });
  });

  window.Snip = { go, openEditor };
})();
