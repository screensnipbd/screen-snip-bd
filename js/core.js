/* ============ core.js — shared helpers ============ */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
window.SNIP = { on(e, f) { (this._l = this._l || {})[e] = (this._l[e] || []).concat(f); }, emit(e, ...a) { (this._l && this._l[e] || []).forEach(f => { try { f(...a); } catch (x) { console.error(x); } }); } };

/* surface real errors (and log them to electron/debug.log in desktop mode) */
window.addEventListener('error', e => {
  const m = (e.message || 'error') + ' @ ' + (e.filename || '').split('/').pop() + ':' + e.lineno;
  window.electronLog && window.electronLog(m);
  if (!/ResizeObserver|Script error/.test(e.message || '')) toast('Error: ' + m, 'err');
});
window.addEventListener('unhandledrejection', e => {
  const m = 'rejection: ' + (e.reason && (e.reason.message || e.reason));
  window.electronLog && window.electronLog(m);
  toast('Error: ' + m, 'err');
});

function toast(msg, type) {
  // while recording, toasts on the overlay would be captured into the video —
  // show them on the capture-protected widget window instead
  if (window.EM && EM.overlay && window.Rec && Rec.state() !== 'idle') {
    if (window.electronRecStatus) electronRecStatus({ toast: msg });
    return;
  }
  const t = document.createElement('div');
  t.className = 'toast ' + (type || '');
  t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => { t.style.opacity = 0; t.style.transition = '.3s'; setTimeout(() => t.remove(), 350); }, 3600);
}

function modal(title, bodyHTML, buttons) {
  const m = $('#modal');
  $('#mTitle').textContent = title;
  $('#mBody').innerHTML = bodyHTML;
  const foot = $('#mFoot'); foot.innerHTML = '';
  const api = { close() { m.classList.add('hidden'); }, el: $('#mBody') };
  (buttons || [['Close', null]]).forEach(([label, fn, cls]) => {
    const b = document.createElement('button');
    b.className = cls || ''; b.textContent = label;
    b.onclick = () => { if (fn) fn(api); else api.close(); };
    foot.appendChild(b);
  });
  m.classList.remove('hidden');
  return api;
}
function ask(title, val, cb) {
  const a = modal(title, `<input type="text" id="mpV" value="">`, [['Cancel', null], ['OK', x => { x.close(); cb(x.el.querySelector('#mpV').value); }, 'primary']]);
  const i = a.el.querySelector('#mpV'); i.value = val || '';
  setTimeout(() => i.focus(), 30);
}

function countdown(sec) {
  return new Promise(res => {
    if (!sec) return res();
    const ov = $('#countdown'), num = $('#countNum');
    ov.classList.remove('hidden');
    let n = sec; num.textContent = n;
    const iv = setInterval(() => {
      if (--n <= 0) { clearInterval(iv); ov.classList.add('hidden'); res(); }
      else num.textContent = n;
    }, 1000);
  });
}

function blobToImage(blob) {
  return new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => { URL.revokeObjectURL(i.src); res(i); };
    i.onerror = rej;
    i.src = URL.createObjectURL(blob);
  });
}
async function saveBlob(blob, name) {
  if (window.electronSaveFile) {
    const r = await window.electronSaveFile(name, await blob.arrayBuffer());
    if (r && r.saved && r.path) window._saveDir = r.path.replace(/[\\/][^\\/]+$/, '');
    return !!(r && r.saved);
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  return true;
}
async function copyImageToClipboard(blob) {
  try {
    let b = blob;
    if (b.type !== 'image/png') {
      const img = await blobToImage(b), c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      c.getContext('2d').drawImage(img, 0, 0);
      b = await new Promise(r => c.toBlob(r, 'image/png'));
    }
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': b })]);
    return true;
  } catch (e) { return false; }
}
const fmtTime = s => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), ss = s % 60;
  return (h ? h + ':' : '') + String(m).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
};
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

/* screen capture helpers */
async function getScreen(withAudio) {
  return navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 60 } }, audio: !!withAudio,
    selfBrowserSurface: 'exclude', surfaceSwitching: 'exclude', systemAudio: 'include'
  });
}
function streamToVideo(stream) {
  return new Promise((res, rej) => {
    const v = document.createElement('video');
    v.muted = true; v.srcObject = stream; v.playsInline = true;
    v.onloadedmetadata = () => v.play().then(() => res(v)).catch(rej);
    setTimeout(() => rej(new Error('capture timeout')), 9000);
  });
}
async function grabFrame(video) {
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  const c = document.createElement('canvas');
  c.width = video.videoWidth; c.height = video.videoHeight;
  c.getContext('2d').drawImage(video, 0, 0);
  return c;
}

/* full English font list for the text tool — pick visually to match the document's font */
const FONTS = [
  // everyday sans
  'Segoe UI', 'Segoe UI Light', 'Segoe UI Semibold', 'Arial', 'Arial Black', 'Arial Narrow',
  'Helvetica', 'Verdana', 'Tahoma', 'Trebuchet MS', 'Calibri', 'Candara', 'Corbel',
  'Century Gothic', 'Franklin Gothic Medium', 'Franklin Gothic Book', 'Lucida Sans',
  'Lucida Sans Unicode', 'MS Sans Serif', 'Geneva', 'Optima',
  // serif / document
  'Times New Roman', 'Georgia', 'Garamond', 'Palatino Linotype', 'Book Antiqua',
  'Bookman Old Style', 'Cambria', 'Constantia', 'Century', 'Century Schoolbook',
  'MS Serif', 'Rockwell', 'Copperplate Gothic Bold', 'Copperplate Gothic Light',
  // monospace
  'Courier New', 'Consolas', 'Lucida Console', 'Monaco', 'OCR A Extended', 'Cascadia Mono',
  // display / handwriting / fun
  'Impact', 'Haettenschweiler', 'Agency FB', 'Algerian', 'Broadway', 'Playbill',
  'Showcard Gothic', 'Stencil', 'Magneto', 'Jokerman', 'Ravie', 'Snap ITC', 'Forte',
  'Comic Sans MS', 'Brush Script MT', 'Freestyle Script', 'Viner Hand ITC',
  'Kristen ITC', 'Matura MT Script Capitals', 'Old English Text MT', 'Colonna MT',
  'Wide Latin', 'Elephant', 'Engravers MT', 'Cooper Black', 'Papyrus', 'Chiller',
  'cursive', 'fantasy', 'monospace', 'sans-serif', 'serif'
];
