/* HostPanel file manager (1.1.8). Plain ES6, no dependencies. Every piece of text from the server or a file name is
   put in the page with textContent, never as HTML. Works with mouse, keyboard and touch (long-press = context menu). */
(function () {
  'use strict';
  var root = document.getElementById('fm');
  if (!root) return;
  var SITE = root.dataset.site, CSRF = root.dataset.csrf, MANAGE = root.dataset.manage;
  var coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  var ARCH = /\.(zip|tar|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz)$/i;
  var IMG = /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i;
  var TEXTX = /\.(txt|md|json|js|mjs|css|scss|html?|xml|svg|php|py|rb|sh|conf|ini|env|htaccess|yml|yaml|log|csv|sql|ts|vue|twig|blade|lock|toml|htpasswd|gitignore)$/i;

  // ---------- tiny helpers ----------
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c === null || c === undefined || c === false) continue;
      el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return el;
  }
  var join = function (dir, name) { return (dir === '/' ? '' : dir.replace(/\/+$/, '')) + '/' + name; };
  var parentOf = function (p) { var i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); };
  var baseOf = function (p) { return p.slice(p.lastIndexOf('/') + 1); };
  function fmtSize(n) { if (n < 1024) return n + ' B'; var u = ['KB', 'MB', 'GB', 'TB'], i = -1; do { n /= 1024; i++; } while (n >= 1024 && i < 3); return n.toFixed(n < 10 ? 1 : 0) + ' ' + u[i]; }
  function fmtDate(t) { if (!t) return ''; var d = new Date(t * 1000); return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }); }
  function store(k, v) { try { if (v === undefined) return window.localStorage.getItem('fm2.' + k); window.localStorage.setItem('fm2.' + k, v); } catch (e) { return null; } }
  function sess(k, v) { try { if (v === undefined) return window.sessionStorage.getItem('fm2.' + k); if (v === null) window.sessionStorage.removeItem('fm2.' + k); else window.sessionStorage.setItem('fm2.' + k, v); } catch (e) { return null; } }
  var qs = function (o) { return Object.keys(o).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(o[k]); }).join('&'); };

  function api(op, o) {
    o = o || {};
    var get = !o.body, url = '/files/api/' + op + '?' + qs(Object.assign({ site: SITE }, o.query || {}));
    var init = { method: get ? 'GET' : 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': CSRF } };
    if (!get) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(o.body); }
    return fetch(url, init).then(function (r) {
      return r.text().then(function (t) {
        var j = null; try { j = JSON.parse(t); } catch (e) {}
        if (r.status === 401) { window.location.href = '/login'; throw new Error('Signed out'); }
        if (!r.ok || !j) { var err = new Error((j && j.error) || t.slice(0, 200) || 'Request failed'); err.status = r.status; throw err; }
        return j;
      });
    });
  }

  // ---------- state ----------
  var S = { path: '/', items: [], sel: new Set(), last: null, sort: store('sort') || 'name', dir: store('dir') === 'desc' ? -1 : 1, view: store('view') || 'list', filter: '', found: null, total: 0, truncated: false, busy: false };
  var clip = null; try { clip = JSON.parse(sess('clip') || 'null'); } catch (e) { clip = null; }
  if (clip && clip.site !== SITE) clip = null;

  // ---------- skeleton ----------
  var el = {};
  el.crumbs = h('nav', { class: 'fm2-crumbs', 'aria-label': 'Folder path' });
  el.filter = h('input', { type: 'search', class: 'fm2-filter', placeholder: 'Filter this folder...', 'aria-label': 'Filter files', oninput: function () { S.filter = el.filter.value; S.found = null; render(); } });
  el.sort = h('select', { class: 'fm2-sort', 'aria-label': 'Sort by', onchange: function () { S.sort = el.sort.value; store('sort', S.sort); render(); } },
    h('option', { value: 'name', text: 'Name' }), h('option', { value: 'size', text: 'Size' }), h('option', { value: 'm', text: 'Modified' }), h('option', { value: 'p', text: 'Permissions' }));
  el.sort.value = S.sort;
  el.fileIn = h('input', { type: 'file', multiple: true, class: 'fm2-hidden', onchange: function () { var f = Array.prototype.slice.call(el.fileIn.files).map(function (x) { return { file: x, rel: x.name }; }); el.fileIn.value = ''; startUpload(f, []); } });
  el.dirIn = h('input', { type: 'file', multiple: true, webkitdirectory: true, class: 'fm2-hidden', onchange: function () { var f = Array.prototype.slice.call(el.dirIn.files).map(function (x) { return { file: x, rel: x.webkitRelativePath || x.name }; }); el.dirIn.value = ''; var dirs = {}; f.forEach(function (e) { var p = e.rel.split('/'); for (var i = 1; i < p.length; i++) dirs[p.slice(0, i).join('/')] = 1; }); startUpload(f, Object.keys(dirs)); } });
  el.bar = h('div', { class: 'fm2-bar' });
  el.sel = h('div', { class: 'fm2-selbar off' });
  el.list = h('div', { class: 'fm2-list', tabindex: '0', role: 'listbox', 'aria-multiselectable': 'true' });
  el.status = h('div', { class: 'fm2-status muted' });
  el.up = h('div', { class: 'fm2-uploads', hidden: true });
  el.drop = h('div', { class: 'fm2-dropmsg', hidden: true }, h('div', { text: 'Drop files or folders to upload here' }));
  el.menu = h('div', { class: 'fm2-menu', role: 'menu', hidden: true });
  el.toast = h('div', { class: 'fm2-toast', role: 'status', hidden: true });
  el.modal = h('div', { class: 'fm2-modal', hidden: true });
  var wrap = h('div', { class: 'fm2-wrap' }, el.bar, h('div', { class: 'fm2-cr' }, el.crumbs, el.sel), h('div', { class: 'fm2-main' }, el.list, el.drop), el.status, el.up);
  root.textContent = '';
  root.appendChild(wrap); root.appendChild(el.menu); root.appendChild(el.toast); root.appendChild(el.modal); root.appendChild(el.fileIn); root.appendChild(el.dirIn);

  // ---------- toolbar ----------
  function btn(label, cls, fn, title) { return h('button', { type: 'button', class: 'fm2-btn ' + (cls || ''), onclick: fn, title: title || label }, label); }
  var bUpload = btn('Upload', 'primary', function () { el.fileIn.click(); }, 'Upload files from this device');
  var bUpDir = btn('Upload folder', '', function () { el.dirIn.click(); }, 'Upload a whole folder');
  if (coarse) bUpDir.hidden = true;
  var bFolder = btn('New folder', '', newFolder), bFile = btn('New file', '', newFile);
  var bPaste = btn('Paste', '', function () { pasteInto(S.path); });
  var bRefresh = btn('Refresh', '', function () { load(S.path, true); });
  var bView = btn('', '', function () { S.view = S.view === 'list' ? 'grid' : 'list'; store('view', S.view); render(); });
  function btnPos(ev) { var r = ev.currentTarget.getBoundingClientRect(); return { x: r.left, y: r.bottom + 4 }; }
  function drawBar() {
    bPaste.textContent = clip ? 'Paste (' + clip.paths.length + ')' : 'Paste';
    bPaste.disabled = !clip;
    bView.textContent = S.view === 'list' ? 'Grid view' : 'List view';
    el.bar.textContent = '';
    el.bar.appendChild(bUpload); if (!coarse) el.bar.appendChild(bUpDir); el.bar.appendChild(bFolder); el.bar.appendChild(bFile); el.bar.appendChild(bPaste); el.bar.appendChild(bRefresh); el.bar.appendChild(bView);
    el.bar.appendChild(h('span', { class: 'fm2-spacer' })); el.bar.appendChild(el.sort); el.bar.appendChild(el.filter);
    var m = h('a', { class: 'fm2-btn', href: MANAGE, text: 'Site' }); el.bar.appendChild(m);
  }
  function uploadMenu() {
    return [{ t: 'Upload files', f: function () { el.fileIn.click(); } }, { t: 'Upload a folder', f: function () { el.dirIn.click(); } }];
  }

  // ---------- messages and dialogs ----------
  var toastTimer;
  function toast(msg, bad) {
    el.toast.textContent = msg; el.toast.className = 'fm2-toast' + (bad ? ' bad' : ''); el.toast.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { el.toast.hidden = true; }, bad ? 7000 : 3500);
  }
  function fail(e) { toast(e && e.message ? e.message : String(e), true); }
  var dialogOpen = null;
  function dialog(title, bodyNodes, buttons, opts) {
    return new Promise(function (resolve) {
      opts = opts || {};
      var prevFocus = document.activeElement;
      var box = h('div', { class: 'fm2-box' + (opts.wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title });
      var done = function (v) { if (opts.keep && v === undefined) return; el.modal.hidden = true; el.modal.textContent = ''; dialogOpen = null; document.removeEventListener('keydown', key, true); if (prevFocus && prevFocus.focus) try { prevFocus.focus(); } catch (e) {} resolve(v); };
      var key = function (ev) { if (ev.key === 'Escape') { ev.stopPropagation(); if (!opts.onEsc || opts.onEsc() !== false) done(null); } };
      box.appendChild(h('h3', { text: title }));
      bodyNodes.forEach(function (n) { if (n) box.appendChild(n); });
      var foot = h('div', { class: 'fm2-foot' });
      buttons.forEach(function (b) { foot.appendChild(h('button', { type: 'button', class: 'fm2-btn ' + (b.cls || ''), onclick: function () { var v = b.value; if (b.get) { v = b.get(); if (v === false) return; } done(v); } }, b.label)); });
      box.appendChild(foot);
      el.modal.textContent = ''; el.modal.appendChild(h('div', { class: 'fm2-scrim', onclick: function () { if (!opts.keep) done(null); } })); el.modal.appendChild(box);
      el.modal.hidden = false; dialogOpen = done; document.addEventListener('keydown', key, true);
      var f = box.querySelector('[data-focus]') || box.querySelector('input,select,textarea,button.primary');
      if (f) { f.focus(); if (f.select && f.type === 'text') f.select(); }
      if (opts.init) opts.init(box, done);
    });
  }
  function ask(title, label, value, ok) {
    var inp = h('input', { type: 'text', value: value || '', 'data-focus': '1', autocomplete: 'off', spellcheck: 'false', onkeydown: function (e) { if (e.key === 'Enter') { e.preventDefault(); okb.click(); } } });
    var okb;
    var p = dialog(title, [h('label', { class: 'fm2-field' }, h('span', { text: label }), inp)], [{ label: 'Cancel', value: null }, { label: ok || 'OK', cls: 'primary', get: function () { var v = inp.value.trim(); if (!v) return false; return v; } }]);
    okb = el.modal.querySelector('button.primary');
    // pick the name without its extension, like a desktop file manager
    if (value && value.indexOf('.') > 0) setTimeout(function () { try { inp.setSelectionRange(0, value.lastIndexOf('.')); } catch (e) {} }, 0);
    return p;
  }
  function confirmBox(title, text, ok, danger) {
    return dialog(title, [h('p', { text: text })], [{ label: 'Cancel', value: false }, { label: ok, cls: danger ? 'danger' : 'primary', value: true }]);
  }

  // ---------- data ----------
  function load(p, quiet, noPush) {
    S.busy = true; if (!quiet) el.status.textContent = 'Loading...';
    return api('list', { query: { p: p } }).then(function (r) {
      S.path = r.path; S.items = r.items || []; S.total = r.total; S.truncated = r.truncated; S.sel.clear(); S.last = null; S.found = null;
      if (!noPush) { try { history.pushState({ p: S.path }, '', '/files?' + qs({ site: SITE, p: S.path })); } catch (e) {} }
      S.busy = false; el.filter.value = ''; S.filter = ''; render();
    }).catch(function (e) { S.busy = false; el.status.textContent = ''; fail(e); if (!S.items.length && p !== '/') load('/', true); });
  }
  window.addEventListener('popstate', function (e) { var p = e.state && e.state.p; if (!p) { var m = /[?&]p=([^&]*)/.exec(location.search); p = m ? decodeURIComponent(m[1]) : '/'; } load(p, true, true); });
  var selItems = function () { return S.items.filter(function (i) { return S.sel.has(i.n); }); };
  var byName = function (n) { return S.items.filter(function (i) { return i.n === n; })[0]; };
  var isDir = function (i) { return i.t === 'd' || (i.t === 'l' && i.ld); };

  function sorted() {
    var f = S.filter.trim().toLowerCase();
    var list = S.items.filter(function (i) { return !f || i.n.toLowerCase().indexOf(f) >= 0; });
    var k = S.sort;
    list.sort(function (a, b) {
      var da = isDir(a), db = isDir(b); if (da !== db) return da ? -1 : 1;
      var r;
      if (k === 'size') r = a.s - b.s; else if (k === 'm') r = a.m - b.m; else if (k === 'p') r = String(a.p).localeCompare(String(b.p)); else r = 0;
      if (!r) r = a.n.localeCompare(b.n, undefined, { numeric: true, sensitivity: 'base' });
      else r *= S.dir;
      if (k === 'name') r *= S.dir;
      return r;
    });
    return list;
  }

  // ---------- rendering ----------
  var ICON = { d: 'DIR', a: 'ZIP', i: 'IMG', c: 'TXT', f: 'FILE', l: 'LNK' };
  function kind(i) { if (isDir(i)) return 'd'; if (i.t === 'l') return 'l'; if (ARCH.test(i.n)) return 'a'; if (IMG.test(i.n)) return 'i'; if (TEXTX.test(i.n) || i.n[0] === '.') return 'c'; return 'f'; }
  function drawCrumbs() {
    el.crumbs.textContent = '';
    var parts = S.path.split('/').filter(Boolean), acc = '';
    var mk = function (label, p, last) {
      var a = h('a', { href: '/files?' + qs({ site: SITE, p: p }), 'data-path': p, class: last ? 'cur' : '', text: label, onclick: function (e) { e.preventDefault(); load(p); } });
      a.addEventListener('dragover', function (e) { if (dragging) { e.preventDefault(); a.classList.add('over'); } });
      a.addEventListener('dragleave', function () { a.classList.remove('over'); });
      a.addEventListener('drop', function (e) { a.classList.remove('over'); if (dragging) { e.preventDefault(); e.stopPropagation(); dropMove(p, e); } });
      return a;
    };
    el.crumbs.appendChild(mk('Home', '/', parts.length === 0));
    parts.forEach(function (x, i) { acc += '/' + x; el.crumbs.appendChild(h('span', { class: 'sep', text: '/' })); el.crumbs.appendChild(mk(x, acc, i === parts.length - 1)); });
    if (S.path !== '/') el.crumbs.appendChild(h('a', { class: 'fm2-up', href: '#', text: 'Up one level', onclick: function (e) { e.preventDefault(); load(parentOf(S.path)); } }));
  }

  function render() {
    drawBar(); drawCrumbs();
    var list = S.found || sorted();
    el.list.className = 'fm2-list ' + S.view;
    el.list.textContent = '';
    if (S.view === 'list') {
      var head = h('div', { class: 'fm2-row fm2-head' },
        h('span', { class: 'c-chk' }, h('input', { type: 'checkbox', 'aria-label': 'Select all', onchange: function (e) { if (e.target.checked) selectAll(); else clearSel(); } })),
        sortHead('Name', 'name', 'c-name'), sortHead('Size', 'size', 'c-size'), sortHead('Modified', 'm', 'c-mod'), sortHead('Permissions', 'p', 'c-perm'), h('span', { class: 'c-act' }));
      head.firstChild.firstChild.checked = list.length > 0 && S.sel.size === list.length;
      el.list.appendChild(head);
    }
    if (!list.length) el.list.appendChild(h('div', { class: 'fm2-empty' }, h('p', { text: S.filter ? 'Nothing matches your filter.' : (S.found ? 'No results.' : 'This folder is empty.') }), !S.filter && !S.found ? h('p', { class: 'muted', text: 'Drag files here, or use Upload.' }) : null));
    var frag = document.createDocumentFragment();
    list.forEach(function (it) { frag.appendChild(row(it)); });
    el.list.appendChild(frag);
    drawSel(); drawStatus(list);
  }
  function sortHead(label, k, cls) {
    return h('button', { type: 'button', class: cls + ' sorth' + (S.sort === k ? ' on' : ''), onclick: function () { if (S.sort === k) { S.dir = -S.dir; } else { S.sort = k; S.dir = 1; } store('sort', S.sort); store('dir', S.dir < 0 ? 'desc' : 'asc'); el.sort.value = S.sort; render(); } }, label + (S.sort === k ? (S.dir > 0 ? ' \u25B2' : ' \u25BC') : ''));
  }
  function itemPath(it) { return it.rel ? it.rel : join(S.path, it.n); }
  function row(it) {
    var k = kind(it), sel = S.sel.has(it.n), full = itemPath(it);
    var meta = (isDir(it) ? '' : fmtSize(it.s) + ' \u00B7 ') + fmtDate(it.m);
    var thumb = (S.view === 'grid' && k === 'i' && it.s < 4 * 1048576) ? h('img', { class: 'fm2-thumb', loading: 'lazy', alt: '', src: '/files/preview?' + qs({ site: SITE, p: full }) }) : null;
    var r = h('div', { class: 'fm2-row it k-' + k + (sel ? ' sel' : ''), role: 'option', 'aria-selected': sel ? 'true' : 'false', draggable: it.rel ? null : 'true', 'data-name': it.n, tabindex: '-1' },
      h('span', { class: 'c-chk' }, h('input', { type: 'checkbox', checked: sel, 'aria-label': 'Select ' + it.n, onclick: function (e) { e.stopPropagation(); toggle(it.n, true); }, onchange: function (e) { e.stopPropagation(); } })),
      h('span', { class: 'c-name' }, thumb || h('span', { class: 'ico ' + k, 'aria-hidden': 'true', text: ICON[k] }),
        h('span', { class: 'nm' }, h('span', { class: 'n', text: it.n + (it.t === 'l' ? ' \u2192' : '') }), h('span', { class: 'meta', text: meta + (it.rel ? ' \u00B7 ' + parentOf(it.rel) : '') }))),
      h('span', { class: 'c-size', text: isDir(it) ? '-' : fmtSize(it.s) }),
      h('span', { class: 'c-mod', text: fmtDate(it.m) }),
      h('span', { class: 'c-perm mono', text: it.p || '' }),
      h('span', { class: 'c-act' }, h('button', { type: 'button', class: 'dots', 'aria-label': 'Actions for ' + it.n, text: '\u22EF', onclick: function (e) { e.stopPropagation(); if (!S.sel.has(it.n)) { S.sel.clear(); S.sel.add(it.n); S.last = it.n; paintSel(); } var b = e.currentTarget.getBoundingClientRect(); openMenu(e, itemMenu(), { x: b.right, y: b.bottom, right: true }); } })));
    r.addEventListener('click', function (e) { rowClick(e, it); });
    r.addEventListener('dblclick', function (e) { if (!coarse) { e.preventDefault(); openItem(it); } });
    r.addEventListener('contextmenu', function (e) { e.preventDefault(); if (lpActive || Date.now() - lpAt < 1500) return; if (coarse) { lpAt = Date.now(); lpEndAt = lpAt; } rowMenu(e, it, e.clientX, e.clientY, coarse); });
    attachLongPress(r, it);
    if (!it.rel) attachDrag(r, it);
    return r;
  }

  function drawStatus(list) {
    var dirs = S.items.filter(isDir).length, files = S.items.length - dirs;
    var t = dirs + ' folder' + (dirs === 1 ? '' : 's') + ', ' + files + ' file' + (files === 1 ? '' : 's');
    if (S.found) t = list.length + ' result' + (list.length === 1 ? '' : 's') + ' in this folder and below';
    else if (S.filter) t += ' (' + list.length + ' shown)';
    if (S.truncated) t += ' - only the first 5000 of ' + S.total + ' are shown. Use the filter or search.';
    el.status.textContent = t;
    if (S.filter && !S.found) {
      el.status.appendChild(document.createTextNode(' '));
      el.status.appendChild(h('a', { href: '#', text: 'Search subfolders for "' + S.filter + '"', onclick: function (e) { e.preventDefault(); deepSearch(); } }));
    }
  }
  function deepSearch() {
    var text = S.filter.trim(); if (!text) return;
    el.status.textContent = 'Searching...';
    api('search', { query: { p: S.path, q: text } }).then(function (r) {
      S.found = (r.items || []).map(function (x) { return { n: x.n, rel: join(x.dir || '/', x.n), t: x.t, s: x.s || 0, m: x.m || 0, p: x.p || '', ld: x.t === 'd' }; });
      S.sel.clear(); var f = S.filter; render(); S.filter = f;
      if (r.partial || S.found.length >= 300) toast('Showing the first results only. Narrow your search.');
    }).catch(fail);
  }

  // ---------- selection ----------
  function paintSel() {
    Array.prototype.forEach.call(el.list.querySelectorAll('.it'), function (r) {
      var on = S.sel.has(r.dataset.name); r.classList.toggle('sel', on); r.setAttribute('aria-selected', on ? 'true' : 'false');
      var c = r.querySelector('input[type=checkbox]'); if (c) c.checked = on;
    });
    var all = el.list.querySelector('.fm2-head input'); if (all) all.checked = S.sel.size > 0 && S.sel.size === (S.found || sorted()).length;
    drawSel();
  }
  function clearSel() { S.sel.clear(); S.last = null; paintSel(); }
  function selectAll() { (S.found || sorted()).forEach(function (i) { S.sel.add(i.n); }); paintSel(); }
  function toggle(n, keepOthers) {
    if (S.sel.has(n)) S.sel.delete(n); else S.sel.add(n);
    S.last = n; paintSel();
  }
  function rowClick(e, it) {
    if (lpActive || recentLift()) return;
    if (e.target.closest('.dots') || e.target.type === 'checkbox') return;
    if (e.shiftKey && S.last) {
      var list = (S.found || sorted()).map(function (i) { return i.n; }), a = list.indexOf(S.last), b = list.indexOf(it.n);
      if (a >= 0 && b >= 0) { if (!(e.ctrlKey || e.metaKey)) S.sel.clear(); list.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(function (n) { S.sel.add(n); }); paintSel(); return; }
    }
    if (e.ctrlKey || e.metaKey) { toggle(it.n); return; }
    if (coarse) { if (S.sel.size) toggle(it.n); else openItem(it); return; }
    S.sel.clear(); S.sel.add(it.n); S.last = it.n; paintSel();
  }
  function drawSel() {
    var n = S.sel.size; el.sel.classList.toggle('off', !n); if (!n) { el.sel.textContent = ''; el.sel.appendChild(h('span', { class: 'cnt', text: '\u00A0' })); return; }
    el.sel.textContent = '';
    var many = n > 1, one = !many && selItems()[0];
    el.sel.appendChild(h('span', { class: 'cnt', text: n + ' selected' }));
    if (one && kind(one) === 'a') el.sel.appendChild(btn('Extract', 'primary', function () { extractDialog(one); }));
    [['Copy', doCopy], ['Cut', doCut], ['Compress', function () { doCompress(); }], ['Delete', doDelete, 'danger']].forEach(function (b) { el.sel.appendChild(btn(b[0], b[2] || '', b[1])); });
    el.sel.appendChild(btn('More', '', function (e) { var r = e.currentTarget.getBoundingClientRect(); openMenu(e, itemMenu(), { x: r.left, y: r.bottom }); }));
    el.sel.appendChild(btn('Clear', 'ghost', clearSel));
  }

  // ---------- context menu (right click, long press, per-row button) ----------
  // Touch gestures. A long press opens the menu while the finger is still down. When the finger lifts, the browser may
  // send a "click" to whatever is under it - that late click must never close the menu or press a menu item.
  var lpActive = false, lpAt = 0, lpEndAt = 0;
  var recentLift = function () { return Date.now() - lpEndAt < 700; };
  var liftSeen = function () { if (lpActive) { lpActive = false; lpEndAt = Date.now(); } };
  document.addEventListener('touchend', liftSeen, true);
  document.addEventListener('touchcancel', liftSeen, true);
  function onLongPress(node, skip, fire) {
    var timer = null, sx = 0, sy = 0;
    var cancel = function () { clearTimeout(timer); timer = null; };
    node.addEventListener('touchstart', function (e) {
      if (e.touches.length !== 1 || skip(e.target)) return;
      sx = e.touches[0].clientX; sy = e.touches[0].clientY; cancel();
      timer = setTimeout(function () { timer = null; lpActive = true; lpAt = Date.now(); if (navigator.vibrate) try { navigator.vibrate(15); } catch (x) {} fire(sx, sy); }, 500);
    }, { passive: true });
    node.addEventListener('touchmove', function (e) { var t = e.touches[0]; if (t && (Math.abs(t.clientX - sx) > 10 || Math.abs(t.clientY - sy) > 10)) cancel(); }, { passive: true });
    node.addEventListener('touchend', cancel); node.addEventListener('touchcancel', cancel);
  }
  function attachLongPress(r, it) {
    onLongPress(r, function (t) { return !!(t.closest && t.closest('.dots,input')); }, function (x, y) { rowMenu(null, it, x, y, true); });
  }
  function rowMenu(e, it, x, y, touch) {
    if (!S.sel.has(it.n)) { S.sel.clear(); S.sel.add(it.n); }
    S.last = it.n; paintSel();
    openMenu(e, itemMenu(), { x: x, y: y }, !!touch);
  }
  function itemMenu() {
    var items = selItems(), n = items.length, m = [];
    if (!n) return bgMenu();
    var one = n === 1 ? items[0] : null, k = one && kind(one);
    if (one) {
      if (isDir(one)) m.push({ t: 'Open', f: function () { openItem(one); } });
      else if (k === 'a') m.push({ t: 'Extract...', f: function () { extractDialog(one); } });
      else if (k === 'i') m.push({ t: 'Preview', f: function () { openItem(one); } });
      else m.push({ t: 'Edit', f: function () { openItem(one); } });
      if (!isDir(one)) m.push({ t: 'Download', f: function () { download(items); } });
      else m.push({ t: 'Download as ZIP', f: function () { download(items); } });
      m.push({ sep: 1 });
    } else { m.push({ t: 'Download as ZIP', f: function () { download(items); } }); m.push({ sep: 1 }); }
    m.push({ t: 'Copy', f: doCopy }, { t: 'Cut', f: doCut });
    if (one && isDir(one) && clip) m.push({ t: 'Paste into folder', f: function () { pasteInto(itemPath(one)); } });
    if (!S.found) m.push({ t: 'Duplicate', f: doDuplicate });
    m.push({ sep: 1 });
    if (one && !one.rel) m.push({ t: 'Rename', f: function () { doRename(one); } });
    m.push({ t: 'Compress...', f: doCompress });
    if (one && kind(one) === 'a') m.push({ t: 'Extract here', f: function () { extractNow(one, '', 'auto'); } });
    m.push({ t: 'Permissions...', f: doChmod });
    if (one) m.push({ t: 'Properties', f: function () { doProps(one); } });
    m.push({ sep: 1 }, { t: 'Delete', f: doDelete, danger: true });
    return m;
  }
  function bgMenu() {
    var m = [{ t: 'New folder', f: newFolder }, { t: 'New file', f: newFile }, { sep: 1 }, { t: 'Upload files', f: function () { el.fileIn.click(); } }, { t: 'Upload a folder', f: function () { el.dirIn.click(); } }, { sep: 1 }];
    if (clip) m.push({ t: 'Paste (' + clip.paths.length + ')', f: function () { pasteInto(S.path); } });
    m.push({ t: 'Select all', f: selectAll }, { t: 'Refresh', f: function () { load(S.path, true); } });
    return m;
  }
  var menuOpen = false, menuAt = 0, menuW = 0;
  function openMenu(e, items, pos, touch) {
    closeMenu();
    el.menu.textContent = '';
    var sheet = !!touch || coarse || window.innerWidth <= 700;
    el.menu.className = 'fm2-menu' + (sheet ? ' sheet' : '');
    if (sheet) {
      var sel = selItems(); var title = sel.length === 1 ? sel[0].n : (sel.length ? sel.length + ' items selected' : 'This folder');
      el.menu.appendChild(h('div', { class: 'ttl', text: title }));
    }
    items.forEach(function (it) {
      if (it.sep) { el.menu.appendChild(h('div', { class: 'sep', role: 'separator' })); return; }
      el.menu.appendChild(h('button', { type: 'button', role: 'menuitem', class: it.danger ? 'danger' : '', text: it.t, onclick: function (ev) {
        ev.stopPropagation();
        if (Date.now() - menuAt < 200 || lpActive || recentLift()) return;   // ignore the click that belongs to the press that opened the menu
        closeMenu(); it.f();
      } }));
    });
    if (sheet) el.menu.appendChild(h('button', { type: 'button', class: 'cancel', text: 'Close', onclick: function (ev) { ev.stopPropagation(); if (Date.now() - menuAt < 200 || lpActive || recentLift()) return; closeMenu(); } }));
    menuAt = Date.now(); menuW = window.innerWidth;
    el.menu.hidden = false; menuOpen = true;
    if (!sheet) {
      var w = el.menu.offsetWidth, hgt = el.menu.offsetHeight, x = pos.x, y = pos.y;
      if (pos.right) x -= w;
      if (x + w > window.innerWidth - 6) x = window.innerWidth - w - 6;
      if (y + hgt > window.innerHeight - 6) y = Math.max(6, window.innerHeight - hgt - 6);
      el.menu.style.left = Math.max(6, x) + 'px'; el.menu.style.top = y + 'px';
    } else { el.menu.style.left = ''; el.menu.style.top = ''; }
    var f = el.menu.querySelector('button'); if (f && !sheet) { try { f.focus({ preventScroll: true }); } catch (x2) { f.focus(); } }
  }
  function closeMenu() { if (!menuOpen) return; menuOpen = false; el.menu.hidden = true; el.menu.textContent = ''; }
  // The menu closes when a NEW press starts outside it (never on "click", which can arrive late after a long press),
  // on Escape, or when the page really scrolls or changes width. Scroll and resize are ignored right after opening and on phones
  // (the address bar showing or hiding fires resize and scroll events all the time).
  function outside(e) { if (!menuOpen || Date.now() - menuAt < 300 || el.menu.contains(e.target)) return; closeMenu(); }
  if (window.PointerEvent) document.addEventListener('pointerdown', outside, true);
  else { document.addEventListener('mousedown', outside, true); document.addEventListener('touchstart', outside, true); }
  document.addEventListener('scroll', function () { if (menuOpen && !el.menu.classList.contains('sheet') && Date.now() - menuAt > 400) closeMenu(); }, true);
  window.addEventListener('resize', function () { if (menuOpen && Date.now() - menuAt > 400 && window.innerWidth !== menuW) closeMenu(); });
  el.list.addEventListener('contextmenu', function (e) { if (e.target.closest('.it')) return; e.preventDefault(); if (e.target.closest('.fm2-head')) return; if (lpActive || Date.now() - lpAt < 1500) return; clearSel(); openMenu(e, bgMenu(), { x: e.clientX, y: e.clientY }, coarse); });
  // long press on empty space (touch) opens the folder menu
  onLongPress(el.list, function (t) { return !!(t.closest && t.closest('.it,.fm2-head')); }, function (x, y) { clearSel(); openMenu(null, bgMenu(), { x: x, y: y }, true); });
  el.list.addEventListener('click', function (e) { if (lpActive || recentLift()) return; if (!e.target.closest('.it,.fm2-head')) clearSel(); });

  // ---------- opening things ----------
  function openItem(it) {
    var k = kind(it), full = itemPath(it);
    if (isDir(it)) return load(it.t === 'l' ? it.lt : full);
    if (k === 'a') return extractDialog(it);
    if (k === 'i') return preview(it);
    if (it.s > 1048576) { toast('That file is larger than 1 MB, so it is downloaded instead of edited.'); return download([it]); }
    return editor(full);
  }
  function download(items) {
    if (items.length === 1 && !isDir(items[0])) {
      var a = h('a', { href: '/files/download?' + qs({ site: SITE, p: itemPath(items[0]) }) }); document.body.appendChild(a); a.click(); a.remove(); return;
    }
    var names = items.map(function (i) { return i.n; });
    var a2 = h('a', { href: '/files/zipdl?' + qs({ site: SITE, p: S.path, n: JSON.stringify(names) }) }); document.body.appendChild(a2); a2.click(); a2.remove();
    toast('Preparing the ZIP download...');
  }
  function preview(it) {
    var imgs = sorted().filter(function (x) { return kind(x) === 'i'; }), idx = imgs.indexOf(it);
    var img = h('img', { class: 'fm2-prev', alt: it.n }), cap = h('div', { class: 'muted', text: '' });
    var show = function (i) { idx = (i + imgs.length) % imgs.length; img.src = '/files/preview?' + qs({ site: SITE, p: join(S.path, imgs[idx].n) }); cap.textContent = imgs[idx].n + ' \u00B7 ' + fmtSize(imgs[idx].s) + ' \u00B7 ' + (idx + 1) + '/' + imgs.length; };
    show(Math.max(0, idx));
    dialog('Preview', [img, cap], [{ label: 'Previous', cls: imgs.length > 1 ? '' : 'fm2-gone', get: function () { show(idx - 1); return false; } }, { label: 'Next', cls: imgs.length > 1 ? '' : 'fm2-gone', get: function () { show(idx + 1); return false; } }, { label: 'Download', get: function () { download([imgs[idx]]); return false; } }, { label: 'Close', cls: 'primary', value: true }], { wide: true });
  }

  // ---------- editor ----------
  function editor(full) {
    api('read', { query: { p: full } }).then(function (r) {
      var ta = h('textarea', { class: 'fm2-ed', spellcheck: 'false', wrap: 'off', 'data-focus': '1' }), mtime = r.mtime, dirty = false, saving = false;
      ta.value = r.content;
      var info = h('span', { class: 'muted', text: full });
      var state = h('span', { class: 'fm2-saved muted', text: '' });
      var wrapB = btn('Wrap', 'ghost', function () { var on = ta.getAttribute('wrap') !== 'soft'; ta.setAttribute('wrap', on ? 'soft' : 'off'); ta.classList.toggle('wrapped', on); });
      var save = function (close) {
        if (saving) return Promise.resolve(false); saving = true; state.textContent = 'Saving...';
        return api('save', { body: { p: full, content: ta.value, mtime: mtime } }).then(function (x) { mtime = x.mtime || mtime; dirty = false; state.textContent = 'Saved'; saving = false; toast('Saved ' + baseOf(full)); load(S.path, true, true); return true; })
          .catch(function (e) { saving = false; state.textContent = ''; fail(e); return false; });
      };
      ta.addEventListener('input', function () { dirty = true; state.textContent = 'Unsaved changes'; });
      ta.addEventListener('keydown', function (e) {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
        else if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); var s = ta.selectionStart, en = ta.selectionEnd; ta.setRangeText('  ', s, en, 'end'); dirty = true; }
      });
      var closeFn = null;
      dialog('Edit ' + baseOf(full), [h('div', { class: 'fm2-edinfo' }, info, state, wrapB), ta], [
        { label: 'Save', cls: 'primary', get: function () { save(); return false; } },
        { label: 'Save and close', get: function () { save().then(function (ok) { if (ok && closeFn) closeFn(true); }); return false; } },
        { label: 'Close', get: function () { if (dirty && !window.confirm('Close without saving your changes?')) return false; return true; } }
      ], { wide: true, keep: true, init: function (b, d) { closeFn = d; }, onEsc: function () { if (dirty && !window.confirm('Close without saving your changes?')) return false; return true; } });
    }).catch(function (e) {
      fail(e);
    });
  }

  // ---------- operations ----------
  function after(msg, r) { if (msg) toast(msg); return load(S.path, true, true); }
  function newFolder() { ask('New folder', 'Folder name', '', 'Create').then(function (n) { if (!n) return; api('mkdir', { body: { p: S.path, name: n } }).then(function () { after('Folder created'); }).catch(fail); }); }
  function newFile() { ask('New file', 'File name', '', 'Create').then(function (n) { if (!n) return; api('touch', { body: { p: S.path, name: n } }).then(function () { after('File created'); if (TEXTX.test(n)) editor(join(S.path, n)); }).catch(fail); }); }
  function doRename(it) {
    ask('Rename', 'New name', it.n, 'Rename').then(function (n) { if (!n || n === it.n) return; api('rename', { body: { p: S.path, name: it.n, to: n } }).then(function () { after('Renamed'); }).catch(fail); });
  }
  function names() { return selItems().map(function (i) { return i.n; }); }
  function paths() { return selItems().map(itemPath); }
  function setClip(move) {
    if (!S.sel.size) return;
    clip = { site: SITE, paths: paths(), move: move, dir: S.path }; sess('clip', JSON.stringify(clip)); drawBar();
    toast((move ? 'Cut ' : 'Copied ') + clip.paths.length + ' item' + (clip.paths.length === 1 ? '' : 's') + '. Open the destination folder and choose Paste.');
  }
  function doCopy() { setClip(false); }
  function doCut() { setClip(true); }
  function doDuplicate() {
    var ps = paths(); if (!ps.length) return;
    api('paste', { body: { paths: ps, dest: S.path, move: false, onConflict: 'rename' } }).then(function (r) { after('Duplicated ' + r.done + ' item' + (r.done === 1 ? '' : 's')); (r.errors || []).forEach(function (m) { fail(new Error(m)); }); }).catch(fail);
  }
  function pasteInto(dest) {
    if (!clip) return toast('Nothing to paste yet. Copy or cut something first.');
    var c = clip, body = { paths: c.paths, dest: dest, move: c.move, onConflict: 'fail' };
    var run = function (mode) {
      body.onConflict = mode;
      return api('paste', { body: body }).then(function (r) {
        if (r.conflicts && r.conflicts.length && mode === 'fail') return conflictDialog(r.conflicts).then(function (m) { if (m) return run(m); });
        if (c.move && r.done) { clip = null; sess('clip', null); }
        (r.errors || []).forEach(function (m) { fail(new Error(m)); });
        after((c.move ? 'Moved ' : 'Copied ') + r.done + ' item' + (r.done === 1 ? '' : 's') + (r.skipped ? ', skipped ' + r.skipped : ''));
      });
    };
    run('fail').catch(fail);
  }
  function conflictDialog(list) {
    return dialog('Items already exist', [h('p', { text: list.length + ' item' + (list.length === 1 ? '' : 's') + ' with the same name already exist in the destination:' }), h('p', { class: 'fm2-names mono', text: list.slice(0, 8).join(', ') + (list.length > 8 ? ', ...' : '') })],
      [{ label: 'Cancel', value: null }, { label: 'Skip them', value: 'skip' }, { label: 'Keep both', value: 'rename' }, { label: 'Replace', cls: 'danger', value: 'replace' }]);
  }
  function doDelete() {
    var ns = names(); if (!ns.length) return;
    confirmBox('Delete ' + (ns.length === 1 ? ns[0] : ns.length + ' items') + '?', 'This cannot be undone.' + (selItems().some(isDir) ? ' Folders are deleted with everything inside them.' : ''), 'Delete', true).then(function (ok) {
      if (!ok) return;
      api('delete', { body: { p: S.path, names: ns } }).then(function (r) { (r.errors || []).forEach(function (m) { fail(new Error(m)); }); after('Deleted ' + r.deleted + ' item' + (r.deleted === 1 ? '' : 's')); }).catch(fail);
    });
  }
  function doCompress() {
    var its = selItems(); if (!its.length) return;
    var base = its.length === 1 ? its[0].n : (baseOf(S.path) || SITE), fmt = h('select', { 'aria-label': 'Format' }, h('option', { value: 'zip', text: 'ZIP (.zip)' }), h('option', { value: 'tgz', text: 'TAR.GZ (.tar.gz)' }));
    var inp = h('input', { type: 'text', value: base, 'data-focus': '1' });
    dialog('Compress ' + (its.length === 1 ? its[0].n : its.length + ' items'), [h('label', { class: 'fm2-field' }, h('span', { text: 'Archive name' }), inp), h('label', { class: 'fm2-field' }, h('span', { text: 'Format' }), fmt)],
      [{ label: 'Cancel', value: null }, { label: 'Compress', cls: 'primary', get: function () { return { n: inp.value.trim() || base, f: fmt.value }; } }]).then(function (v) {
      if (!v) return; toast('Compressing...');
      api('zip', { body: { p: S.path, names: names(), archive: v.n, format: v.f } }).then(function (r) { after('Created ' + r.name); }).catch(fail);
    });
  }
  function extractNow(it, folder, flatten, overwrite) {
    toast('Extracting ' + it.n + '...');
    return api('extract', { body: { path: itemPath(it), dest: parentOf(itemPath(it)), folder: folder || '', flatten: flatten || 'auto', overwrite: overwrite !== false } }).then(function (r) {
      after('Extracted ' + (r.moved !== undefined ? r.moved + ' item' + (r.moved === 1 ? '' : 's') : 'archive') + (r.flattened ? ' (folder contents moved up one level)' : '') + (r.skipped ? ', ' + r.skipped + ' skipped (already exist)' : ''));
    }).catch(fail);
  }
  function extractDialog(it) {
    api('archive-info', { body: { path: itemPath(it) } }).then(function (info) {
      var base = it.n.replace(/\.(zip|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz|tar)$/i, '');
      var where = h('select', { 'aria-label': 'Where to extract' }, h('option', { value: 'here', text: 'Into this folder' }), h('option', { value: 'folder', text: 'Into a new folder named...' }));
      var fname = h('input', { type: 'text', value: base, disabled: true });
      where.addEventListener('change', function () { fname.disabled = where.value !== 'folder'; if (!fname.disabled) fname.focus(); });
      var flat = h('select', { 'aria-label': 'Top-level folder' }, h('option', { value: 'auto', text: 'Move its contents up one level (recommended)' }), h('option', { value: 'no', text: 'Keep the folder as it is' }));
      var ow = h('input', { type: 'checkbox', checked: true });
      var nodes = [h('p', { class: 'muted', text: (info.count !== undefined ? info.count + ' entries' : 'Archive') + (info.kind ? ' \u00B7 ' + info.kind : '') }), h('label', { class: 'fm2-field' }, h('span', { text: 'Extract' }), where), h('label', { class: 'fm2-field' }, h('span', { text: 'Folder name' }), fname)];
      if (info.singleRoot && !info.hasRootFiles) nodes.push(h('label', { class: 'fm2-field' }, h('span', { text: 'This archive has one top-level folder "' + info.singleRoot + '"' }), flat));
      nodes.push(h('label', { class: 'fm2-check' }, ow, h('span', { text: 'Overwrite files that already exist' })));
      dialog('Extract ' + it.n, nodes, [{ label: 'Cancel', value: null }, { label: 'Extract', cls: 'primary', get: function () { var f = where.value === 'folder' ? fname.value.trim() : ''; if (where.value === 'folder' && !f) return false; return { folder: f, flatten: flat.parentNode ? flat.value : 'auto', ow: ow.checked }; } }]).then(function (v) { if (v) extractNow(it, v.folder, v.flatten, v.ow); });
    }).catch(fail);
  }
  function doChmod() {
    var its = selItems(); if (!its.length) return;
    var cur = its.length === 1 ? String(its[0].p || '644').replace(/^0+(?=\d{3})/, '').slice(-3) : (its.some(isDir) ? '755' : '644');
    var boxes = {}, rows = [], octal = h('input', { type: 'text', value: cur, maxlength: '3', class: 'mono octal', 'data-focus': '1', inputmode: 'numeric', 'aria-label': 'Octal mode' });
    var sync = function () { var s = ''; ['o', 'g', 'w'].forEach(function (who) { var v = 0; if (boxes[who + 'r'].checked) v += 4; if (boxes[who + 'w'].checked) v += 2; if (boxes[who + 'x'].checked) v += 1; s += v; }); octal.value = s; };
    var fromOctal = function () { var s = octal.value; if (!/^[0-7]{3}$/.test(s)) return; ['o', 'g', 'w'].forEach(function (who, i) { var v = +s[i]; boxes[who + 'r'].checked = !!(v & 4); boxes[who + 'w'].checked = !!(v & 2); boxes[who + 'x'].checked = !!(v & 1); }); };
    var labels = { o: 'Owner', g: 'Group', w: 'Everyone else' };
    var tbl = h('div', { class: 'fm2-perm' }, h('span'), h('b', { text: 'Read' }), h('b', { text: 'Write' }), h('b', { text: 'Execute' }));
    ['o', 'g', 'w'].forEach(function (who) {
      tbl.appendChild(h('span', { text: labels[who] }));
      ['r', 'w', 'x'].forEach(function (p) { var c = h('input', { type: 'checkbox', 'aria-label': labels[who] + ' ' + p, onchange: sync }); boxes[who + p] = c; tbl.appendChild(c); });
    });
    octal.addEventListener('input', fromOctal); fromOctal();
    var rec = h('input', { type: 'checkbox' });
    var nodes = [h('p', { class: 'muted', text: its.length === 1 ? its[0].n : its.length + ' items' }), tbl, h('label', { class: 'fm2-field' }, h('span', { text: 'Octal mode' }), octal)];
    if (its.some(isDir)) nodes.push(h('label', { class: 'fm2-check' }, rec, h('span', { text: 'Apply to everything inside the selected folders' })));
    nodes.push(h('p', { class: 'muted small', text: 'Usual values: 644 for files, 755 for folders. 777 lets every user on the server write, so avoid it.' }));
    dialog('Permissions', nodes, [{ label: 'Cancel', value: null }, { label: 'Apply', cls: 'primary', get: function () { if (!/^[0-7]{3}$/.test(octal.value)) { toast('Enter three octal digits, for example 644', true); return false; } return { m: octal.value, r: rec.checked }; } }]).then(function (v) {
      if (!v) return;
      api('chmod', { body: { paths: paths(), mode: v.m, recursive: v.r } }).then(function (r) { after('Permissions changed on ' + r.changed + ' item' + (r.changed === 1 ? '' : 's')); }).catch(fail);
    });
  }
  function doProps(it) {
    var rows = [['Name', it.n], ['Location', S.path], ['Type', isDir(it) ? 'Folder' : (it.t === 'l' ? 'Symbolic link' : 'File')], ['Permissions', it.p || ''], ['Modified', fmtDate(it.m)]];
    if (!isDir(it)) rows.push(['Size', fmtSize(it.s) + ' (' + it.s + ' bytes)']);
    var size = h('span', { text: isDir(it) ? 'Calculating...' : '' });
    var dl = h('dl', { class: 'fm2-props' });
    rows.forEach(function (r) { dl.appendChild(h('dt', { text: r[0] })); dl.appendChild(h('dd', { text: r[1] })); });
    if (isDir(it)) { dl.appendChild(h('dt', { text: 'Contents' })); dl.appendChild(h('dd', {}, size)); api('du', { query: { p: itemPath(it) } }).then(function (r) { size.textContent = fmtSize(r.size) + ' in ' + r.files + ' file' + (r.files === 1 ? '' : 's') + ' and ' + r.dirs + ' folder' + (r.dirs === 1 ? '' : 's') + (r.partial ? ' (partial count)' : ''); }).catch(function () { size.textContent = 'Could not calculate'; }); }
    dialog('Properties', [dl], [{ label: 'Close', cls: 'primary', value: true }]);
  }

  // ---------- drag and drop: move items between folders ----------
  var dragging = null;
  function attachDrag(r, it) {
    r.addEventListener('dragstart', function (e) {
      if (!S.sel.has(it.n)) { S.sel.clear(); S.sel.add(it.n); paintSel(); }
      dragging = { paths: paths(), names: names() };
      e.dataTransfer.effectAllowed = 'copyMove'; try { e.dataTransfer.setData('text/plain', dragging.names.join('\n')); } catch (x) {}
    });
    r.addEventListener('dragend', function () { dragging = null; Array.prototype.forEach.call(el.list.querySelectorAll('.over'), function (x) { x.classList.remove('over'); }); });
    if (isDir(it)) {
      r.addEventListener('dragover', function (e) { if (dragging && dragging.names.indexOf(it.n) < 0) { e.preventDefault(); e.stopPropagation(); r.classList.add('over'); } });
      r.addEventListener('dragleave', function () { r.classList.remove('over'); });
      r.addEventListener('drop', function (e) { r.classList.remove('over'); if (dragging && dragging.names.indexOf(it.n) < 0) { e.preventDefault(); e.stopPropagation(); dropMove(itemPath(it), e); } });
    }
  }
  function dropMove(dest, e) {
    var d = dragging; dragging = null; if (!d) return;
    var copy = e.ctrlKey || e.altKey;
    var go = function (mode) {
      return api('paste', { body: { paths: d.paths, dest: dest, move: !copy, onConflict: mode } }).then(function (r) {
        if (r.conflicts && r.conflicts.length && mode === 'fail') return conflictDialog(r.conflicts).then(function (m) { if (m) return go(m); });
        (r.errors || []).forEach(function (m) { fail(new Error(m)); });
        after((copy ? 'Copied ' : 'Moved ') + r.done + ' item' + (r.done === 1 ? '' : 's'));
      });
    };
    go('fail').catch(fail);
  }

  // ---------- uploads (files, folders, drag and drop) ----------
  function hasFiles(e) { var t = e.dataTransfer && e.dataTransfer.types; return t && Array.prototype.indexOf.call(t, 'Files') >= 0; }
  var dragDepth = 0;
  wrap.addEventListener('dragenter', function (e) { if (hasFiles(e)) { e.preventDefault(); dragDepth++; el.drop.hidden = false; } });
  wrap.addEventListener('dragover', function (e) { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  wrap.addEventListener('dragleave', function (e) { if (hasFiles(e)) { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) el.drop.hidden = true; } });
  wrap.addEventListener('drop', function (e) {
    if (!hasFiles(e)) return;
    e.preventDefault(); dragDepth = 0; el.drop.hidden = true;
    var entries = [], dt = e.dataTransfer, items = dt.items;
    var plain = Array.prototype.slice.call(dt.files || []);
    if (items && items.length && items[0].webkitGetAsEntry) {
      for (var i = 0; i < items.length; i++) { var en = items[i].webkitGetAsEntry && items[i].webkitGetAsEntry(); if (en) entries.push(en); }
    }
    if (entries.length) {
      walk(entries).then(function (r) { startUpload(r.files, r.dirs); });
    } else {
      startUpload(plain.map(function (f) { return { file: f, rel: f.name }; }), []);
    }
  });
  function readAll(reader) {
    return new Promise(function (res, rej) { var all = []; (function next() { reader.readEntries(function (b) { if (!b.length) return res(all); all = all.concat(Array.prototype.slice.call(b)); next(); }, rej); })(); });
  }
  function walk(entries) {
    var files = [], dirs = [];
    var visit = function (en, prefix) {
      if (en.isFile) return new Promise(function (res) { en.file(function (f) { files.push({ file: f, rel: prefix + en.name }); res(); }, function () { res(); }); });
      if (en.isDirectory) { dirs.push(prefix + en.name); return readAll(en.createReader()).then(function (kids) { return Promise.all(kids.map(function (k) { return visit(k, prefix + en.name + '/'); })); }).catch(function () {}); }
      return Promise.resolve();
    };
    return Promise.all(entries.map(function (e) { return visit(e, ''); })).then(function () { return { files: files, dirs: dirs }; });
  }

  var upQueue = [], upActive = 0, upTotals = { n: 0, done: 0, fail: 0 };
  function startUpload(files, dirs) {
    if (!files.length && !dirs.length) return;
    var here = S.path, exists = {}; S.items.forEach(function (i) { exists[i.n] = 1; });
    var clash = files.filter(function (f) { return f.rel.indexOf('/') < 0 && exists[f.rel]; }).map(function (f) { return f.rel; });
    dirs.forEach(function (d) { if (d.indexOf('/') < 0 && exists[d] && clash.indexOf(d) < 0) clash.push(d + '/'); });
    var proceed = function (mode) {
      var list = files.filter(function (f) { return !(mode === 'skip' && f.rel.indexOf('/') < 0 && exists[f.rel]); });
      var mk = dirs.map(function (d) { return join(here, d); });
      var go = function () { list.forEach(function (f) { upQueue.push({ f: f, dir: here, st: h('span', { class: 'st muted', text: 'Waiting' }), bar: h('i') }); upTotals.n++; }); drawUploads(); pump(); };
      if (mk.length) api('mkdirs', { body: { dirs: mk } }).then(go).catch(fail); else go();
    };
    if (clash.length) {
      dialog('Replace existing files?', [h('p', { text: clash.length + ' item' + (clash.length === 1 ? '' : 's') + ' already exist here: ' + clash.slice(0, 5).join(', ') + (clash.length > 5 ? ', ...' : '') })],
        [{ label: 'Cancel', value: null }, { label: 'Skip them', value: 'skip' }, { label: 'Replace', cls: 'danger', value: 'replace' }]).then(function (m) { if (m) proceed(m); });
    } else proceed('replace');
  }
  var upList = h('div', { class: 'fm2-uplist' });
  var upHead = h('div', { class: 'fm2-uphead' });
  el.up.appendChild(upHead); el.up.appendChild(upList);
  function drawUploads() {
    el.up.hidden = false;
    var left = upTotals.n - upTotals.done - upTotals.fail;
    upHead.textContent = '';
    upHead.appendChild(h('b', { text: left ? 'Uploading ' + left + ' of ' + upTotals.n + '...' : 'Upload finished: ' + upTotals.done + ' done' + (upTotals.fail ? ', ' + upTotals.fail + ' failed' : '') }));
    upHead.appendChild(btn(left ? 'Cancel' : 'Close', 'ghost', function () { if (left) { upQueue.forEach(function (j) { if (j.st.textContent === 'Waiting') { j.st.textContent = 'Cancelled'; j.st.className = 'st bad'; j.canceled = true; upTotals.fail++; } }); upQueue = []; Object.keys(xhrs).forEach(function (k) { xhrs[k].abort(); }); drawUploads(); } else { el.up.hidden = true; upList.textContent = ''; upTotals = { n: 0, done: 0, fail: 0 }; } }));
  }
  var xhrs = {}, jobId = 0;
  function pump() {
    while (upActive < 3 && upQueue.length) {
      var j = upQueue.shift(); if (j.canceled) continue;
      upActive++; runJob(j);
    }
  }
  function runJob(j) {
    var id = ++jobId, rel = j.f.rel, sub = rel.indexOf('/') >= 0 ? rel.slice(0, rel.lastIndexOf('/')) : '', name = rel.slice(rel.lastIndexOf('/') + 1);
    var row = h('div', { class: 'fm2-upitem' }, h('span', { class: 'nm', text: rel }), h('span', { class: 'sz muted', text: fmtSize(j.f.file.size) }), h('span', { class: 'pb' }, j.bar), j.st);
    upList.appendChild(row); row.scrollIntoView && row.scrollIntoView({ block: 'nearest' });
    var x = new XMLHttpRequest(); xhrs[id] = x;
    x.open('PUT', '/files/upload?' + qs({ site: SITE, p: sub ? join(j.dir, sub) : j.dir, name: name }));
    x.setRequestHeader('X-CSRF-Token', CSRF);
    x.upload.onprogress = function (e) { if (e.lengthComputable) { j.bar.style.width = Math.round(e.loaded / e.total * 100) + '%'; j.st.textContent = Math.round(e.loaded / e.total * 100) + '%'; } };
    var fin = function (ok, msg) {
      delete xhrs[id]; upActive--;
      if (ok) { upTotals.done++; j.st.textContent = 'Done'; j.st.className = 'st good'; j.bar.style.width = '100%'; if (ARCH.test(name) && !sub && j.dir === S.path) row.appendChild(btn('Extract', '', function () { var it = byName(name); if (it) extractDialog(it); else load(S.path, true, true).then(function () { var it2 = byName(name); if (it2) extractDialog(it2); }); })); }
      else { upTotals.fail++; j.st.textContent = msg || 'Failed'; j.st.className = 'st bad'; fail(new Error(rel + ': ' + (msg || 'upload failed'))); }
      drawUploads(); pump();
      if (!upActive && !upQueue.length) load(S.path, true, true);
    };
    x.onload = function () { if (x.status >= 200 && x.status < 300) fin(true); else { var m = ''; try { m = JSON.parse(x.responseText).error; } catch (e) { m = x.status === 403 ? 'Session expired, reload the page' : 'Upload failed (' + x.status + ')'; } fin(false, m); } };
    x.onerror = function () { fin(false, 'Network error'); }; x.onabort = function () { fin(false, 'Cancelled'); };
    j.st.textContent = '0%'; x.send(j.f.file);
  }
  window.addEventListener('beforeunload', function (e) { if (upActive || upQueue.length) { e.preventDefault(); e.returnValue = ''; } });

  // ---------- keyboard ----------
  document.addEventListener('keydown', function (e) {
    if (dialogOpen || e.target.closest && e.target.closest('input,textarea,select')) return;
    var mod = e.ctrlKey || e.metaKey;
    if (e.key === 'Escape') { if (menuOpen) closeMenu(); else clearSel(); }
    else if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); selectAll(); }
    else if (mod && e.key.toLowerCase() === 'c' && S.sel.size) { e.preventDefault(); doCopy(); }
    else if (mod && e.key.toLowerCase() === 'x' && S.sel.size) { e.preventDefault(); doCut(); }
    else if (mod && e.key.toLowerCase() === 'v' && clip) { e.preventDefault(); pasteInto(S.path); }
    else if (e.key === 'Delete' && S.sel.size) { e.preventDefault(); doDelete(); }
    else if (e.key === 'F2' && S.sel.size === 1) { e.preventDefault(); doRename(selItems()[0]); }
    else if (e.key === 'Enter' && S.sel.size === 1) { e.preventDefault(); openItem(selItems()[0]); }
    else if (e.key === 'Backspace' && S.path !== '/') { e.preventDefault(); load(parentOf(S.path)); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      var list = S.found || sorted(); if (!list.length) return; e.preventDefault();
      var i = list.findIndex(function (x) { return x.n === S.last; }); i = e.key === 'ArrowDown' ? Math.min(list.length - 1, i + 1) : Math.max(0, i < 0 ? 0 : i - 1);
      if (!e.shiftKey) S.sel.clear(); S.sel.add(list[i].n); S.last = list[i].n; paintSel();
      var r = el.list.querySelector('.it[data-name="' + (window.CSS && CSS.escape ? CSS.escape(list[i].n) : list[i].n.replace(/["\\]/g, '\\$&')) + '"]'); if (r && r.scrollIntoView) r.scrollIntoView({ block: 'nearest' });
    }
  });

  load(root.dataset.start || '/', false, true);
  try { history.replaceState({ p: root.dataset.start || '/' }, '', location.href); } catch (e) {}
})();
