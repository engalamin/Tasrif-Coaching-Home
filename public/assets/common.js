/* Shared helpers: API calls, session handling, idle logout. No secrets live in the browser. */
(function () {
  const TCH = window.TCH = {};
  TCH.api = async function (action, data) {
    let r;
    try {
      r = await fetch('/api', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-TCH': '1' }, body: JSON.stringify(Object.assign({ action: action }, data || {})) });
    } catch (e) { const er = new Error('No internet connection'); er.network = true; throw er; }
    let j = {}; try { j = await r.json(); } catch (e) {}
    if (r.status === 401 && action !== 'login' && action !== 'me') { location.href = '/?expired=1'; const er = new Error('Session expired'); er.status = 401; throw er; }
    if (!r.ok) { const er = new Error(j.error || ('Error ' + r.status)); er.status = r.status; er.data = j; throw er; }
    return j;
  };
  TCH.logout = async function () { try { await TCH.api('logout'); } catch (e) {} location.href = '/'; };
  TCH.esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  TCH.ui = function () { try { return JSON.parse(localStorage.getItem('tch_ui') || '{}') || {}; } catch (e) { return {}; } };
  TCH.setUi = function (patch) { try { localStorage.setItem('tch_ui', JSON.stringify(Object.assign(TCH.ui(), patch))); } catch (e) {} };
  // Prepare an upload: images are shrunk to JPEG (max 1600px), PDFs pass through. Max 3 MB.
  TCH.prepFile = function (file) {
    return new Promise(function (res, rej) {
      var MAX = 3000000, r = new FileReader();
      if (file.type === 'application/pdf') {
        if (file.size > MAX) return rej(new Error('PDF is larger than 3 MB'));
        r.onload = function () { res({ name: file.name, d: String(r.result).split(',')[1] }); };
        r.onerror = function () { rej(new Error('Cannot read the file')); };
        return r.readAsDataURL(file);
      }
      if (!/^image\//.test(file.type)) return rej(new Error('Only images (JPG/PNG) or PDF files are allowed'));
      r.onload = function () {
        var img = new Image();
        img.onload = function () {
          var sc = Math.min(1, 1600 / Math.max(img.width, img.height)), w = Math.round(img.width * sc), h = Math.round(img.height * sc);
          var c = document.createElement('canvas'); c.width = w; c.height = h;
          var x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, w, h); x.drawImage(img, 0, 0, w, h);
          var d = c.toDataURL('image/jpeg', 0.82).split(',')[1];
          if (d.length * 0.75 > MAX) return rej(new Error('Image is too large'));
          res({ name: file.name.replace(/\.[^.]+$/, '') + '.jpg', d: d });
        };
        img.onerror = function () { rej(new Error('Cannot read this image. Please use JPG or PNG.')); };
        img.src = r.result;
      };
      r.onerror = function () { rej(new Error('Cannot read the file')); };
      r.readAsDataURL(file);
    });
  };
  // Auto sign-out after 30 minutes without activity (shared computers)
  TCH.idleLogout = function (mins) {
    let last = Date.now();
    ['click', 'keydown', 'touchstart', 'mousemove', 'scroll'].forEach(function (ev) { window.addEventListener(ev, function () { last = Date.now(); }, { passive: true }); });
    setInterval(function () { if (Date.now() - last > (mins || 30) * 60000) TCH.logout(); }, 20000);
  };
})();
