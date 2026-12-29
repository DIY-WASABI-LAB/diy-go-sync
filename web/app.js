(function () {
  'use strict';

  var APP_NAME = 'DIY-GO-同步端';
  var DEFAULT_NAME = APP_NAME;
  var SETTINGS_KEY = 'diygo.sync.win.v1';
  var MANIFEST_URL = '/api/link-endpoints';
  var FALLBACK_ENDPOINTS = ['wss://sig.jiemoai.work/link', 'wss://jiemoai.work/link'];
  var TARGET_MODEL = 'dsh-screen';
  var AD_API_URL = '/api/loader-ad';
  var AD_REFRESH_MS = 60000;
  var AD_TIMEOUT_MS = 6000;
  var LOCAL_HUB_BASE = 'http://127.0.0.1:1237';
  var LOCAL_PLUGIN_BASE = 'http://127.0.0.1:18780';
  var LOCAL_PROVIDERS = [
    { label: '本机 DSH 插件', base: LOCAL_PLUGIN_BASE },
    { label: '本机装载器 API Hub', base: LOCAL_HUB_BASE }
  ];
  var REQ_CHUNK = 16384;
  var MAX_REQ = Infinity;
  var MAX_RSP = Infinity;
  /* P2P info scheduling (1.3.3 perf test): the loader gateway used to serialize
     every /api/chat on a slot. Keep light info calls concurrent (bounded),
     preserve per-stream ordering, let cancel/close through and park bulky
     resource loads in a separate single-slot lane. Limits are tunable and
     match the Android client (3 first, step to 4 after stress tests). */
  var P2P_INFO_HIGH_LIMIT = 3;
  var P2P_INFO_LOW_LIMIT = 1;
  var P2P_INFO_QUEUE_LIMIT = 40;
  var P2P_INFO_DIRECT_ACTIONS = { streamCancel: 1, streamClose: 1 };
  var P2P_INFO_LOW_ACTIONS = { webBundle: 1, webFetch: 1 };
  var P2P_INFO_ORDERED_ACTIONS = { streamPoll: 1, streamSend: 1, streamEnd: 1 };
  /* P2P request chunking backpressure: keep DataChannel bufferedAmount under a
     high-water mark and resume below a low-water mark (aligned with Android
     client: 512 KiB high / 256 KiB low). */
  var P2P_SEND_HIGH_WATER = 512 * 1024;
  var P2P_SEND_LOW_WATER = 256 * 1024;
  var P2P_SEND_RETRY_MS = 20;
  var JOIN_ROOM_RE = /^[A-Z0-9]{8}$/;
  var NAME_RE = /^[a-z0-9\-_. \u4e00-\u9fa5]{1,20}$/i;
  var KEY_NAMES = {
    Enter: 'Enter', Backspace: 'Backspace', Tab: 'Tab', Escape: 'Escape',
    ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
    PageUp: 'PageUp', PageDown: 'PageDown', Home: 'Home', End: 'End'
  };

  var cfg = { action: 'create', room: '', key: '', name: DEFAULT_NAME, preferLocal: true };
  var state = {
    view: 'connect',
    harnessLoaded: false,
    harnessReload: false,
    transport: '',
    local: {
      checking: false,
      checked: false,
      present: false,
      available: false,
      model: '',
      base: '',
      error: '',
      active: false,
      fails: 0
    },
    starting: false,
    link: null,
    gen: 0,
    linkState: 'idle',
    joined: false,
    peers: {},
    target: '',
    model: '',
    pending: {},
    inputs: [],
    pollTimer: null,
    polling: false,
    pollBusy: false,
    pollAgain: false,
    pollSeq: 0,
    probeTimer: null,
    probeBusy: false,
    probeSeq: 0,
    pairActive: false,
    pairCode: '',
    pairExpiresAt: 0,
    pairId: '',
    pairExpired: false,
    pairRetryTimer: null,
    pairCountdownTimer: null,
    deviceId: '',
    fatal: false,
    lastError: '',
    frameW: 0,
    frameH: 0,
    frameSeq: 0,
    displayedSeq: 0,
    frameLoad: 0,
    hasFrame: false,
    forceNext: true,
    viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
    settingsOpen: false,
    overlayVisible: false,
    hintShown: false,
    drag: null,
    scrollAccum: null,
    scrollTimer: null,
    resizeTimer: null,
    hintTimer: null,
    toastTimer: null,
    inputErrorShown: '',
    ad: {
      visible: false,
      loaded: false,
      signature: '',
      slotCount: 0,
      seq: 0,
      timer: null,
      imageTimer: null,
      imageSlides: 0,
      imageIndex: 0,
      dismissed: false
    }
  };

  var els = {};
  var composing = false;
  var supported = false;
  var localPending = {};
  var localRequestSeq = 0;
  var secretPending = {};
  var secretRequestSeq = 0;
  var cfgSaveSeq = 0;
  var autoConnect = { userPaused: false, p2pStarted: false, localTimer: 0 };
  var endpointCache = { list: [], at: 0 };
  var endpointFetchPromise = null;
  var ENDPOINT_CACHE_MS = 60000;
  var titlebarMenuOpen = '';
  var titlebarDrag = { down: false, moved: false, x: 0, y: 0 };

  function harnessDocument() {
    try {
      if (els.harnessFrame && els.harnessFrame.contentDocument) return els.harnessFrame.contentDocument;
    } catch (e) {}
    return null;
  }
  function postWindowMessage(message) {
    if (typeof bridge === 'function') bridge(message);
  }
  function closeTitlebarMenu() {
    if (els.menuPopup) els.menuPopup.classList.add('hidden');
    if (els.appMenuBtn) els.appMenuBtn.setAttribute('aria-expanded', 'false');
    if (els.editMenuBtn) els.editMenuBtn.setAttribute('aria-expanded', 'false');
    titlebarMenuOpen = '';
  }
  function runEditCommand(command) {
    try {
      var doc = harnessDocument() || document;
      if (doc && typeof doc.execCommand === 'function') doc.execCommand(command, false, null);
    } catch (e) {}
  }
  function titlebarMenuItems(which) {
    if (which === 'application') {
      return [
        { label: '关于 DeepSeek Harness', action: function () { showAboutDialog(); } },
        { separator: true },
        { label: '退出', action: function () { postWindowMessage('window-close'); } }
      ];
    }
    return [
      { label: '撤销', shortcut: 'Ctrl+Z', action: function () { runEditCommand('undo'); } },
      { label: '重做', shortcut: 'Ctrl+Y', action: function () { runEditCommand('redo'); } },
      { separator: true },
      { label: '剪切', shortcut: 'Ctrl+X', action: function () { runEditCommand('cut'); } },
      { label: '复制', shortcut: 'Ctrl+C', action: function () { runEditCommand('copy'); } },
      { label: '粘贴', shortcut: 'Ctrl+V', action: function () { runEditCommand('paste'); } },
      { label: '删除', shortcut: 'Del', action: function () { runEditCommand('delete'); } },
      { separator: true },
      { label: '全选', shortcut: 'Ctrl+A', action: function () { runEditCommand('selectAll'); } }
    ];
  }
  function showTitlebarMenu(which, anchorEl) {
    if (!els.menuPopup) return;
    if (titlebarMenuOpen === which) { closeTitlebarMenu(); return; }
    closeTitlebarMenu();
    while (els.menuPopup.firstChild) els.menuPopup.removeChild(els.menuPopup.firstChild);
    titlebarMenuItems(which).forEach(function (item) {
      if (item.separator) {
        var sep = document.createElement('div');
        sep.className = 'dsh-menu-sep';
        els.menuPopup.appendChild(sep);
        return;
      }
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'dsh-menu-item';
      button.setAttribute('role', 'menuitem');
      var label = document.createElement('span');
      label.textContent = item.label;
      button.appendChild(label);
      if (item.shortcut) {
        var sc = document.createElement('span');
        sc.className = 'dsh-menu-shortcut';
        sc.textContent = item.shortcut;
        button.appendChild(sc);
      }
      button.addEventListener('mousedown', function (e) { e.preventDefault(); });
      button.addEventListener('click', function () {
        closeTitlebarMenu();
        try { item.action(); } catch (e) {}
      });
      els.menuPopup.appendChild(button);
    });
    var rect = anchorEl.getBoundingClientRect();
    els.menuPopup.style.left = Math.max(6, Math.round(rect.left)) + 'px';
    els.menuPopup.style.top = Math.round(rect.bottom + 2) + 'px';
    els.menuPopup.classList.remove('hidden');
    anchorEl.setAttribute('aria-expanded', 'true');
    titlebarMenuOpen = which;
  }
  function showAboutDialog() {
    if (!els.aboutDialog) return;
    try {
      var doc = harnessDocument();
      var boot = doc && doc.defaultView && doc.defaultView.__DSH_BOOT__;
      var version = boot && boot.release && boot.release.version;
      if (version && els.aboutHarnessVersion) els.aboutHarnessVersion.textContent = String(version);
    } catch (e) {}
    els.aboutDialog.classList.remove('hidden');
  }
  function hideAboutDialog() {
    if (els.aboutDialog) els.aboutDialog.classList.add('hidden');
  }
  function syncHarnessTheme() {
    try {
      if (state.view !== 'cast') {
        if (els.syncTopbar) els.syncTopbar.classList.remove('is-dark');
        return;
      }
      var doc = harnessDocument();
      if (!doc || !doc.body) return;
      var dark = doc.body.hasAttribute('data-ds-dark-theme')
        || doc.body.hasAttribute('data-ds-theme-dark')
        || /dark/.test(doc.body.getAttribute('data-ds-theme-source') || '');
      if (els.syncTopbar) els.syncTopbar.classList.toggle('is-dark', dark);
    } catch (e) {}
  }
  function syncHarnessTitlebarOffset() {
    try {
      if (!els.syncTopbar || state.view !== 'cast') return;
      var doc = harnessDocument();
      if (!doc || !doc.documentElement) return;
      var offset = '';
      try {
        offset = doc.defaultView.getComputedStyle(doc.documentElement).getPropertyValue('--dsh-windows-menu-start').trim();
      } catch (e) {}
      if (!/^[0-9.]+px$/.test(offset)) {
        offset = doc.querySelector && doc.querySelector('[data-sidebar-collapsed="true"]') ? '84px' : '48px';
      }
      els.syncTopbar.style.paddingLeft = offset;
    } catch (e) {}
  }
  function bindTitlebar() {
    if (els.appMenuBtn) {
      els.appMenuBtn.addEventListener('mousedown', function (e) { e.preventDefault(); });
      els.appMenuBtn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        showTitlebarMenu('application', els.appMenuBtn);
      });
    }
    if (els.editMenuBtn) {
      els.editMenuBtn.addEventListener('mousedown', function (e) { e.preventDefault(); });
      els.editMenuBtn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        showTitlebarMenu('edit', els.editMenuBtn);
      });
    }
    if (els.menuPopup) els.menuPopup.addEventListener('mousedown', function (e) { e.preventDefault(); });
    document.addEventListener('mousedown', function (e) {
      if (!titlebarMenuOpen) return;
      var target = e.target;
      if (target && target.closest && (target.closest('#dshMenuPopup') || target.closest('#dshAppMenuBtn') || target.closest('#dshEditMenuBtn'))) return;
      closeTitlebarMenu();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && titlebarMenuOpen) closeTitlebarMenu();
    });
    if (els.winMinBtn) els.winMinBtn.addEventListener('click', function () { postWindowMessage('window-minimize'); });
    if (els.winMaxBtn) els.winMaxBtn.addEventListener('click', function () { postWindowMessage('window-maximize-toggle'); });
    if (els.winCloseBtn) els.winCloseBtn.addEventListener('click', function () { postWindowMessage('window-close'); });
    if (els.titlebarDrag) {
      els.titlebarDrag.addEventListener('pointerdown', function (e) {
        if (e.button !== 0) return;
        titlebarDrag = { down: true, moved: false, x: e.clientX, y: e.clientY };
        try { els.titlebarDrag.setPointerCapture(e.pointerId); } catch (err) {}
        e.preventDefault();
      });
      els.titlebarDrag.addEventListener('pointermove', function (e) {
        if (!titlebarDrag.down || titlebarDrag.moved) return;
        if (Math.abs(e.clientX - titlebarDrag.x) + Math.abs(e.clientY - titlebarDrag.y) < 4) return;
        titlebarDrag.moved = true;
        titlebarDrag.down = false;
        try { els.titlebarDrag.releasePointerCapture(e.pointerId); } catch (err) {}
        postWindowMessage('titlebar-drag');
      });
      function endTitlebarDrag() { titlebarDrag.down = false; }
      els.titlebarDrag.addEventListener('pointerup', endTitlebarDrag);
      els.titlebarDrag.addEventListener('pointercancel', endTitlebarDrag);
      els.titlebarDrag.addEventListener('dblclick', function () { postWindowMessage('window-maximize-toggle'); });
    }
    if (els.aboutCloseBtn) els.aboutCloseBtn.addEventListener('click', hideAboutDialog);
    if (els.aboutShade) els.aboutShade.addEventListener('click', hideAboutDialog);
    document.querySelectorAll('[data-resize]').forEach(function (handle) {
      handle.addEventListener('pointerdown', function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        postWindowMessage('window-resize|' + handle.getAttribute('data-resize'));
      });
    });
  }
  function $(id) { return document.getElementById(id); }
  function now() { return Date.now(); }
  function cleanText(value, max) {
    return String(value == null ? '' : value).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max || 80);
  }
  function normPeer(value) { return String(value == null ? '' : value).trim().toUpperCase(); }
  function formatCode(value) {
    var s = String(value == null ? '' : value).toUpperCase().replace(/[^A-Z2-7]/g, '');
    if (s.length === 8) return s.slice(0, 4) + '-' + s.slice(4);
    return s;
  }
  function normalizeRoom(value) {
    if (window.WasabiLinkPC && typeof window.WasabiLinkPC.normalizeRoom === 'function') {
      return window.WasabiLinkPC.normalizeRoom(value);
    }
    return String(value == null ? '' : value).trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
  }
  function normalizeJoinRoom(value) {
    return String(value == null ? '' : value).trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  }
  function validJoinRoom(value) { return JOIN_ROOM_RE.test(normalizeJoinRoom(value)); }
  function normalizeKey(value) {
    if (window.WasabiLinkPC && typeof window.WasabiLinkPC.normalizeKey === 'function') {
      return window.WasabiLinkPC.normalizeKey(value);
    }
    return String(value == null ? '' : value).trim().toUpperCase();
  }
  function validKey(value) {
    if (window.WasabiLinkPC && typeof window.WasabiLinkPC.isValidKey === 'function') {
      return window.WasabiLinkPC.isValidKey(normalizeKey(value));
    }
    return /^[A-Z0-9]{4,32}$/.test(normalizeKey(value));
  }
  function normalizeName(value) {
    return String(value == null ? '' : value).trim().slice(0, 20);
  }
  function validName(value) { return NAME_RE.test(normalizeName(value)); }
  function makeError(message, code) {
    var e = new Error(String(message || 'unknown error'));
    e.code = code || '';
    return e;
  }
  function makeReqId() {
    return 'q' + now().toString(36) + Math.random().toString(36).slice(2, 7);
  }
  function utf8Len(value) { return new TextEncoder().encode(String(value)).length; }

  function hasLocalBridge() {
    return !!(window.chrome && window.chrome.webview &&
      typeof window.chrome.webview.postMessage === 'function' &&
      typeof window.chrome.webview.addEventListener === 'function');
  }
  function isLocalActive() {
    return state.transport === 'local' && !!state.local.active;
  }
  function bytesToBase64(bytes) {
    var raw = '';
    for (var i = 0; i < bytes.length; i++) raw += String.fromCharCode(bytes[i]);
    return btoa(raw);
  }
  function utf8ToBase64(value) {
    return bytesToBase64(new TextEncoder().encode(String(value == null ? '' : value)));
  }
  function base64ToUtf8(value) {
    return new TextDecoder('utf-8').decode(base64ToBytes(String(value || '')));
  }
  function downloadBegin(id, name, mime) {
    try {
      bridge('download-begin|' + String(id || '') + '|' + utf8ToBase64(String(name || 'download.bin')) +
        '|' + utf8ToBase64(String(mime || 'application/octet-stream')));
    } catch (e) {}
  }
  function downloadAppend(id, chunk) {
    try {
      bridge('download-chunk|' + String(id || '') + '|' + String(chunk || ''));
    } catch (e) {}
  }
  function downloadEnd(id, ok, message) {
    try {
      bridge('download-end|' + String(id || '') + '|' + (ok ? '1' : '0') + '|' + utf8ToBase64(String(message || '')));
    } catch (e) {}
  }
  function localErrorText(res) {
    try {
      if (res && res.json && res.json.error) {
        if (typeof res.json.error === 'string') return res.json.error;
        return String(res.json.error.message || res.json.error.type || res.json.error.code || '');
      }
    } catch (e) {}
    return res && res.text ? String(res.text).slice(0, 200) : '';
  }
  function pickLocalModel(payload) {
    var ids = collectModelIds(payload);
    var exact = ids.filter(function (id) { return String(id).toLowerCase() === TARGET_MODEL; })[0];
    if (exact) return exact;
    var named = ids.filter(function (id) { return /(^|:)dsh-screen$/i.test(String(id)); })[0];
    return named || '';
  }

  function logLine(message) {
    var text = '[' + new Date().toTimeString().slice(0, 8) + '] ' + String(message == null ? '' : message);
    try { console.log('[DIY-GO-同步端] ' + message); } catch (e) {}
    if (!els.logBox) return;
    els.logBox.appendChild(document.createTextNode(text + '\n'));
    var lines = els.logBox.textContent.split('\n');
    if (lines.length > 180) {
      els.logBox.textContent = lines.slice(lines.length - 150).join('\n') + '\n';
    }
    try { els.logBox.scrollTop = els.logBox.scrollHeight; } catch (e) {}
  }

  function setStatus(text, kind) {
    if (!els.connectStatus) return;
    els.connectStatus.textContent = String(text == null ? '' : text);
    els.connectStatus.className = 'status-box' + (kind ? ' ' + kind : '');
  }
  function setBadge(text, kind) {
    if (!els.linkBadge) return;
    els.linkBadge.textContent = String(text == null ? '' : text);
    els.linkBadge.className = 'badge' + (kind ? ' ' + kind : '');
  }
  function showCastToast(text, ms) {
    if (!els.castToast) return;
    els.castToast.textContent = String(text == null ? '' : text);
    els.castToast.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () {
      els.castToast.classList.add('hidden');
    }, typeof ms === 'number' ? ms : 2600);
  }
  function notify(message) {
    if (state.view === 'cast') showCastToast(message);
    else setStatus(message, 'warn');
  }

  function supportsP2P() {
    return !!(window.WasabiId47 && window.WasabiLinkPC && window.RTCPeerConnection &&
      window.crypto && window.crypto.subtle &&
      typeof window.WasabiId47.createFrame === 'function' &&
      typeof window.WasabiId47.joinFrame === 'function');
  }
  function isPeerConnected(pid) {
    var p = state.peers[pid];
    if (p && p.connected) return true;
    try {
      return !!(state.link && typeof state.link.peerInfo === 'function' &&
        state.link.peerInfo(pid) && state.link.peerInfo(pid).connected);
    } catch (e) { return false; }
  }
  function connectedPeerIds() {
    var out = [];
    Object.keys(state.peers).forEach(function (pid) {
      if (state.peers[pid] && state.peers[pid].connected) out.push(pid);
    });
    return out;
  }
  function peerLabel(pid) {
    var p = state.peers[pid];
    if (p && p.name) return p.name;
    if (p && p.siteTitle) return p.siteTitle;
    return pid;
  }
  function clearPeers() {
    state.peers = {};
  }
  function markPeersDisconnected() {
    Object.keys(state.peers).forEach(function (pid) {
      state.peers[pid].connected = false;
    });
  }
  function ensurePeer(pid) {
    var id = normPeer(pid);
    if (!id) return null;
    if (!state.peers[id]) state.peers[id] = { id: id, connected: false, name: '', siteTitle: '', siteEntry: '', deviceId: '' };
    return state.peers[id];
  }

  function canInteract() {
    if (state.view !== 'cast' || state.pairActive || state.settingsOpen || state.overlayVisible) return false;
    if (isLocalActive()) return !!state.local.model && state.hasFrame;
    return state.hasFrame && state.joined && !!state.target && !!state.model && isPeerConnected(state.target);
  }
  function canPollNow() {
    if (state.view !== 'cast' || state.pairActive) return false;
    if (isLocalActive()) return !!state.local.model;
    return state.joined && !!state.link && !!state.target && !!state.model && isPeerConnected(state.target);
  }
  function canSendInput() {
    if (state.view !== 'cast' || state.pairActive) return false;
    if (isLocalActive()) return !!state.local.model;
    return state.joined && !!state.target && !!state.model && isPeerConnected(state.target);
  }
  function focusCapture() {
    if (!canInteract() || !els.keyCapture) return;
    try { els.keyCapture.focus({ preventScroll: true }); } catch (e) { try { els.keyCapture.focus(); } catch (e2) {} }
  }
  function blurCapture() {
    if (els.keyCapture && document.activeElement === els.keyCapture) {
      try { els.keyCapture.blur(); } catch (e) {}
    }
  }

  async function loadCfg() {
    var migratedPlain = false;
    try {
      var raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) return;
      var obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        var action = obj.action === 'join' ? 'join' : 'create';
        var room = normalizeJoinRoom(obj.room || '');
        var key = '';
        if (obj.keyEnc && typeof obj.keyEnc === 'string') {
          try { key = normalizeKey(await unsealText(obj.keyEnc)); } catch (e0) { key = ''; }
          if (key && !validKey(key)) key = '';
        } else if (obj.key && typeof obj.key === 'string') {
          // 旧版明文 key 只读入内存，随后立刻用 DPAPI 密文替换，不再明文落盘。
          key = normalizeKey(obj.key);
          if (key && !validKey(key)) key = '';
          migratedPlain = true;
        }
        if (action === 'join') {
          if (!validJoinRoom(room) || !validKey(key)) { action = 'create'; room = ''; }
        } else if (room && !validJoinRoom(room)) {
          room = '';
        }
        cfg.action = action;
        cfg.room = room;
        cfg.key = key;
        var n = normalizeName(obj.name || '');
        cfg.name = validName(n) ? n : DEFAULT_NAME;
        cfg.preferLocal = obj.preferLocal !== false;
        if (migratedPlain) {
          try {
            localStorage.setItem(SETTINGS_KEY, JSON.stringify({
              action: cfg.action, room: cfg.room, name: cfg.name, preferLocal: cfg.preferLocal
            }));
          } catch (e1) {}
          if (cfg.key) saveCfg();
        }
      }
    } catch (e) {}
  }
  function saveCfg() {
    var seq = ++cfgSaveSeq;
    var base = { action: cfg.action, room: cfg.room, name: cfg.name, preferLocal: cfg.preferLocal !== false };
    var keyVal = cfg.key;
    if (!keyVal || !hasLocalBridge()) {
      try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(base)); } catch (e) {}
      return;
    }
    sealText(keyVal).then(function (enc) {
      if (seq !== cfgSaveSeq) return;
      try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify({
          action: base.action, room: base.room, name: base.name, preferLocal: base.preferLocal, keyEnc: enc
        }));
      } catch (e) {}
    }).catch(function () {
      if (seq !== cfgSaveSeq) return;
      // 加密失败时宁可不持久化 Key，也不写明文。
      try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(base)); } catch (e) {}
    });
  }
  function syncActionUI() {
    var join = cfg.action === 'join';
    if (els.actionCreate) els.actionCreate.checked = !join;
    if (els.actionJoin) els.actionJoin.checked = join;
    if (els.roomField) els.roomField.classList.toggle('hidden', !join);
    if (els.keyLabel) els.keyLabel.textContent = join ? '房间 Key（必填）' : '房间 Key（可选）';
    if (els.keyInput) els.keyInput.placeholder = join ? '4–32 位大写字母/数字' : '留空由服务器生成';
  }
  function syncP2PInputs() {
    if (els.roomInput) els.roomInput.value = cfg.room;
    if (els.keyInput) els.keyInput.value = cfg.key;
    if (els.nameInput) els.nameInput.value = cfg.name;
    syncActionUI();
  }
  function updateRoomResult() {
    if (!els.roomResult) return;
    var visible = !!(state.joined && state.link && cfg.room && cfg.key);
    els.roomResult.classList.toggle('hidden', !visible);
    if (visible) {
      if (els.resultRoom) els.resultRoom.textContent = cfg.room;
      if (els.resultKey) els.resultKey.textContent = cfg.key;
    }
  }
  function copyValue(text, btn) {
    if (!text) return;
    function done(ok) {
      if (btn) {
        var old = btn.textContent;
        btn.textContent = ok ? '已复制' : '复制失败';
        setTimeout(function () { try { btn.textContent = old; } catch (e) {} }, 1500);
      }
      logLine(ok ? '已复制到剪贴板' : '复制失败，请手动选择文字复制');
    }
    function fallback() {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        done(!!ok);
      } catch (e) { done(false); }
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { done(true); }, function () { fallback(); });
      } else fallback();
    } catch (e) { fallback(); }
  }

  function updatePanelInfo() {
    if (els.panelMode) els.panelMode.textContent = isLocalActive() ? '本机 DSH（本地连接）' : 'P2P 电脑端点';
    if (els.panelRoom) els.panelRoom.textContent = state.link ? (cfg.room || '—') : (isLocalActive() ? '本地借用（不使用房间）' : '—');
    if (els.panelKey) els.panelKey.textContent = state.link ? (cfg.key || '—') : '—';
    if (els.panelName) els.panelName.textContent = cfg.name || DEFAULT_NAME;
    if (els.panelTarget) els.panelTarget.textContent = isLocalActive() ? ('本机 DSH / ' + state.local.model) : (state.target ? (peerLabel(state.target) + (state.model ? ' / ' + state.model : '')) : '—');
    if (els.panelDeviceId) els.panelDeviceId.textContent = state.deviceId || '读取中…';
    if (els.settingsSimpleStatus) {
      var simple = '已连接，可直接查看和发送会话。';
      if (state.view === 'connect') simple = '这里会自动检测并连接本机 DSH；只有首次使用 P2P 或换房间时才需要修改连接信息。';
      else if (state.starting || (state.link && !state.joined)) simple = '正在自动连接，请稍候；通常不需要修改任何设置。';
      else if (!isLocalActive() && !state.link) simple = '尚未连接。返回连接页后可保持默认自动检测，或按页面提示使用 P2P。';
      els.settingsSimpleStatus.textContent = simple;
    }
    if (els.disconnectPanelBtn) {
      // Even when P2P signaling is not connected (or the link dropped), the
      // user must always be able to return to the main/connect page.
      var inCast = state.view === 'cast';
      var connectedNow = !!(state.link || state.local.active);
      els.disconnectPanelBtn.classList.toggle('hidden', !inCast);
      els.disconnectPanelBtn.textContent = connectedNow ? '断开并返回主页面' : '返回主页面';
    }
    if (els.reloadDshBtn) els.reloadDshBtn.classList.toggle('hidden', state.view !== 'cast');
  }
  function updateUI() {
    if (els.app) els.app.classList.toggle('is-harness', state.view === 'cast');
    if (els.syncTopbar) {
      els.syncTopbar.classList.toggle('is-connected', !!(state.local.active || (state.link && state.joined)));
      els.syncTopbar.classList.toggle('is-over-harness', state.view === 'cast');
      if (state.view !== 'cast') {
        els.syncTopbar.classList.remove('is-dark');
        els.syncTopbar.style.paddingLeft = '48px';
      }
    }
    if (els.fullHarnessBtn) els.fullHarnessBtn.classList.toggle('hidden', !isLocalActive());
    if (els.globalConnState) {
      var autoText = '正在自动连接…';
      if (state.local.active) autoText = '已连接本机 DSH';
      else if (state.link && state.joined && state.target) autoText = '已连接 DSH';
      else if (state.link && state.joined) autoText = '已进入房间，正在寻找 DSH…';
      else if (state.link) autoText = '正在连接房间…';
      else if (state.view === 'connect' && autoConnect.userPaused) autoText = '已断开；点「连接」可恢复';
      else if (!state.local.checking && state.local.available) autoText = '发现本机 DSH，准备自动连接';
      els.globalConnState.textContent = autoText;
    }
    var p2pActive = !!(state.starting || state.link);
    var active = !!(p2pActive || state.local.active);
    var busy = !!(active || state.local.checking);
    if (els.actionCreate) els.actionCreate.disabled = busy;
    if (els.actionJoin) els.actionJoin.disabled = busy;
    if (els.roomInput) els.roomInput.disabled = busy;
    if (els.keyInput) els.keyInput.disabled = busy;
    if (els.nameInput) els.nameInput.disabled = busy;
    if (els.preferLocalCheck) {
      els.preferLocalCheck.checked = cfg.preferLocal !== false;
      els.preferLocalCheck.disabled = busy;
    }
    if (els.localRefreshBtn) els.localRefreshBtn.disabled = busy || !hasLocalBridge();
    var canLocal = hasLocalBridge() && cfg.preferLocal !== false && state.local.available;
    if (els.connectBtn) {
      els.connectBtn.disabled = busy || (!canLocal && !supported);
      var label = '连接';
      if (state.local.checking) label = '检测本机 DSH…';
      else if (state.starting) label = '连接中…';
      else if (state.link && !state.joined) label = '连接中…';
      else if (state.link) label = '已连接';
      else if (state.local.active) label = '本机 DSH 已连接';
      else if (canLocal) label = '连接本机 DSH';
      else if (cfg.action === 'join') label = '加入房间并连接';
      else label = '创建房间并连接';
      els.connectBtn.textContent = label;
    }
    if (els.disconnectBtn) {
      els.disconnectBtn.hidden = !active;
      els.disconnectBtn.textContent = '取消 / 断开';
    }
    if (els.pairContinueBtn) els.pairContinueBtn.disabled = !state.pairActive;

    var badge = '未连接', kind = '';
    if (state.local.checking) { badge = '检测本机 DSH'; kind = 'warn'; }
    else if (isLocalActive()) { badge = '已连接本机 DSH'; kind = 'ok'; }
    else if (state.pairActive) { badge = '等待手机授权'; kind = 'warn'; }
    else if (state.fatal) { badge = '连接异常'; kind = 'error'; }
    else if (state.joined) {
      if (state.target) { badge = '已连接 DSH'; kind = 'ok'; }
      else { badge = '已入房'; kind = 'warn'; }
    } else if (state.link || state.starting) { badge = '连接中'; kind = 'warn'; }
    setBadge(badge, kind);

    updateLocalPanel();
    updatePanelInfo();
    syncActionUI();
    updateRoomResult();
    if (els.connectDeviceId) els.connectDeviceId.textContent = state.deviceId || '读取中…';
    if (els.panelDeviceId) els.panelDeviceId.textContent = state.deviceId || '读取中…';
  }

  function updateLocalPanel() {
    if (!els.localPanel) return;
    var bridge = hasLocalBridge();
    var l = state.local;
    var title = '本机 DSH';
    var hint = '本机 dsh-phone-cast 插件（18780）或模型装载器 API Hub（1237）可用时，会自动连接本机 DSH；都没有时使用 P2P（PC 使用 P2P 信令前需先由手机授权）。';
    var cls = '';
    if (!bridge) {
      title = '未启用本机 DSH 检测';
      hint = '当前客户端没有本机 DSH 桥接，将使用 P2P 连接。';
      cls = 'warn';
    } else if (l.checking) {
      title = '正在检测本机 DSH…';
      hint = '查找 127.0.0.1:1237 的 dsh-screen。';
      cls = 'warn';
    } else if (l.available) {
      title = '本机 DSH 可用';
      if (cfg.preferLocal === false) {
        hint = '已发现 ' + l.model + '，但「检测到本机 DSH 时优先借用」未勾选，将走 P2P（首次使用信令需要手机授权）。';
        cls = 'warn';
      } else {
        hint = '已发现 ' + l.model + '。点「连接」直接借用，不需要 P2P 房间，也不需要信令授权。';
        cls = 'ok';
      }
    } else if (l.checked && l.present) {
      title = '本机 DSH 在线，但没有可用的 dsh-screen';
      hint = (l.error || '请确认槽位4已配置并启动 dsh-screen。') + ' 找不到时会使用 P2P。';
      cls = 'warn';
    } else if (l.checked) {
      title = '未发现本机 DSH';
      hint = '将使用 P2P；PC 使用信令前需先由手机 DIY-GO 授权，然后选择创建或加入房间。';
    }
    if (els.localTitle) els.localTitle.textContent = title;
    if (els.localHint) els.localHint.textContent = hint;
    els.localPanel.classList.remove('ok', 'warn', 'error');
    if (cls) els.localPanel.classList.add(cls);
  }

  function refreshConnectHint() {
    if (state.view !== 'connect' || state.starting || state.link || state.local.active) return;
    if (state.local.checking) { setStatus('正在检测本机 DSH…', 'warn'); return; }
    if (cfg.preferLocal !== false && state.local.available) {
      setStatus('本机 DSH 可用（' + state.local.model + '）。点「连接」直接借用；不需要 P2P 房间或信令授权。', 'ok');
      return;
    }
    if (cfg.preferLocal !== false && state.local.checked && !state.local.available) {
      if (!supported) {
        setStatus('本机 DSH 不可用，且当前 WebView2 缺少 P2P 组件。', 'error');
        return;
      }
      setStatus('未发现可用的本机 DSH；PC 首次使用 P2P 信令需先由手机授权，再在 P2P 区创建/加入房间。', '');
      return;
    }
    if (!supported) {
      setStatus('当前 WebView2 缺少 P2P 组件（WebCrypto / WebRTC / SDK 5.0），请更新 Microsoft Edge WebView2 Runtime。', 'error');
      return;
    }
    setStatus('尚未连接；可连接本机 DSH，或在手机授权后于 P2P 区创建/加入房间。', '');
  }

  function localBase() {
    return state.local.base || LOCAL_HUB_BASE;
  }

  function probeLocalProvider(provider) {
    return localRequest('GET', provider.base + '/v1/models', '', 4200).then(function (res) {
      var reachable = !!res && res.status >= 200 && res.status < 300;
      var model = reachable ? pickLocalModel(res.json) : '';
      return {
        ok: !!model,
        present: reachable,
        base: provider.base,
        label: provider.label,
        model: model || '',
        error: model ? '' : (reachable
          ? (localErrorText(res) || '模型列表里没有 dsh-screen')
          : (localErrorText(res) || ('HTTP ' + (res ? res.status : 0))))
      };
    }).catch(function (err) {
      return { ok: false, present: false, base: provider.base, label: provider.label, model: '', error: humanError(err) };
    });
  }

  function probeLocalLoader() {
    if (state.local.checking) return Promise.resolve(state.local);
    if (!hasLocalBridge()) {
      state.local.checked = true;
      state.local.present = false;
      state.local.available = false;
      state.local.model = '';
      state.local.base = '';
      state.local.error = '本地桥接不可用';
      updateUI();
      return Promise.resolve(state.local);
    }
    state.local.checking = true;
    updateUI();
    var attempts = [];

    function probeNext(index) {
      if (index >= LOCAL_PROVIDERS.length) {
        state.local.checking = false;
        state.local.checked = true;
        state.local.present = attempts.some(function (attempt) { return attempt.present; });
        state.local.available = false;
        state.local.model = '';
        state.local.base = '';
        var errors = attempts.filter(function (attempt) { return attempt.error; })
          .map(function (attempt) { return attempt.label + '：' + attempt.error; });
        state.local.error = errors.length ? errors.join('；') : '没有发现可用的本机 DSH';
        updateUI();
        return state.local;
      }
      return probeLocalProvider(LOCAL_PROVIDERS[index]).then(function (attempt) {
        attempts.push(attempt);
        if (attempt.ok) {
          state.local.checking = false;
          state.local.checked = true;
          state.local.present = true;
          state.local.available = true;
          state.local.model = attempt.model;
          state.local.base = attempt.base;
          state.local.error = '';
          updateUI();
          return state.local;
        }
        return probeNext(index + 1);
      });
    }
    return probeNext(0);
  }

  function beginLocalConnection(model, base) {
    archiveSession();
    state.transport = 'local';
    state.local.active = true;
    state.local.fails = 0;
    state.local.model = model;
    state.local.available = true;
    state.local.base = base || state.local.base || LOCAL_HUB_BASE;
    state.local.error = '';
    state.hasFrame = false;
    state.frameW = 0;
    state.frameH = 0;
    state.frameSeq = 0;
    state.displayedSeq = 0;
    state.forceNext = true;
    if (els.screenImg) { try { els.screenImg.removeAttribute('src'); } catch (e) {} }
    if (els.settingsPanel) els.settingsPanel.classList.add('hidden');
    state.settingsOpen = false;
    logLine('连接本机 DSH ' + model + '；不需要 P2P 房间');
    enterCast();
    updateUI();
  }

  function retryLocalConnection() {
    if (state.local.checking) return;
    if (!hasLocalBridge()) {
      showCastOverlay('本机 DSH 不可用', '当前客户端没有本机 DSH 桥接。请返回连接页改用 P2P。', true);
      return;
    }
    stopPolling();
    showCastOverlay('正在检测本机 DSH', '正在确认本机的 dsh-screen…', false);
    probeLocalLoader().then(function (info) {
      if (info && info.available && state.view === 'cast') {
        beginLocalConnection(info.model, info.base);
      } else {
        showCastOverlay('本机 DSH 不可用', info && info.error ? info.error : '没有找到可用的 dsh-screen。请启动本机 DSH 插件 / 装载器，或返回连接页改用 P2P。', true);
      }
    });
  }

  function setDeviceId(id) {
    state.deviceId = String(id || '');
    if (els.connectDeviceId) els.connectDeviceId.textContent = state.deviceId || '不可用';
    if (els.panelDeviceId) els.panelDeviceId.textContent = state.deviceId || '不可用';
    if (els.pairDeviceId && !state.pairId) els.pairDeviceId.textContent = state.deviceId || '不可用';
  }
  function loadDeviceIdentity() {
    if (!window.WasabiId47 || typeof window.WasabiId47.getDeviceId !== 'function') {
      setDeviceId('');
      return;
    }
    try {
      window.WasabiId47.getDeviceId().then(function (id) {
        setDeviceId(id);
      }).catch(function () {
        setDeviceId('');
      });
    } catch (e) { setDeviceId(''); }
  }

  function bridge(message) {
    try {
      if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function') {
        window.chrome.webview.postMessage(message);
        return true;
      }
    } catch (e) {}
    return false;
  }
  function secretRequest(op, dataB64) {
    return new Promise(function (resolve, reject) {
      if (!hasLocalBridge()) {
        reject(makeError('当前客户端没有本机加密桥', 'bridge_missing'));
        return;
      }
      var id = 's' + (++secretRequestSeq) + '-' + now().toString(36);
      var timer = setTimeout(function () {
        if (!secretPending[id]) return;
        delete secretPending[id];
        reject(makeError('本机加密桥超时', 'secret_timeout'));
      }, 5000);
      secretPending[id] = { resolve: resolve, reject: reject, timer: timer };
      if (!bridge('secret-' + String(op || '') + '|' + id + '|' + String(dataB64 || ''))) {
        clearTimeout(timer);
        delete secretPending[id];
        reject(makeError('本机加密桥不可用', 'bridge_missing'));
      }
    });
  }
  function sealText(text) {
    return secretRequest('seal', utf8ToBase64(String(text || '')));
  }
  function unsealText(cipherB64) {
    return secretRequest('unseal', String(cipherB64 || '')).then(function (plainB64) {
      return base64ToUtf8(plainB64);
    });
  }
  function onNativeMessage(event) {
    var data = event && event.data;
    if (typeof data !== 'string') return;
    if (data.indexOf('secret-result|') === 0) {
      var sr = data.split('|');
      var sentry = secretPending[sr[1]];
      if (!sentry) return;
      delete secretPending[sr[1]];
      if (sentry.timer) clearTimeout(sentry.timer);
      if (sr[2] === 'ok') sentry.resolve(sr[3] || '');
      else sentry.reject(makeError('secret bridge failed', 'secret_failed'));
      return;
    }
    if (data.indexOf('window-maximized|') === 0) {
      var maximized = data.slice('window-maximized|'.length) === '1';
      if (els.winMaxBtn) {
        els.winMaxBtn.textContent = maximized ? '\uE923' : '\uE922';
        els.winMaxBtn.setAttribute('aria-label', maximized ? '还原' : '最大化');
        els.winMaxBtn.title = maximized ? '还原' : '最大化';
      }
      return;
    }
    if (data.indexOf('download-result|') === 0) {
      var dlParts = data.split('|');
      var dlOk = dlParts[1] === 'ok';
      var dlName = '';
      try { dlName = base64ToUtf8(dlParts[2] || ''); } catch (e) {}
      showCastToast(dlOk ? (dlName ? '已保存：' + dlName : '下载完成') : ('下载失败：' + (dlName || '写入失败')));
      return;
    }
    var prefix = 'local-http-result|';
    if (data.indexOf(prefix) !== 0) return;
    var parts = data.split('|');
    if (parts.length < 5) return;
    var entry = localPending[parts[1]];
    if (!entry) return;
    delete localPending[parts[1]];
    if (entry.timer) clearTimeout(entry.timer);
    var status = Number(parts[2]) || 0;
    var errorText = '';
    var text = '';
    var json = null;
    try { errorText = base64ToUtf8(parts[3] || ''); } catch (e) {}
    try {
      text = base64ToUtf8(parts[4] || '');
      if (text) json = JSON.parse(text);
    } catch (e) {}
    if (status === 0) {
      entry.reject(makeError(errorText || '无法连接本机 DSH', 'local_offline'));
    } else {
      entry.resolve({ status: status, text: text, json: json, errorText: errorText });
    }
  }
  function bindNativeBridge() {
    try {
      if (window.chrome && window.chrome.webview && typeof window.chrome.webview.addEventListener === 'function') {
        window.chrome.webview.addEventListener('message', onNativeMessage);
      }
    } catch (e) {}
  }
  function localRequest(method, url, body, timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (!hasLocalBridge()) {
        reject(makeError('当前客户端没有本机 DSH 桥接', 'bridge_missing'));
        return;
      }
      var id = 'L' + (++localRequestSeq) + '-' + now().toString(36);
      var timer = setTimeout(function () {
        if (!localPending[id]) return;
        delete localPending[id];
        reject(makeError('等待本机 DSH 超时', 'local_timeout'));
      }, typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 60000);
      localPending[id] = { resolve: resolve, reject: reject, timer: timer };
      var message = 'local-http|' + id + '|' + String(method || 'GET').toUpperCase() + '|' +
        utf8ToBase64(url) + '|' + utf8ToBase64(body == null ? '' : body);
      if (!bridge(message)) {
        clearTimeout(timer);
        delete localPending[id];
        reject(makeError('当前客户端没有本机 DSH 桥接', 'bridge_missing'));
      }
    });
  }
  function toggleFullscreen() {
    if (!bridge('toggle-fullscreen')) {
      try {
        if (document.fullscreenElement) document.exitFullscreen();
        else document.documentElement.requestFullscreen();
      } catch (e) {}
    }
  }
  function harnessStartUrl() {
    return new URL('/harness/index.html', location.href).href;
  }
  function showHarnessLoading() {
    if (els.harnessLoading) els.harnessLoading.classList.remove('hidden');
  }
  function loadHarnessFrame() {
    if (!els.harnessFrame) return;
    state.harnessLoaded = true;
    state.harnessReload = false;
    showHarnessLoading();
    try { els.harnessFrame.src = harnessStartUrl(); } catch (e) {}
  }
  function reloadHarnessFrame() {
    if (!els.harnessFrame) return;
    state.harnessLoaded = false;
    state.harnessReload = true;
    showHarnessLoading();
    try { els.harnessFrame.src = 'about:blank'; } catch (e) {}
    setTimeout(function () { if (state.view === 'cast') startPolling(); }, 30);
  }
  function openFullHarness() {
    if (state.view !== 'cast') {
      showCastToast('尚未连接 DSH');
      return;
    }
    reloadHarnessFrame();
  }

  function openSite() {
    var url = 'https://jiemoai.work/';
    if (!bridge('open-external:' + url)) {
      try { window.open(url, '_blank', 'noopener'); } catch (e) {}
    }
  }

  /* ----------------------------- fixed advertising band ----------------------------- */
  function adPick(obj, names) {
    if (!obj) return '';
    for (var i = 0; i < names.length; i++) {
      var v = obj[names[i]];
      if (v != null) {
        var s = String(v).trim();
        if (s) return s;
      }
    }
    return '';
  }
  function adUrl(value, allowHttp) {
    var s = String(value == null ? '' : value).trim();
    if (!s) return '';
    try {
      var u = new URL(s, location.origin);
      if (u.protocol === 'https:') return u.href;
      if (allowHttp && u.protocol === 'http:') return u.href;
    } catch (e) {}
    return '';
  }
  function adSlots(payload) {
    if (!payload || payload.enabled !== true) return [];
    var raw = Array.isArray(payload.slots) ? payload.slots : [];
    if (!raw.length && (payload.text || payload.url || payload.webUrl)) {
      raw = [{ text: payload.text, url: payload.url, webUrl: payload.webUrl }];
    }
    var limit = payload.mode === 'two' ? 2 : 1;
    raw = raw.slice(0, limit);
    var out = [];
    for (var i = 0; i < raw.length && out.length < limit; i++) {
      var r = raw[i] || {};
      var text = cleanText(adPick(r, ['text']), 240);
      var link = adUrl(adPick(r, ['url', 'link']), true);
      var web = adUrl(adPick(r, ['webUrl', 'web']), false);
      var image = adUrl(adPick(r, ['image', 'img', 'imageUrl', 'imgUrl']), false);
      var kind = web ? 'h5' : image ? 'image' : text ? 'text' : '';
      if (!kind) continue;
      out.push({ kind: kind, text: text, link: link, webUrl: web, image: image });
    }
    return out;
  }
  function adOpenExternal(url) {
    if (!url) return;
    try { window.open(url, '_blank', 'noopener'); } catch (e) {}
  }
  function adImageBanner(payload) {
    var b = payload && payload.imageBanner;
    if (!b || b.enabled !== true || !Array.isArray(b.slides)) return null;
    var out = [];
    for (var i = 0; i < b.slides.length && out.length < 10; i++) {
      var s = b.slides[i] || {};
      var image = adUrl(s.image, false);
      var link = adUrl(s.url, true);
      if (!image || !link) continue;
      out.push({ image: image, url: link, title: cleanText(adPick(s, ['title']), 80) });
    }
    if (!out.length) return null;
    var intervalMs = Number(b.intervalMs);
    if (!(intervalMs > 0)) intervalMs = Number(b.intervalSeconds) * 1000;
    if (!(intervalMs > 0)) intervalMs = 8000;
    intervalMs = Math.max(3000, Math.min(60000, intervalMs));
    return {
      slides: out,
      intervalMs: intervalMs,
      buttonText: cleanText(b.buttonText, 12) || '查看详情'
    };
  }
  function adStopCarousel() {
    if (state.ad.imageTimer) {
      clearInterval(state.ad.imageTimer);
      state.ad.imageTimer = null;
    }
    state.ad.imageSlides = 0;
    state.ad.imageIndex = 0;
  }
  function adRenderImageBanner(banner) {
    adStopCarousel();
    var slides = banner.slides;
    var index = 0;
    var wrapper = document.createElement('div');
    wrapper.className = 'ad-slot ad-imagebanner';
    var imageLink = document.createElement('a');
    imageLink.className = 'ad-image-link';
    imageLink.target = '_blank';
    imageLink.rel = 'noopener noreferrer';
    var image = document.createElement('img');
    image.alt = '广告';
    image.draggable = false;
    imageLink.appendChild(image);
    var cta = document.createElement('button');
    cta.type = 'button';
    cta.className = 'ad-slot-cta';
    cta.textContent = banner.buttonText;
    var dots = document.createElement('div');
    dots.className = 'ad-banner-dots';
    for (var di = 0; di < slides.length; di++) {
      var dot = document.createElement('span');
      if (di === 0) dot.className = 'active';
      dots.appendChild(dot);
    }
    wrapper.appendChild(imageLink);
    wrapper.appendChild(cta);
    if (slides.length > 1) wrapper.appendChild(dots);
    els.adBandInner.appendChild(wrapper);
    function apply(i) {
      var slide = slides[i] || {};
      imageLink.href = slide.url;
      imageLink.title = slide.title || banner.buttonText || '广告';
      image.alt = slide.title || banner.buttonText || '广告';
      image.src = slide.image;
      if (dots.children.length) {
        for (var k = 0; k < dots.children.length; k++) {
          dots.children[k].className = k === i ? 'active' : '';
        }
      }
      state.ad.imageIndex = i;
    }
    cta.addEventListener('click', function () {
      var slide = slides[index];
      if (slide && slide.url) adOpenExternal(slide.url);
    });
    image.addEventListener('error', function () {
      if (!els.adBandInner || !els.adBandInner.contains(wrapper)) return;
      adStopCarousel();
      try { wrapper.remove(); } catch (e) {}
      if (els.adBandInner && els.adBandInner.children.length === 0) adSetVisible(false);
      state.ad.signature = '';
    });
    var hovering = false;
    var focusWithin = false;
    wrapper.addEventListener('mouseenter', function () { hovering = true; });
    wrapper.addEventListener('mouseleave', function () { hovering = false; });
    wrapper.addEventListener('focusin', function () { focusWithin = true; });
    wrapper.addEventListener('focusout', function (ev) {
      if (!wrapper.contains(ev.relatedTarget)) focusWithin = false;
    });
    apply(0);
    state.ad.imageSlides = slides.length;
    if (slides.length > 1) {
      state.ad.imageTimer = setInterval(function () {
        if (!els.adBandInner || !els.adBandInner.contains(wrapper)) return;
        if (document.hidden || hovering || focusWithin) return;
        index = (index + 1) % slides.length;
        apply(index);
      }, banner.intervalMs);
    }
  }
  function adSetVisible(visible) {
    if (!els.adBand) return;
    var on = !!visible;
    var changed = state.ad.visible !== on;
    state.ad.visible = on;
    if (!on) adStopCarousel();
    els.adBand.classList.toggle('hidden', !on);
    if (els.app) els.app.classList.toggle('has-ad', on);
    state.ad.slotCount = on && els.adBandInner ? els.adBandInner.children.length : 0;
    if (changed && state.view === 'cast') handleResize();
  }
  function adMakeSlot(slot) {
    var link = slot.kind !== 'h5' && slot.link;
    var el = document.createElement(link ? 'a' : 'div');
    el.className = 'ad-slot';
    if (link) {
      el.href = slot.link;
      el.target = '_blank';
      el.rel = 'noopener noreferrer';
      el.classList.add('is-clickable');
      el.title = slot.text || '广告';
    }
    if (slot.kind === 'h5') {
      var frame = document.createElement('iframe');
      frame.src = slot.webUrl;
      frame.title = slot.text || '广告';
      frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox');
      frame.referrerPolicy = 'no-referrer';
      el.appendChild(frame);
    } else if (slot.kind === 'image') {
      var image = document.createElement('img');
      image.alt = slot.text || '广告';
      image.draggable = false;
      image.addEventListener('error', function () {
        try { el.remove(); } catch (e) {}
        if (els.adBandInner && els.adBandInner.children.length === 0) adSetVisible(false);
        state.ad.signature = '';
      });
      image.src = slot.image;
      el.appendChild(image);
    } else {
      var text = document.createElement('span');
      text.className = 'ad-slot-text';
      text.textContent = slot.text;
      el.appendChild(text);
    }
    return el;
  }
  function renderLoaderAds(payload) {
    if (!els.adBandInner || state.ad.dismissed) return;
    var hasBanner = !!(payload && Object.prototype.hasOwnProperty.call(payload, 'imageBanner'));
    var banner = hasBanner ? adImageBanner(payload) : null;
    var slots = hasBanner ? [] : adSlots(payload);
    var sig;
    if (hasBanner) {
      sig = JSON.stringify({
        kind: 'imageBanner',
        enabled: !!(payload.imageBanner && payload.imageBanner.enabled === true),
        slides: banner ? banner.slides : [],
        intervalMs: banner ? banner.intervalMs : 0,
        buttonText: banner ? banner.buttonText : ''
      });
    } else {
      sig = JSON.stringify({ kind: 'legacy', enabled: !!(payload && payload.enabled === true), mode: payload && payload.mode, slots: slots });
    }
    if (sig === state.ad.signature) return;
    state.ad.signature = sig;
    adStopCarousel();
    els.adBandInner.textContent = '';
    if (hasBanner) {
      if (!banner) {
        state.ad.slotCount = 0;
        adSetVisible(false);
        return;
      }
      adRenderImageBanner(banner);
      state.ad.slotCount = 1;
      adSetVisible(true);
      return;
    }
    for (var i = 0; i < slots.length; i++) els.adBandInner.appendChild(adMakeSlot(slots[i]));
    state.ad.slotCount = slots.length;
    adSetVisible(slots.length > 0);
  }
  function closeLoaderAds() {
    if (state.ad.dismissed) return;
    state.ad.dismissed = true;
    state.ad.seq++;
    if (state.ad.timer) {
      clearInterval(state.ad.timer);
      state.ad.timer = null;
    }
    adStopCarousel();
    if (els.adBandInner) els.adBandInner.textContent = '';
    state.ad.signature = '';
    state.ad.loaded = false;
    adSetVisible(false);
  }
  function loadLoaderAds() {
    if (state.ad.dismissed) return;
    if (!els.adBandInner || typeof window.fetch !== 'function') { adSetVisible(false); return; }
    var seq = ++state.ad.seq;
    var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { try { controller.abort(); } catch (e) {} }, AD_TIMEOUT_MS) : null;
    var url = AD_API_URL + (AD_API_URL.indexOf('?') >= 0 ? '&' : '?') + 't=' + now();
    fetch(url, {
      cache: 'no-store',
      headers: { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' },
      signal: controller ? controller.signal : undefined
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (payload) {
      if (seq !== state.ad.seq) return;
      state.ad.loaded = true;
      renderLoaderAds(payload);
    }).catch(function () {
      // Keep the last in-memory ad on a transient refresh failure; the first
      // failed load leaves the band hidden.
      if (seq !== state.ad.seq) return;
      if (!state.ad.loaded) adSetVisible(false);
    }).then(function () {
      if (timer) clearTimeout(timer);
    });
  }
  function startLoaderAds() {
    if (state.ad.dismissed) return;
    loadLoaderAds();
    if (state.ad.timer) clearInterval(state.ad.timer);
    state.ad.timer = setInterval(loadLoaderAds, AD_REFRESH_MS);
  }

  /* ----------------------------- modals and views ----------------------------- */
  function showConnectView() {
    state.view = 'connect';
    state.harnessLoaded = false;
    state.harnessReload = false;
    if (els.harnessFrame) {
      try { els.harnessFrame.src = 'about:blank'; } catch (e) {}
    }
    if (els.harnessLoading) els.harnessLoading.classList.add('hidden');
    if (els.connectView) els.connectView.classList.remove('hidden');
    if (els.castView) els.castView.classList.add('hidden');
    if (els.castOverlay) els.castOverlay.classList.add('hidden');
    state.overlayVisible = false;
    if (els.castHint) els.castHint.classList.add('hidden');
    blurCapture();
  }
  function enterCast() {
    state.view = 'cast';
    if (els.connectView) els.connectView.classList.add('hidden');
    if (els.castView) els.castView.classList.remove('hidden');
    state.forceNext = true;
    state.harnessReload = true;
    if (els.castOverlayActions) els.castOverlayActions.classList.add('hidden');
    // The Windows client is a full DeepSeek Harness front end. No custom chat
    // preset is shown; the original DSH UI runs in #harnessFrame and reuses the
    // shell's info bridge (local API Hub or P2P /api/chat).
    updateUI();
    startPolling();
  }
  function showCastOverlay(title, text, actions) {
    if (!els.castOverlay) return;
    if (els.castOverlayTitle) els.castOverlayTitle.textContent = String(title || '');
    if (els.castOverlayText) els.castOverlayText.textContent = String(text || '');
    if (els.castOverlayActions) els.castOverlayActions.classList.remove('hidden');
    if (els.overlayRetryBtn) els.overlayRetryBtn.classList.toggle('hidden', !actions);
    els.castOverlay.classList.remove('hidden');
    state.overlayVisible = true;
    blurCapture();
  }
  function hideCastOverlay() {
    if (els.castOverlay) els.castOverlay.classList.add('hidden');
    state.overlayVisible = false;
    focusCapture();
  }
  function openSettings() {
    if (state.pairActive) return;
    flushCaptionInput();
    state.settingsOpen = true;
    blurCapture();
    updatePanelInfo();
    if (els.settingsPanel) els.settingsPanel.classList.remove('hidden');
    if (els.settingsCloseBtn) {
      try { els.settingsCloseBtn.focus(); } catch (e) {}
    }
  }
  function closeSettings() {
    if (!state.settingsOpen) return;
    state.settingsOpen = false;
    if (els.settingsPanel) els.settingsPanel.classList.add('hidden');
    focusCapture();
  }
  function toggleSettings() {
    if (state.settingsOpen) closeSettings();
    else openSettings();
  }

  /* ----------------------------- PC signaling authorization ----------------------------- */
  function showPairGate() {
    if (!els.pairGate) return;
    if (els.pairCode) els.pairCode.textContent = state.pairCode || '----';
    if (els.pairDeviceId) els.pairDeviceId.textContent = state.pairId || state.deviceId || '—';
    els.pairGate.classList.remove('hidden');
    blurCapture();
    if (els.pairContinueBtn) {
      try { els.pairContinueBtn.focus(); } catch (e) {}
    }
    updatePairCountdown();
  }
  function hidePairGate() {
    if (els.pairGate) els.pairGate.classList.add('hidden');
  }
  function stopPairTimers() {
    clearInterval(state.pairRetryTimer);
    clearInterval(state.pairCountdownTimer);
    state.pairRetryTimer = null;
    state.pairCountdownTimer = null;
  }
  function stopPairGate() {
    stopPairTimers();
    state.pairActive = false;
    state.pairCode = '';
    state.pairExpiresAt = 0;
    state.pairId = '';
    state.pairExpired = false;
    hidePairGate();
  }
  function updatePairCountdown() {
    if (!state.pairActive) return;
    var left = Math.max(0, Math.ceil((state.pairExpiresAt - now()) / 1000));
    if (els.pairCountdown) {
      if (left <= 0) els.pairCountdown.textContent = '授权码已过期，正在获取新码…';
      else {
        var m = Math.floor(left / 60), s = left % 60;
        els.pairCountdown.textContent = '有效期 ' + m + ':' + (s < 10 ? '0' : '') + s;
      }
    }
    if (left <= 0 && !state.pairExpired) {
      state.pairExpired = true;
      tryPairReconnect();
    }
  }
  function startPairTimers() {
    if (!state.pairRetryTimer) {
      state.pairRetryTimer = setInterval(function () {
        if (!state.pairActive || !state.link || state.joined) return;
        tryPairReconnect();
      }, 5000);
    }
    if (!state.pairCountdownTimer) {
      state.pairCountdownTimer = setInterval(updatePairCountdown, 1000);
    }
    updatePairCountdown();
  }
  function beginPair(m) {
    if (!state.link) return;
    var ttl = Number(m.pair_ttl) || 300;
    state.pairActive = true;
    state.pairCode = formatCode(m.pair_code);
    state.pairExpiresAt = now() + ttl * 1000;
    state.pairExpired = false;
    state.pairId = String(m.pc_id || state.pairId || state.deviceId || '');
    state.fatal = false;
    state.lastError = '';
    state.joined = false;
    stopPolling();
    cancelProbe();
    clearTarget();
    clearPeers();
    failAllPending(makeError('等待手机授权', 'pair_required'));
    state.inputs = [];
    state.forceNext = true;
    if (state.view === 'cast') {
      showCastOverlay('等待手机授权', 'PC 使用信令前必须先由手机授权。请在手机 DIY-GO 的「管理电脑授权」输入授权码。', false);
    } else {
      setStatus('PC 使用信令前需要手机授权；请在手机授权后继续…', 'warn');
    }
    showPairGate();
    startPairTimers();
    updateUI();
    logLine('收到 8 位授权码，等待手机批准这台 PC 使用信令');
  }
  function tryPairReconnect() {
    if (!state.pairActive || !state.link || state.joined) return;
    try { state.link.reconnect(); }
    catch (e) { logLine('授权重试失败：' + (e && e.message ? e.message : e)); }
  }
  function pairContinue() {
    if (!state.pairActive) return;
    logLine('正在检查手机授权…');
    tryPairReconnect();
  }
  function pairCancel() {
    stopPairGate();
    disconnectToConnect();
  }

  /* ----------------------------- endpoints / connection ----------------------------- */
  function normalizeEndpointList(list) {
    var out = [];
    var normalize = (window.WasabiLinkPC && typeof window.WasabiLinkPC.normalizeEndpoint === 'function')
      ? window.WasabiLinkPC.normalizeEndpoint
      : function (u) { return String(u || '').trim(); };
    (list || []).forEach(function (item) {
      var url = typeof item === 'string' ? item : (item && item.url);
      var normalized = normalize(url);
      if (normalized && out.indexOf(normalized) < 0) out.push(normalized);
    });
    return out;
  }
  function fetchEndpoints(force) {
    if (!force && endpointCache.list.length && now() - endpointCache.at < ENDPOINT_CACHE_MS) {
      return Promise.resolve(endpointCache.list.slice());
    }
    if (!force && endpointFetchPromise) return endpointFetchPromise;
    var fallback = normalizeEndpointList(
      (window.WasabiLinkPC && window.WasabiLinkPC.endpoints) ? window.WasabiLinkPC.endpoints : FALLBACK_ENDPOINTS
    );
    if (!fallback.length) fallback = normalizeEndpointList(FALLBACK_ENDPOINTS);
    var p = new Promise(function (resolve) {
      var done = false;
      var timer = null;
      function finish(list) {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        var normalized = normalizeEndpointList(list);
        if (!normalized.length) normalized = fallback;
        endpointCache.list = normalized.slice();
        endpointCache.at = now();
        resolve(normalized.slice());
      }
      timer = setTimeout(function () {
        logLine('信令清单读取超时，使用内置线路');
        finish(fallback);
      }, 6000);
      try {
        fetch(MANIFEST_URL, { cache: 'no-store' }).then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        }).then(function (j) {
          if (done) return;
          var list = (j && j.enabled !== false && Array.isArray(j.endpoints)) ? normalizeEndpointList(j.endpoints) : [];
          if (!list.length) { logLine('信令清单为空，使用内置线路'); finish(fallback); return; }
          finish(list);
        }).catch(function (err) {
          if (done) return;
          logLine('信令清单不可用（' + (err && err.message ? err.message : err) + '），使用内置线路');
          finish(fallback);
        });
      } catch (e) {
        finish(fallback);
      }
    });
    endpointFetchPromise = p;
    p.then(function () {
      if (endpointFetchPromise === p) endpointFetchPromise = null;
    }, function () {
      if (endpointFetchPromise === p) endpointFetchPromise = null;
    });
    return p;
  }

  function clearTarget() {
    state.target = '';
    state.model = '';
    state.pollSeq++;
    state.frameLoad++;
  }
  function cancelProbe() {
    clearTimeout(state.probeTimer);
    state.probeTimer = null;
    state.probeBusy = false;
    state.probeSeq++;
  }
  function stopPolling() {
    state.polling = false;
    state.pollTimer = null;
    state.pollSeq++;
    // Keep the loaded Harness iframe alive across short transport outages; it
    // reconnects through the same info bridge when the shell recovers.
  }
  function failAllPending(err) {
    Object.keys(state.pending).forEach(function (id) {
      var entry = state.pending[id];
      delete state.pending[id];
      if (entry && entry.timer) clearTimeout(entry.timer);
      if (entry) entry.reject(err || makeError('连接已断开', 'not_connected'));
    });
  }
  function failPendingForPeer(pid, err) {
    Object.keys(state.pending).forEach(function (id) {
      var entry = state.pending[id];
      if (entry && entry.peer === pid) {
        delete state.pending[id];
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(err || makeError('端点已离线', 'not_connected'));
      }
    });
  }

  function archiveSession() {
    cancelProbe();
    stopPolling();
    failAllPending(makeError('连接已重置', 'reset'));
    state.pollBusy = false;
    state.pollAgain = false;
    state.gen += 1;
    var link = state.link;
    state.link = null;
    state.joined = false;
    state.starting = false;
    state.linkState = 'idle';
    state.transport = '';
    state.local.active = false;
    state.local.fails = 0;
    clearPeers();
    clearTarget();
    state.inputs = [];
    state.forceNext = true;
    state.fatal = false;
    state.lastError = '';
    stopPairGate();
    clearTextBuffers();
    if (link) { try { link.close(); } catch (e) {} }
  }
  function disconnectToConnect() {
    autoConnect.userPaused = true;
    autoConnect.p2pStarted = false;
    archiveSession();
    state.view = 'connect';
    state.hasFrame = false;
    state.frameW = 0;
    state.frameH = 0;
    state.frameSeq = 0;
    state.displayedSeq = 0;
    state.forceNext = true;
    if (els.screenImg) { try { els.screenImg.removeAttribute('src'); } catch (e) {} }
    if (els.settingsPanel) els.settingsPanel.classList.add('hidden');
    state.settingsOpen = false;
    if (els.castOverlay) els.castOverlay.classList.add('hidden');
    state.overlayVisible = false;
    if (els.castHint) els.castHint.classList.add('hidden');
    state.hintShown = false;
    showConnectView();
    updateUI();
    if (cfg.preferLocal !== false && hasLocalBridge()) {
      refreshConnectHint();
      probeLocalLoader().then(function () { refreshConnectHint(); });
    } else {
      refreshConnectHint();
    }
    blurCapture();
    logLine('已断开连接');
  }

  function canAutoConnect() {
    return !autoConnect.userPaused && state.view === 'connect' &&
      !state.starting && !state.link && !state.local.active && !state.local.checking;
  }

  function maybeAutoLocal(info) {
    if (!info || !info.available || !canAutoConnect()) return false;
    if (cfg.preferLocal === false || !hasLocalBridge()) return false;
    logLine('检测到本地 DSH，自动连接（无需手动点连接）');
    beginLocalConnection(info.model, info.base);
    return true;
  }

  function maybeAutoSavedP2P() {
    if (autoConnect.p2pStarted || autoConnect.userPaused || !canAutoConnect()) return false;
    if (cfg.action !== 'join') return false;
    var room = normalizeJoinRoom(cfg.room);
    var key = normalizeKey(cfg.key);
    if (!validJoinRoom(room) || !validKey(key) || !supported) return false;
    autoConnect.p2pStarted = true;
    logLine('发现上次保存的房间，自动重连');
    setStatus('正在自动连接上次使用的房间…', '');
    startP2PConnect();
    return true;
  }

  function scheduleAutoLocalProbe() {
    clearInterval(autoConnect.localTimer);
    autoConnect.localTimer = setInterval(function () {
      if (!canAutoConnect() || cfg.preferLocal === false || !hasLocalBridge()) return;
      if (state.local.available && state.local.model) {
        maybeAutoLocal(state.local);
        return;
      }
      probeLocalLoader().then(function (info) {
        refreshConnectHint();
        maybeAutoLocal(info);
      }).catch(function () {});
    }, 6000);
  }

  function startConnect() {
    autoConnect.userPaused = false;
    if (state.starting || state.local.checking) return;
    if (cfg.preferLocal !== false && hasLocalBridge()) {
      setStatus('正在检测本机 DSH…', 'warn');
      updateUI();
      probeLocalLoader().then(function (info) {
        if (info && info.available) {
          beginLocalConnection(info.model, info.base);
          return;
        }
        if (info && info.present) logLine('本机 DSH 在线，但没有可用的 dsh-screen；改用 P2P');
        else logLine('未发现本机 DSH；改用 P2P');
        setStatus(info && info.present ? '本机 DSH 没有 dsh-screen，正在尝试 P2P…' : '未发现本机 DSH，正在尝试 P2P…', 'warn');
        startP2PConnect();
      });
      return;
    }
    startP2PConnect();
  }

  function startP2PConnect() {
    if (state.starting) return;
    var action = cfg.action === 'join' ? 'join' : 'create';
    var room = action === 'join' ? normalizeJoinRoom(els.roomInput ? els.roomInput.value : cfg.room) : '';
    var key = normalizeKey(els.keyInput ? els.keyInput.value : cfg.key);
    var name = normalizeName(els.nameInput ? els.nameInput.value : cfg.name);
    if (action === 'join' && !validJoinRoom(room)) {
      setStatus('加入房间需要 8 位字母+数字房间号（A-Z0-9）。', 'error');
      if (els.roomInput) { els.roomInput.focus(); }
      return;
    }
    if (action === 'join' && !validKey(key)) {
      setStatus('加入房间需要 4–32 位字母或数字 Key（A-Z0-9）。', 'error');
      if (els.keyInput) { els.keyInput.focus(); }
      return;
    }
    if (action === 'create' && key && !validKey(key)) {
      setStatus('房间 Key 需为 4–32 位字母或数字（A-Z0-9），留空则由服务器生成。', 'error');
      if (els.keyInput) { els.keyInput.focus(); }
      return;
    }
    if (!validName(name)) {
      setStatus('设备名只能是 1–20 位字母/数字/中文/空格 . _ -。', 'error');
      if (els.nameInput) { els.nameInput.focus(); }
      return;
    }
    if (!supported) {
      setStatus('当前 WebView2 缺少 P2P 组件（WebCrypto / WebRTC / SDK 5.0），请更新 Microsoft Edge WebView2 Runtime。', 'error');
      return;
    }
    if (els.roomInput) els.roomInput.value = room;
    if (els.keyInput) els.keyInput.value = key;
    if (els.nameInput) els.nameInput.value = name;
    cfg.action = action;
    cfg.room = room;
    cfg.key = key;
    cfg.name = name;
    saveCfg();
    autoConnect.p2pStarted = true;
    updateUI();
    archiveSession();
    state.transport = 'p2p';
    state.starting = true;
    state.fatal = false;
    state.lastError = '';
    state.linkState = 'starting';
    state.forceNext = true;
    setStatus(action === 'create' ? '正在读取信令线路并创建房间…' : '正在读取信令线路并加入房间…', '');
    if (els.castOverlayActions) els.castOverlayActions.classList.add('hidden');
    if (state.view === 'cast') showCastOverlay('正在重新连接', '正在读取信令线路…', false);
    updateUI();
    var gen = state.gen;
    logLine(action === 'create'
      ? '开始创建 P2P 房间；设备名「' + name + '」，Key ' + (key ? '自定义' : '留空由服务器生成')
      : '开始加入房间 ' + room + '；设备名「' + name + '」');
    fetchEndpoints().then(function (endpoints) {
      if (gen !== state.gen || !state.starting) return;
      if (!endpoints || !endpoints.length) {
        throw makeError('没有可用的信令线路', 'no_endpoint');
      }
      createLink(endpoints, gen);
    }).catch(function (err) {
      if (gen !== state.gen) return;
      state.starting = false;
      state.fatal = true;
      state.lastError = (err && err.message) ? err.message : String(err);
      setStatus(state.lastError, 'error');
      if (state.view === 'cast') showCastOverlay('连接失败', state.lastError, true);
      logLine('连接失败：' + state.lastError);
      updateUI();
    });
  }

  function createLink(endpoints, gen) {
    if (gen !== state.gen) return;
    try {
      var options = {
        endpoints: endpoints,
        action: cfg.action,
        key: cfg.key,
        mode: 'mesh',
        autoReconnect: true
      };
      if (cfg.action === 'join') options.room = cfg.room;
      var link = window.WasabiLinkPC.create(options);
      state.link = link;
      state.starting = false;
      state.linkState = (typeof link.state === 'function' && link.state()) || 'signaling';
      logLine('P2P 客户端 5.0 已创建；' + (cfg.action === 'join'
        ? '加入房间 ' + cfg.room
        : '正在创建由服务器分配房间号的新房间') + '…');
      bindLink(link, gen);
      updateUI();
    } catch (err) {
      state.starting = false;
      state.fatal = true;
      state.lastError = (err && err.message) ? err.message : String(err);
      setStatus('创建 P2P 客户端失败：' + state.lastError, 'error');
      if (state.view === 'cast') showCastOverlay('连接失败', state.lastError, true);
      logLine('创建 P2P 客户端失败：' + state.lastError);
      updateUI();
    }
  }

  function handleLinkLost(message) {
    state.joined = false;
    state.linkState = 'offline';
    stopPolling();
    cancelProbe();
    clearPeers();
    clearTarget();
    failAllPending(makeError(message || 'P2P 连接中断', 'not_connected'));
    state.inputs = [];
    clearTextBuffers();
    state.pollBusy = false;
    state.pollAgain = false;
    state.forceNext = true;
    logLine(message || 'P2P 连接中断，正在自动重连…');
    if (state.view === 'cast') {
      showCastOverlay('连接中断', 'P2P 连接已中断，正在自动重连…', false);
    } else {
      setStatus('连接中断，正在自动重连…', 'warn');
    }
    updateUI();
  }

  function handleFatalCode(code, info) {
    if (state.fatal) return;
    var msg = fatalText(code, info);
    logLine('P2P 连接终止：' + msg);
    stopPolling();
    cancelProbe();
    clearPeers();
    clearTarget();
    failAllPending(makeError(msg, code || 'fatal'));
    state.inputs = [];
    clearTextBuffers();
    state.pollBusy = false;
    state.pollAgain = false;
    state.gen += 1;
    var link = state.link;
    state.link = null;
    state.joined = false;
    state.starting = false;
    state.linkState = 'failed';
    state.fatal = true;
    state.lastError = msg;
    stopPairGate();
    if (link) { try { link.close(); } catch (e) {} }
    setStatus(msg, 'error');
    if (state.view === 'cast') showCastOverlay('连接异常', msg, true);
    updateUI();
  }

  function fatalText(code, info) {
    var c = String(code || '');
    var detail = '';
    if (info) detail = String(info.message || info.reason || info.why || '');
    switch (c) {
      case 'CLIENT_OUTDATED':
        return '当前同步端协议版本过旧（需要至少 5.0.0）。请更新 DIY-GO-同步端后重试。';
      case 'KEY_REQUIRED':
        return '加入房间需要填写房间 Key。';
      case 'KEY_INVALID':
        return '房间 Key 需为 4–32 位字母或数字（A-Z0-9）。';
      case 'BAD_KEY':
        return '房间 Key 不正确，请核对后重试。';
      case 'ROOM_NOT_FOUND':
        return '房间不存在或已过期。请让房主重新创建，或核对 8 位字母+数字房间号。';
      case 'link-denied':
        return '进房被拒绝。请核对 8 位字母+数字房间号和 Key。';
      case 'ID_INVALID':
      case 'BAD_SIG':
      case 'ID_FAIL':
        return '设备身份校验失败。请重新连接；如果仍失败，请重启同步端。' + (detail ? '\n' + detail : '');
      case 'ROOM_FULL':
        return '房间人数已满（单房间最多 20 个端点）。';
      case 'ROOM_CLOSED':
        return '房间已被关闭。';
      case 'RATE_LIMIT':
        return '操作太频繁，请稍后再试。';
      case 'REPLACED':
        return '本同步端在别处被连接，已顶下线。如不是本人操作，请检查。';
      case 'ORIGIN_NOT_ALLOWED':
        return '信令来源校验未通过。请重启同步端；如果仍失败，请反馈。';
      case 'SERVER_NO_CRYPTO':
        return '信令服务端缺少加密组件，暂时无法连接。';
      case 'reconnect-giveup':
        return '多次自动重连失败，请检查网络后重新连接。';
      default:
        return 'P2P 连接失败：' + (detail || c || '未知错误');
    }
  }

  function bindLink(link, gen) {
    function on(name, fn) {
      try {
        link.on(name, function (e) {
          if (gen !== state.gen) return;
          try { fn(e || {}); } catch (err) { logLine('事件 ' + name + ' 处理异常：' + (err && err.message ? err.message : err)); }
        });
      } catch (err) {
        logLine('绑定事件 ' + name + ' 失败：' + (err && err.message ? err.message : err));
      }
    }

    on('state', function (e) {
      state.linkState = String(e.status || 'idle');
      updateUI();
    });
    on('joined', function (e) { handleJoined(e); });
    on('waiting', function () { if (!state.joined) updateUI(); });
    on('peer', function (e) {
      var pid = normPeer(e.peerId);
      if (!pid) return;
      var p = ensurePeer(pid);
      if (e && e.deviceId) p.deviceId = String(e.deviceId);
      if (!isPeerConnected(pid)) p.connected = false;
      updateUI();
    });
    on('peer-join', function (e) {
      var pid = normPeer(e.peerId);
      if (pid) ensurePeer(pid);
      updateUI();
    });
    on('peer-ready', function (e) {
      var pid = normPeer(e.peerId);
      if (!pid) return;
      var p = ensurePeer(pid);
      if (e && e.deviceId) p.deviceId = String(e.deviceId);
      updateUI();
    });
    on('peer-list', function (e) {
      var list = Array.isArray(e.peers) ? e.peers : [];
      list.forEach(function (item) {
        var pid = normPeer(item && (item.peerId || item.id));
        if (pid) {
          var p = ensurePeer(pid);
          if (item && item.deviceId) p.deviceId = String(item.deviceId);
        }
      });
      updateUI();
    });
    on('peer-open', function (e) { handlePeerOpen(e.peerId); });
    on('open', function (e) { handlePeerOpen(e.peerId); });
    on('peer-message', function (e) { handlePeerMessage(normPeer(e.peerId), e.data); });
    on('peer-close', function (e) { handlePeerLost(normPeer(e.peerId)); });
    on('peer-gone', function (e) { handlePeerLost(normPeer(e.peerId)); });
    on('close', function (e) {
      if (e && e.peerId) handlePeerLost(normPeer(e.peerId));
    });
    on('disconnected', function () { handleLinkLost('连接断开，正在自动重连…'); });
    on('kicked', function (e) {
      var info = e || {};
      logLine('收到踢出/关闭：code=' + (info.code || '') + ' event=' + (info.event || '') + ' reason=' + (info.reason || ''));
      if (state.pairActive && (info.event === 'blocked' || Number(info.code) === 4003)) return;
      handleFatalCode(info.event || String(info.code || 'kicked'), info);
    });
    on('blocked', function (e) {
      if (state.pairActive) return;
      handleFatalCode((e && e.code) || 'blocked', e);
    });
    on('room-closed', function (e) { handleFatalCode('ROOM_CLOSED', e); });
    on('client-outdated', function (e) { handleFatalCode('CLIENT_OUTDATED', e); });
    on('room-full', function (e) { handleFatalCode('ROOM_FULL', e); });
    on('replaced', function (e) { handleFatalCode('REPLACED', e); });
    on('error', function (e) {
      var type = String((e && e.type) || '');
      var code = String((e && (e.code || e.type)) || '');
      if (type === 'link-error') return; // handled by the global wasabi-link-error event
      if (type === 'link-fatal') { handleFatalCode(code || 'ID_FAIL', e); return; }
      if (type === 'reconnect-giveup') { handleFatalCode('reconnect-giveup', e); return; }
      if (type === 'ws-error') { logLine('信令连接波动'); return; }
      if (type === 'malformed-frame' || type === 'dc-error') return;
      if (!type && e && e.message) logLine('P2P 提示：' + e.message);
    });
  }

  function handleJoined(msg) {
    if (state.joined) return;
    var m = msg || {};
    if (m.created) {
      cfg.action = 'join';
      if (m.room) cfg.room = normalizeJoinRoom(m.room);
      if (m.key) cfg.key = normalizeKey(m.key);
      saveCfg();
      syncP2PInputs();
      logLine('房间已创建：房间号 ' + cfg.room + '（Key 已设置，已从日志隐藏）');
    } else if (m.room) {
      cfg.room = normalizeJoinRoom(m.room);
      if (m.key) cfg.key = normalizeKey(m.key);
      saveCfg();
      syncP2PInputs();
    }
    state.joined = true;
    state.linkState = 'waiting';
    state.fatal = false;
    clearTimeout(state.probeTimer);
    state.probeTimer = null;
    state.probeBusy = false;
    state.probeSeq += 1;
    stopPolling();
    clearPeers();
    clearTarget();
    state.inputs = [];
    state.forceNext = true;
    stopPairGate();
    logLine('已进入房间 ' + cfg.room + '，立即确认模型装载器…');
    setStatus('已进入房间 ' + cfg.room + '\n正在确认模型装载器…', 'warn');
    if (state.view === 'cast') showCastOverlay('已重新进入房间', '正在确认模型装载器并恢复 DSH 画面…', false);
    updateUI();
    scheduleProbe(0);
  }

  function handlePeerOpen(raw) {
    var pid = normPeer(raw);
    if (!pid) return;
    var p = ensurePeer(pid);
    if (p.connected) return;
    p.connected = true;
    var totalRoomPeers = Object.keys(state.peers).length;
    var connectedNow = connectedPeerIds().length;
    logLine('对端通道已打开：' + pid + '（房间端点已连 ' + connectedNow + '/' + totalRoomPeers + '）');
    if (totalRoomPeers > 1 && connectedNow === totalRoomPeers) {
      logLine('房间内全部 ' + totalRoomPeers + ' 个端点通道已连接');
    }
    sendName(pid);
    setTimeout(function () {
      if (state.link && isPeerConnected(pid)) sendName(pid);
    }, 900);
    updateUI();
    if (!state.target) scheduleProbe(0);
  }

  function handlePeerLost(raw) {
    var pid = normPeer(raw);
    if (!pid) return;
    var p = state.peers[pid];
    if (p) p.connected = false;
    failPendingForPeer(pid, makeError('端点已离线', 'peer_lost'));
    logLine('对端已离线：' + pid);
    if (state.target === pid) {
      clearTarget();
      stopPolling();
      cancelProbe();
      state.pollBusy = false;
      state.pollAgain = false;
      state.forceNext = true;
      if (state.view === 'cast') showCastOverlay('等待模型装载器', '与装载器的通道已断开，正在等待它重新上线…', false);
      else setStatus('模型装载器已离线，正在等待它重新连接…', 'warn');
      if (state.joined) scheduleProbe(600);
    }
    updateUI();
  }

  function sendName(pid) {
    if (!state.link || !cfg.name) return;
    try {
      if (!state.link.sendTo(pid, { app: 'diyai-peer', kind: 'name', name: cfg.name, re: 1 })) {
        setTimeout(function () {
          if (state.link && isPeerConnected(pid)) {
            try { state.link.sendTo(pid, { app: 'diyai-peer', kind: 'name', name: cfg.name, re: 1 }); } catch (e) {}
          }
        }, 700);
      }
    } catch (e) {}
  }

  /* ----------------------------- model discovery ----------------------------- */
  function collectModelIds(payload) {
    var ids = [];
    if (!payload) return ids;
    if (Array.isArray(payload.models)) {
      ids = payload.models.map(function (x) { return typeof x === 'string' ? x : (x && x.id); });
    } else if (Array.isArray(payload.data)) {
      ids = payload.data.map(function (x) { return x && x.id; });
    }
    return ids.map(function (x) { return String(x || '').trim(); }).filter(Boolean);
  }
  function pickModelId(payload) {
    var ids = collectModelIds(payload);
    var s4 = ids.filter(function (id) { return /^s4:/.test(id); });
    var exact = s4.filter(function (id) { return id === 's4:' + TARGET_MODEL; })[0];
    if (exact) return exact;
    var named = s4.filter(function (id) { return id.toLowerCase().indexOf(TARGET_MODEL) >= 0; })[0];
    if (named) return named;
    if (s4.length === 1) return s4[0];
    return '';
  }
  function scheduleProbe(delay) {
    if (!state.joined || !state.link || state.target) return;
    clearTimeout(state.probeTimer);
    state.probeTimer = setTimeout(probePeers, Math.max(0, typeof delay === 'number' ? delay : 500));
  }
  function setWaiting(kind, text, overlayTitle, overlayText) {
    state.lastError = '';
    setStatus(text, kind === 'error' ? 'error' : 'warn');
    if (state.view === 'cast') {
      showCastOverlay(overlayTitle || '等待模型装载器', overlayText || text, false);
    }
    updateUI();
  }
  function probePeers() {
    if (state.probeBusy || !state.link || !state.joined || state.target) return;
    clearTimeout(state.probeTimer);
    state.probeTimer = null;
    var peers = connectedPeerIds();
    if (!peers.length) {
      setWaiting('warn', '已进入房间，等待模型装载器进入同一房间…', '等待模型装载器', '同步端已进入房间，正在等待装载器连接。');
      scheduleProbe(400);
      return;
    }
    var gen = state.gen;
    var seq = ++state.probeSeq;
    state.probeBusy = true;
    var remaining = peers.length;
    var sawModelMissing = false;
    var lastErrorText = '';
    logLine('查询 ' + peers.length + ' 个端点的 DSH 模型…');

    function finish() {
      remaining -= 1;
      if (remaining > 0) return;
      if (seq !== state.probeSeq || gen !== state.gen) return;
      state.probeBusy = false;
      if (state.target) return;
      if (sawModelMissing) {
        setWaiting('warn',
          '已连接模型装载器，但槽位4还没有可用的 dsh-screen。请在装载器槽位4拉取并启动 dsh-screen，随后会自动继续。' + (lastErrorText ? '\n' + lastErrorText : ''),
          '等待 dsh-screen',
          '已连接模型装载器，但槽位4还没有可用的 dsh-screen。请在装载器启动该模型后再回到这里，同步端会自动继续。');
      } else {
        setWaiting('warn',
          '已进入房间，正在确认模型装载器…' + (lastErrorText ? '\n' + lastErrorText : ''),
          '等待模型装载器',
          '同步端已进入房间，正在等待模型装载器响应。' + (lastErrorText ? '\n' + lastErrorText : ''));
      }
      scheduleProbe(2200);
    }

    peers.forEach(function (pid) {
      var request;
      try {
        request = sendRequest(pid, '/api/models', null, 7000);
      } catch (e) {
        request = Promise.reject(e);
      }
      request.then(function (res) {
        if (seq !== state.probeSeq || gen !== state.gen || state.target) return;
        var found = '';
        try {
          if (!res || res.status < 200 || res.status >= 300) throw errorFromResponse(res);
          if (res.json && res.json.error) throw errorFromResponse(res);
          var chosen = pickModelId(res.json);
          if (!chosen) {
            var ids = collectModelIds(res.json);
            var s4 = ids.filter(function (id) { return /^s4:/.test(id); });
            sawModelMissing = true;
            lastErrorText = '当前 s4 模型：' + (s4.length ? s4.join('、') : '没有 s4 模型');
            return;
          }
          found = chosen;
        } catch (err) {
          if (String(err.code || '') === 'model_missing') sawModelMissing = true;
          lastErrorText = humanError(err);
          logLine('模型发现失败（' + pid + '）：' + lastErrorText);
        }
        if (found) {
          try {
            state.target = pid;
            state.model = found;
            state.fatal = false;
            state.lastError = '';
            state.probeBusy = false;
            state.probeSeq += 1;
            clearTimeout(state.probeTimer);
            state.probeTimer = null;
            logLine('已找到 DSH 端点：' + peerLabel(pid) + ' / ' + found);
            setStatus('已找到 DSH 端点，正在载入完整 Harness 界面…', 'ok');
            updateUI();
            if (state.view === 'cast') {
              startPolling();
            } else {
              enterCast();
            }
          } catch (uiErr) {
            logLine('载入完整 Harness 界面的过程中出现异常：' + (uiErr && uiErr.message ? uiErr.message : uiErr));
            state.forceNext = true;
            if (canPollNow()) startPolling();
          }
        }
      }).catch(function (err) {
        if (seq !== state.probeSeq || gen !== state.gen || state.target) return;
        lastErrorText = humanError(err);
        if (String(err.code || '').indexOf('model') >= 0) sawModelMissing = true;
      }).then(finish);
    });
  }

  /* ----------------------------- gateway RPC ----------------------------- */
  function armTimeout(entry, ms) {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(function () {
      if (state.pending[entry.id] !== entry) return;
      delete state.pending[entry.id];
      try { if (state.link) state.link.sendTo(entry.peer, { app: 'diyai-p2p', kind: 'cancel', id: entry.id }); } catch (e) {}
      entry.reject(makeError('P2P 请求超时', 'timeout'));
    }, ms);
  }
  function failRequest(entry, err, cancel) {
    if (!entry || state.pending[entry.id] !== entry) return;
    delete state.pending[entry.id];
    if (entry.timer) clearTimeout(entry.timer);
    if (cancel) {
      try { if (state.link) state.link.sendTo(entry.peer, { app: 'diyai-p2p', kind: 'cancel', id: entry.id }); } catch (e) {}
    }
    entry.reject(err);
  }
  function sendRequest(pid, path, payload, timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (!state.link) { reject(makeError('P2P 未连接', 'not_connected')); return; }
      if (!isPeerConnected(pid)) { reject(makeError('投射端点已离线', 'not_connected')); return; }
      var body = payload == null ? '' : JSON.stringify(payload);
      var size = utf8Len(body);
      if (size > MAX_REQ) { reject(makeError('请求体过大', 'too_large')); return; }
      var id = makeReqId();
      var entry = {
        id: id, peer: pid, status: 0, headers: {}, expected: 0,
        chunks: [], size: 0, timer: null, timeoutMs: timeoutMs || 15000,
        resolve: resolve, reject: reject
      };
      state.pending[id] = entry;
      armTimeout(entry, entry.timeoutMs);
      var headers = {};
      var method = body ? 'POST' : 'GET';
      if (method === 'POST') headers['content-type'] = 'application/json';
      var deadline = Date.now() + entry.timeoutMs;
      function alive() { return state.pending[id] === entry; }
      function buffered() {
        try { return (state.link && typeof state.link.bufferedAmount === 'function') ? (Number(state.link.bufferedAmount(pid)) || 0) : 0; } catch (e) { return 0; }
      }
      function waitDrain(limit) {
        return new Promise(function (res) {
          (function tick() {
            if (!alive()) { res(false); return; }
            if (buffered() <= limit) { res(true); return; }
            if (Date.now() >= deadline) { res(false); return; }
            setTimeout(tick, P2P_SEND_RETRY_MS);
          })();
        });
      }
      function sendFrame(obj) {
        return waitDrain(P2P_SEND_HIGH_WATER).then(function (ok) {
          if (!ok || !alive()) return false;
          var sent = false;
          try { sent = state.link.sendTo(pid, obj); } catch (e) { sent = false; }
          if (sent) return true;
          // send threw or the channel queue refused: wait for the low-water mark, then retry once.
          return waitDrain(P2P_SEND_LOW_WATER).then(function (ok2) {
            if (!ok2 || !alive()) return false;
            try { return state.link.sendTo(pid, obj); } catch (e2) { return false; }
          });
        });
      }
      function failSend() {
        if (!alive()) return;
        failRequest(entry, makeError('P2P 发送失败', 'send_failed'), true);
      }
      function sendBody() {
        if (!body) return Promise.resolve(true);
        var offset = 0;
        var pos = 0;
        function next() {
          if (!alive()) return Promise.resolve(false);
          if (pos >= body.length) return Promise.resolve(true);
          var start = pos;
          var bytes = 0;
          while (pos < body.length) {
            var cp = body.codePointAt(pos);
            var step = cp > 0xFFFF ? 2 : 1;
            var len = cp <= 0x7F ? 1 : (cp <= 0x7FF ? 2 : (cp <= 0xFFFF ? 3 : 4));
            if (bytes + len > REQ_CHUNK) break;
            bytes += len;
            pos += step;
          }
          if (pos === start) return Promise.resolve(true);
          var part = body.slice(start, pos);
          var partBytes = utf8Len(part);
          return sendFrame({ app: 'diyai-p2p', kind: 'req-chunk', id: id, seq: offset, data: part }).then(function (ok) {
            if (!ok) return false;
            offset += partBytes;
            return next();
          });
        }
        return next();
      }
      sendFrame({
        app: 'diyai-p2p', kind: 'req', id: id, path: path, method: method,
        headers: headers, bodySize: size
      }).then(function (ok) {
        if (!ok) { failSend(); return null; }
        return sendBody().then(function (ok2) {
          if (!ok2) { failSend(); return null; }
          return sendFrame({ app: 'diyai-p2p', kind: 'req-end', id: id }).then(function (ok3) {
            if (!ok3) failSend();
          });
        });
      });
    });
  }
  function base64ToBytes(value) {
    var raw = atob(String(value || ''));
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function concatBytes(chunks, total) {
    var out = new Uint8Array(total);
    var offset = 0;
    chunks.forEach(function (chunk) { out.set(chunk, offset); offset += chunk.length; });
    return out;
  }

  function handlePeerMessage(pid, data) {
    if (!data || typeof data !== 'object') return;
    if (data.app === 'diyai-peer') {
      if (data.kind === 'name') {
        var p = ensurePeer(pid);
        p.name = cleanText(data.name, 64);
        logLine('对端显示名：' + (p.name || pid));
        if (!state.target) scheduleProbe(0);
        updateUI();
      }
      return;
    }
    if (data.app !== 'diyai-p2p') return;
    if (data.kind === 'site-info') {
      var sp = ensurePeer(pid);
      sp.siteTitle = cleanText(data.title, 60);
      sp.siteEntry = cleanText(data.entry, 200);
      if (!state.target) scheduleProbe(0);
      updateUI();
      return;
    }
    if (data.kind === 'status' || data.kind === 'cmd' || data.kind === 'res-ping') return;

    if (data.v === 1 && data.type === 'status') return;

    if (data.app !== 'diyai-p2p' || typeof data.kind !== 'string' || data.kind.indexOf('res') !== 0) return;
    var entry = state.pending[data.id];
    if (!entry || entry.peer !== pid) return;
    if (data.kind === 'res') {
      entry.status = Number(data.status) || 0;
      entry.headers = data.headers && typeof data.headers === 'object' ? data.headers : {};
      entry.expected = Number(data.bodySize) || 0;
      entry.chunks = [];
      entry.size = 0;
      armTimeout(entry, Math.max(15000, Math.min(60000, entry.timeoutMs)));
      return;
    }
    if (data.kind === 'res-chunk') {
      var seq = data.seq == null ? null : Number(data.seq);
      if (seq != null && seq !== entry.size) {
        failRequest(entry, makeError('响应分片乱序', 'bad_seq'), true);
        return;
      }
      var bytes;
      try { bytes = base64ToBytes(data.data); }
      catch (e) { failRequest(entry, makeError('响应分片损坏', 'bad_chunk'), true); return; }
      entry.chunks.push(bytes);
      entry.size += bytes.length;
      if (entry.size > MAX_RSP) {
        failRequest(entry, makeError('响应超过上限', 'too_large'), true);
        return;
      }
      armTimeout(entry, 15000);
      return;
    }
    if (data.kind === 'res-end') {
      if (state.pending[entry.id] !== entry) return;
      if (entry.expected && entry.size !== entry.expected) {
        failRequest(entry, makeError('响应不完整（' + entry.size + '/' + entry.expected + ' 字节）', 'short_body'), false);
        return;
      }
      delete state.pending[entry.id];
      if (entry.timer) clearTimeout(entry.timer);
      var text = '', json = null;
      try {
        text = new TextDecoder('utf-8').decode(concatBytes(entry.chunks, entry.size));
        json = JSON.parse(text);
      } catch (e) {}
      entry.resolve({ status: entry.status, headers: entry.headers, text: text, json: json });
      return;
    }
    if (data.kind === 'res-error') {
      failRequest(entry, makeError(String(data.error || 'P2P 网关返回错误'), String(data.code || 'gateway_error')), false);
    }
  }

  function errorFromResponse(res) {
    var j = res && res.json;
    var msg = '';
    var code = '';
    if (j && j.error) {
      if (typeof j.error === 'string') msg = j.error;
      else {
        msg = j.error.message || j.error.why || j.error.type || '';
        code = j.error.code || '';
      }
      if (!msg && j.error.code) msg = j.error.code;
    }
    if (!msg && j && j.message) msg = j.message;
    if (!msg && res) msg = res.text || ('HTTP ' + res.status);
    return makeError(msg, code || 'http_' + (res ? res.status : 0));
  }
  function isOfflineError(err) {
    if (!err) return false;
    var code = String(err.code || '');
    return code === 'not_connected' || code === 'timeout' || code === 'peer_lost' ||
      code === 'send_failed' || code === 'peer_gone';
  }
  function humanError(err) {
    if (!err) return '未知错误';
    var code = String(err.code || '');
    if (code === 'local_offline') return '无法连接本机 DSH（18780/1237）';
    if (code === 'local_timeout') return '等待本机 DSH 超时';
    if (code === 'bridge_missing') return '当前客户端没有本机 DSH 桥接，请重新下载完整客户端';
    if (code === 'not_connected') return 'P2P 端点未连接';
    if (code === 'timeout') return '等待模型装载器超时';
    if (code === 'send_failed') return 'P2P 发送失败，端点队列异常';
    if (code === 'model_missing') return '装载器没有可用的 dsh-screen 模型';
    return String(err.message || err);
  }

  /* ----------------------------- projection polling ----------------------------- */
  function parseProjectionResponse(res) {
    if (res.status < 200 || res.status >= 300) throw errorFromResponse(res);
    var body = res.json;
    var content = null;
    if (body && typeof body.text === 'string') content = body.text;
    else if (body && body.choices && body.choices[0] && body.choices[0].message && typeof body.choices[0].message.content === 'string') {
      content = body.choices[0].message.content;
    }
    if (typeof content !== 'string') throw makeError('装载器没有返回投射数据', 'bad_response');
    var frame;
    try { frame = JSON.parse(content); } catch (e) { throw makeError('投射返回数据格式不正确', 'bad_frame'); }
    if (!frame || frame.ok !== true) throw makeError((frame && frame.error) || 'DSH 投射失败', 'cast_failed');
    return frame;
  }
  function requestLocalSync(command, timeout) {
    var payload = {
      model: state.local.model,
      messages: [{ role: 'user', content: JSON.stringify(command) }],
      stream: false
    };
    return localRequest('POST', localBase() + '/v1/chat/completions', JSON.stringify(payload), timeout)
      .then(parseProjectionResponse);
  }
  function requestSync(command, timeout) {
    // The old JPEG projection sync command is retired. No screen frame or
    // synthetic input is sent by this client anymore.
    return Promise.reject(makeError('已切换为完整 Harness，不再支持屏幕投射', 'projection_retired'));
  }

  /* ----------------------------- preset info RPC ----------------------------- */
  // The preset UI only exchanges JSON session information. No JPEG frame is
  // requested here, and no tap/scroll/key event is sent to the PC.
  function requestInfoDirect(action, extra, timeout) {
    var command = { v: 1, op: 'info', action: action };
    if (extra) {
      Object.keys(extra).forEach(function (key) {
        if (Object.prototype.hasOwnProperty.call(extra, key)) command[key] = extra[key];
      });
    }
    var messages = [{ role: 'user', content: JSON.stringify(command) }];
    var ms = typeof timeout === 'number' && timeout > 0 ? timeout : 20000;

    function parseInfo(content) {
      if (typeof content !== 'string') throw makeError('网关没有返回会话信息', 'bad_response');
      var info;
      try { info = JSON.parse(content); } catch (e) {
        throw makeError('会话信息返回格式不正确', 'bad_frame');
      }
      if (!info || info.ok !== true) {
        var message = (info && info.error && info.error.message) || (info && info.error) || 'DSH 信息请求失败';
        throw makeError(message, (info && info.error && info.error.code) || 'info_failed');
      }
      return info;
    }

    var local = isLocalActive();
    var model = local ? state.local.model : state.model;
    if (!model) return Promise.reject(makeError('DSH 模型尚未就绪', 'not_ready'));
    if (local) {
      var payload = { model: model, messages: messages, stream: false };
      return localRequest('POST', localBase() + '/v1/chat/completions', JSON.stringify(payload), ms)
        .then(function (res) {
          if (!res || res.status < 200 || res.status >= 300) throw errorFromResponse(res);
          if (res.json && res.json.error) throw errorFromResponse(res);
          var content = res.json && res.json.choices && res.json.choices[0] &&
            res.json.choices[0].message && res.json.choices[0].message.content;
          return parseInfo(content);
        });
    }
    return sendRequest(state.target, '/api/chat', {
      model: model,
      messages: messages,
      stream: false
    }, ms).then(function (res) {
      if (!res || res.status < 200 || res.status >= 300) throw errorFromResponse(res);
      if (res.json && res.json.error) throw errorFromResponse(res);
      var body = res.json;
      if (!body || typeof body.text !== 'string') throw makeError('网关没有返回会话信息', 'bad_response');
      return parseInfo(body.text);
    });
  }

  /* P2P loader gateway scheduling.
     The loader gateway serializes /api/chat per model slot, while the full DSH
     client opens several streams/RPCs at once. Instead of one global FIFO
     chain, run bounded concurrent info calls with priorities:
       - high lane: interactive/read-only info (webRpc, streamOpen/Poll/Send/End, ...) max 3;
       - low lane: bulky resources (webBundle, webFetch) max 1;
       - streamCancel/streamClose bypass the queue entirely;
       - streamPoll/streamSend/streamEnd sharing a streamId keep FIFO order;
       - queued entries whose caller timeout already elapsed are dropped before start.
     Local loader requests stay fully concurrent and skip this scheduler. */
  function p2pInfoStreamKey(action, extra, orderedActions) {
    if (!orderedActions[action]) return '';
    if (!extra || typeof extra !== 'object') return '';
    var sid = extra.streamId;
    return (sid == null || sid === '') ? '' : String(sid);
  }
  function createP2pInfoScheduler(runFn, options) {
    options = options || {};
    var highLimit = options.highLimit || P2P_INFO_HIGH_LIMIT;
    var lowLimit = options.lowLimit || P2P_INFO_LOW_LIMIT;
    var queueLimit = options.queueLimit || P2P_INFO_QUEUE_LIMIT;
    var directActions = options.directActions || P2P_INFO_DIRECT_ACTIONS;
    var lowActions = options.lowActions || P2P_INFO_LOW_ACTIONS;
    var orderedActions = options.orderedActions || P2P_INFO_ORDERED_ACTIONS;
    var highQ = [], lowQ = [], streamBusy = {};
    var activeHigh = 0, activeLow = 0;
    var stats = { started: 0, done: 0, failed: 0, cancelled: 0, peakHigh: 0, peakLow: 0 };

    function removeFrom(q, entry) {
      var i = q.indexOf(entry);
      if (i >= 0) q.splice(i, 1);
    }
    function runnableIndex(q) {
      for (var i = 0; i < q.length; i++) {
        var e = q[i];
        if (e.finished) { q.splice(i, 1); i -= 1; continue; }
        if (e.streamKey && streamBusy[e.streamKey]) continue;
        return i;
      }
      return -1;
    }
    function pump() {
      while (activeHigh < highLimit) {
        var hi = runnableIndex(highQ);
        if (hi < 0) break;
        start(highQ.splice(hi, 1)[0], 'high');
      }
      while (activeLow < lowLimit) {
        var li = runnableIndex(lowQ);
        if (li < 0) break;
        start(lowQ.splice(li, 1)[0], 'low');
      }
    }
    function finishLane(entry, lane, err, value) {
      if (entry.finished) return;
      entry.finished = true;
      if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
      if (lane === 'high') activeHigh -= 1; else activeLow -= 1;
      if (entry.streamKey && streamBusy[entry.streamKey] === entry) delete streamBusy[entry.streamKey];
      if (!entry.settled) {
        entry.settled = true;
        if (err) { stats.failed += 1; entry.reject(err); } else { stats.done += 1; entry.resolve(value); }
      }
      pump();
    }
    function start(entry, lane) {
      if (!entry || entry.finished) { pump(); return; }
      var remaining = entry.deadline - Date.now();
      if (remaining <= 0) {
        entry.finished = true;
        if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
        if (!entry.settled) {
          entry.settled = true;
          stats.cancelled += 1;
          entry.reject(makeError('会话信息请求排队超时', 'info_queue_timeout'));
        }
        pump();
        return;
      }
      entry.lane = lane;
      if (lane === 'high') { activeHigh += 1; if (activeHigh > stats.peakHigh) stats.peakHigh = activeHigh; }
      else { activeLow += 1; if (activeLow > stats.peakLow) stats.peakLow = activeLow; }
      if (entry.streamKey) streamBusy[entry.streamKey] = entry;
      stats.started += 1;
      var pending;
      try { pending = Promise.resolve(runFn(entry.action, entry.extra, remaining)); }
      catch (e) { pending = Promise.reject(e); }
      pending.then(function (value) { finishLane(entry, lane, null, value); },
                   function (err) { finishLane(entry, lane, err || makeError('会话信息请求失败', 'info_failed')); });
    }
    function schedule(action, extra, timeout) {
      var act = String(action || '');
      var ms = (typeof timeout === 'number' && timeout > 0) ? timeout : 20000;
      if (directActions[act]) return runFn(act, extra, ms);
      return new Promise(function (resolve, reject) {
        var lane = lowActions[act] ? 'low' : 'high';
        var q = lane === 'low' ? lowQ : highQ;
        if (q.length >= queueLimit) { stats.cancelled += 1; reject(makeError('会话信息请求排队已满', 'info_busy')); return; }
        var entry = {
          action: act, extra: extra, lane: '', queue: q,
          streamKey: p2pInfoStreamKey(act, extra, orderedActions),
          deadline: Date.now() + ms, settled: false, finished: false,
          timer: null, resolve: resolve, reject: reject
        };
        entry.timer = setTimeout(function () {
          if (entry.settled) return;
          if (!entry.lane) {
            // Still queued: drop it so it never starts and free the queue slot.
            removeFrom(q, entry);
            entry.finished = true;
            entry.settled = true;
            stats.cancelled += 1;
            reject(makeError('会话信息请求排队超时', 'info_queue_timeout'));
            return;
          }
          // Already running: reject the caller now; the lane is released when
          // the underlying request settles (its own timer shares this budget).
          entry.settled = true;
          stats.cancelled += 1;
          reject(makeError('P2P 请求超时', 'timeout'));
        }, ms);
        q.push(entry);
        pump();
      });
    }
    function statsView() {
      return {
        activeHigh: activeHigh, activeLow: activeLow, highQueued: highQ.length, lowQueued: lowQ.length,
        peakHigh: stats.peakHigh, peakLow: stats.peakLow, started: stats.started, done: stats.done,
        failed: stats.failed, cancelled: stats.cancelled
      };
    }
    return { schedule: schedule, stats: statsView };
  }
  var p2pInfoScheduler = createP2pInfoScheduler(function (action, extra, timeout) {
    return requestInfoDirect(action, extra, timeout);
  });
  function requestInfo(action, extra, timeout) {
    if (isLocalActive()) return requestInfoDirect(action, extra, timeout);
    return p2pInfoScheduler.schedule(action, extra, timeout);
  }

  function computeViewport() {
    var box = (state.view === 'cast' && els.castView) ? els.castView : null;
    var w = Math.max(320, Number(box ? box.clientWidth : window.innerWidth) || 320);
    var h = Math.max(320, Number(box ? box.clientHeight : window.innerHeight) || 320);
    var maxSide = 2560;
    var sc = Math.min(1, maxSide / Math.max(w, h));
    w = Math.max(320, Math.round(w * sc));
    h = Math.max(320, Math.round(h * sc));
    var dpr = Math.max(1, Math.min(2, Number(window.devicePixelRatio) || 1));
    var area = w * h;
    if (area * dpr * dpr > 4000000) dpr = Math.max(1, Math.sqrt(4000000 / area));
    dpr = Math.max(1, Math.min(2, Math.round(dpr * 100) / 100));
    state.viewport = { width: w, height: h, deviceScaleFactor: dpr };
  }
  function startPolling() {
    // "Polling" now means ensuring the original DSH Harness iframe is loaded.
    // No JPEG frame or projected input is ever sent.
    if (state.view !== 'cast') return;
    if (state.harnessReload || !state.harnessLoaded) {
      loadHarnessFrame();
      return;
    }
    hideCastOverlay();
  }
  function kickPoll(delay) {
    // Legacy projection polling entry point. Kept as a no-op so resize and
    // input paths from the 1.2.x projection UI cannot restart frame polling.
  }
  function showFrame(uri, seq) {
    if (!els.screenImg) return;
    var token = ++state.frameLoad;
    var pre = new Image();
    pre.onload = function () {
      if (token !== state.frameLoad) return;
      try {
        els.screenImg.src = uri;
        els.screenImg.hidden = false;
        state.hasFrame = true;
        if (typeof seq === 'number') state.displayedSeq = seq;
        hideCastOverlay();
      } catch (e) {}
    };
    pre.src = uri;
  }
  function runPoll() {
    if (!state.polling || state.pollBusy) return;
    if (!canPollNow()) {
      if (state.view === 'cast' && !state.hasFrame && !state.overlayVisible) {
        showCastOverlay('等待连接和 DSH 模型', '同步端尚未取得 DSH 画面…', false);
      }
      return;
    }
    state.pollBusy = true;
    state.pollAgain = false;
    var gen = state.gen;
    var target = state.target;
    var seq = state.pollSeq;
    var inputs = state.inputs.splice(0, 32);
    var force = state.forceNext || !state.hasFrame;
    computeViewport();
    var cmd = { v: 1, op: 'sync', inputs: inputs, force: force, viewport: state.viewport };
    var timeout = state.hasFrame ? 20000 : 35000;
    var nextDelay = 650;
    function sameConnection() {
      return gen === state.gen && seq === state.pollSeq && target === state.target;
    }
    requestSync(cmd, timeout).then(function (frame) {
      if (!sameConnection()) return;
      if (frame.w) state.frameW = Number(frame.w) || state.frameW;
      if (frame.h) state.frameH = Number(frame.h) || state.frameH;
      if (typeof frame.seq === 'number') state.frameSeq = frame.seq;
      if (frame.frame) showFrame('data:image/jpeg;base64,' + frame.frame, frame.seq);
      state.forceNext = false;
      state.lastError = '';
      if (isLocalActive()) state.local.fails = 0;
      if (!frame.frame && state.hasFrame) hideCastOverlay();
      updateUI();
      nextDelay = inputs.length ? 180 : (frame.changed ? 400 : 650);
    }).catch(function (err) {
      if (!sameConnection()) return;
      var msg = humanError(err);
      state.lastError = msg;
      state.forceNext = true;
      logLine('投射请求失败：' + msg);
      if (isLocalActive()) {
        state.local.fails += 1;
        if (!state.hasFrame || state.local.fails >= 2) {
          showCastOverlay('本机 DSH 请求失败', msg, true);
        } else if (msg !== state.inputErrorShown) {
          showCastToast(msg);
          state.inputErrorShown = msg;
        }
        nextDelay = 1200;
        return;
      }
      if (isOfflineError(err) && (String(err.code || '') === 'not_connected' || !isPeerConnected(target))) {
        if (!isPeerConnected(target)) {
          handlePeerLost(target);
          return;
        }
      }
      if (!state.hasFrame) {
        showCastOverlay('DSH 画面获取失败', msg, true);
      } else {
        if (msg !== state.inputErrorShown) {
          showCastToast(msg);
          state.inputErrorShown = msg;
        }
      }
      if (String(err.code || '').indexOf('model') >= 0 || /dsh-screen|槽位|模型/.test(msg)) {
        clearTarget();
        stopPolling();
        state.pollBusy = false;
        scheduleProbe(400);
      }
      nextDelay = isOfflineError(err) ? 1600 : 1000;
    }).then(function () {
      state.pollBusy = false;
      if (gen !== state.gen) return;
      if (state.pollAgain) {
        state.pollAgain = false;
        if (state.polling && canPollNow()) kickPoll(0);
      } else if (state.polling && canPollNow()) {
        kickPoll(nextDelay);
      }
    });
  }

  /* ----------------------------- input ----------------------------- */
  function queueInput(input) {
    // 1.3.0: keyboard and pointer input belongs to the local preset UI only.
    // Never queue synthetic input for the retired screen-projection protocol.
    return;
    if (!input) return;
    if (state.view !== 'cast' || !canSendInput()) {
      return;
    }
    if (state.inputs.length >= 200) {
      if (state.view === 'cast') showCastToast('操作太快，请稍候');
      return;
    }
    state.inputs.push(input);
    if (!state.polling) startPolling();
    else if (state.pollBusy) state.pollAgain = true;
    else kickPoll(0);
  }
  function captureInputValue() {
    if (!els.keyCapture) return;
    var value = String(els.keyCapture.value || '');
    if (!value) return;
    els.keyCapture.value = '';
    sendTextToRemote(value);
  }
  function sendTextToRemote(value) {
    if (!value) return;
    var text = String(value).slice(0, 4000);
    if (!text) return;
    if (text.length > 4000) text = text.slice(0, 4000);
    queueInput({ t: 'text', text: text });
  }
  function flushCaptionInput() {
    if (els.keyCapture && !composing) captureInputValue();
  }
  function clearTextBuffers() {
    if (els.keyCapture) { try { els.keyCapture.value = ''; } catch (e) {} }
    composing = false;
  }
  function scrollToInput(e) {
    if (!els.keyCapture) return;
    try {
      var pad = 6;
      var x = Math.max(pad, Math.min(window.innerWidth - pad, e.clientX));
      var y = Math.max(pad, Math.min(window.innerHeight - pad, e.clientY));
      els.keyCapture.style.left = Math.round(x) + 'px';
      els.keyCapture.style.top = Math.round(y) + 'px';
      els.keyCapture.focus({ preventScroll: true });
    } catch (err) {
      try { els.keyCapture.focus(); } catch (e2) {}
    }
  }
  function displayedImageRect() {
    if (!els.screenImg || !state.frameW || !state.frameH) return null;
    var r = els.screenImg.getBoundingClientRect();
    if (!r || r.width <= 1 || r.height <= 1) return null;
    var scale = Math.min(r.width / state.frameW, r.height / state.frameH);
    var w = state.frameW * scale;
    var h = state.frameH * scale;
    return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, width: w, height: h };
  }
  function normalizePointer(clientX, clientY) {
    var r = displayedImageRect();
    if (!r) return null;
    if (clientX < r.left || clientX > r.left + r.width || clientY < r.top || clientY > r.top + r.height) return null;
    return { x: (clientX - r.left) / r.width, y: (clientY - r.top) / r.height };
  }
  function onViewerPointerDown(e) {
    if (!canInteract()) return;
    if (e.button != null && e.button !== 0) return;
    if (els.settingsPanel && !els.settingsPanel.classList.contains('hidden')) return;
    var g = normalizePointer(e.clientX, e.clientY);
    if (!g) return;
    state.drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, g: g };
    try { els.screenImg.setPointerCapture(e.pointerId); } catch (err) {}
    if (e.cancelable) e.preventDefault();
    scrollToInput(e);
  }
  function onViewerPointerMove(e) {
    if (!state.drag || e.pointerId !== state.drag.id) return;
    if (e.cancelable) e.preventDefault();
  }
  function onViewerPointerUp(e, cancelled) {
    if (!state.drag || e.pointerId !== state.drag.id) return;
    var g = state.drag;
    state.drag = null;
    try { els.screenImg.releasePointerCapture(e.pointerId); } catch (err) {}
    if (cancelled) return;
    if (e.cancelable) e.preventDefault();
    var dx = e.clientX - g.sx;
    var dy = e.clientY - g.sy;
    var dist = Math.sqrt(dx * dx + dy * dy);
    var rect = displayedImageRect();
    if (!rect) return;
    if (dist < 6) {
      queueInput({ t: 'tap', x: Math.max(0, Math.min(1, g.g.x)), y: Math.max(0, Math.min(1, g.g.y)) });
    } else {
      queueInput({
        t: 'scroll', x: g.g.x, y: g.g.y,
        dx: Math.max(-2, Math.min(2, -dx / rect.width)),
        dy: Math.max(-2, Math.min(2, -dy / rect.height))
      });
    }
  }
  function flushScroll() {
    clearTimeout(state.scrollTimer);
    state.scrollTimer = null;
    var s = state.scrollAccum;
    state.scrollAccum = null;
    if (!s || !canInteract()) return;
    queueInput({
      t: 'scroll', x: s.x, y: s.y,
      dx: Math.max(-2, Math.min(2, s.dx)),
      dy: Math.max(-2, Math.min(2, s.dy))
    });
  }
  function onViewerWheel(e) {
    if (!canInteract()) return;
    var g = normalizePointer(e.clientX, e.clientY);
    if (!g) return;
    if (e.cancelable) e.preventDefault();
    var rect = displayedImageRect();
    if (!rect) return;
    var mode = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? rect.height : 1);
    var dx = (e.deltaX || 0) * mode / Math.max(1, rect.width * 1.6);
    var dy = (e.deltaY || 0) * mode / Math.max(1, rect.height * 1.6);
    if (!state.scrollAccum) state.scrollAccum = { x: g.x, y: g.y, dx: 0, dy: 0 };
    state.scrollAccum.x = g.x;
    state.scrollAccum.y = g.y;
    state.scrollAccum.dx += dx;
    state.scrollAccum.dy += dy;
    if (!state.scrollTimer) state.scrollTimer = setTimeout(flushScroll, 45);
  }

  function isImeKey(e) {
    return e.isComposing || e.keyCode === 229 || e.key === 'Process' || e.key === 'Unidentified';
  }
  function onKeyCaptureKeyDown(e) {
    if (!canInteract()) return;
    if (isImeKey(e)) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    var key = KEY_NAMES[e.key];
    if (key) {
      if (e.cancelable) e.preventDefault();
      queueInput({ t: 'key', key: key });
    }
  }
  function onKeyCaptureInput(e) {
    if (!els.keyCapture) return;
    if (composing || (e && e.isComposing)) return;
    if (els.keyCapture.value) captureInputValue();
  }
  function onCompositionStart() {
    composing = true;
  }
  function onCompositionEnd() {
    composing = false;
    setTimeout(function () {
      if (!composing) captureInputValue();
    }, 0);
  }
  function onWindowShortcut(e) {
    var key = e.key;
    if (key === 'F11' || e.code === 'F11') {
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
      toggleFullscreen();
      return;
    }
    if (key === 'F2' || e.code === 'F2') {
      if (!state.pairActive) {
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
        toggleSettings();
      }
      return;
    }
    if ((key === 'Escape' || e.code === 'Escape') && state.settingsOpen) {
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
      closeSettings();
    }
  }

  function handleSettingsDotClick() {
    openSettings();
  }
  function handleSettingsCloseClick() { closeSettings(); }
  function handleSettingsShadeClick(e) {
    if (e && e.target === els.settingsShade) closeSettings();
  }
  function handleFullscreenClick() {
    toggleFullscreen();
    if (els.settingsPanel) {
      // Keep the panel open so the user can see the result; closing is manual.
    }
  }
  function handleReloadDshClick() {
    closeSettings();
    if (state.view === 'cast') {
      logLine('刷新完整 Harness 界面');
      reloadHarnessFrame();
    }
  }
  function handlePanelDisconnectClick() {
    closeSettings();
    disconnectToConnect();
  }
  function handleOverlayRetryClick() {
    if (state.view === 'cast' && state.transport === 'local') {
      retryLocalConnection();
      return;
    }
    if (state.view === 'cast') {
      // Stay on the cast page; this reconnects in place and shows the
      // loading overlay until the first new frame arrives.
    }
    startConnect();
  }
  function handleOverlayBackClick() {
    disconnectToConnect();
  }
  function handleOnline() {
    if (state.view === 'cast' && state.link && state.joined && state.target) {
      state.forceNext = true;
      if (canPollNow()) startPolling();
    }
  }
  function handleResize() {
    if (state.view !== 'cast') return;
    clearTimeout(state.resizeTimer);
    state.resizeTimer = setTimeout(function () {
      if (state.view !== 'cast') return;
      state.forceNext = true;
      if (canPollNow()) {
        if (state.pollBusy) state.pollAgain = true;
        else kickPoll(0);
      }
    }, 180);
  }
  function handleVisibility() {
    if (document.hidden) {
      if (state.polling) stopPolling();
    } else if (state.view === 'cast' && canPollNow()) {
      state.forceNext = true;
      startPolling();
    }
  }

  function onWasabiError(ev) {
    if (!state.link) return;
    var m = (ev && ev.detail) || {};
    var code = String(m.code || m.why || '');
    if (code === 'NOT_PAIRED' || m.pair_code) {
      beginPair(m);
      return;
    }
    if (state.pairActive) {
      // While waiting for phone approval, the link is closed with code 4003
      // after every NOT_PAIRED attempt; keep the authorization gate open.
      if (code === 'RATE_LIMIT') {
        logLine('手机授权等待期间触发限流，稍后自动重试');
        return;
      }
      if (code === 'ROOM_CLOSED' || code === 'ROOM_FULL' || code === 'CLIENT_OUTDATED' ||
          code === 'PAIR_LIMIT' || code === 'ID_INVALID' || code === 'BAD_SIG') {
        handleFatalCode(code, m);
      }
      return;
    }
    logLine('信令错误：' + code + (m.why ? ' / ' + m.why : ''));
    if (code === 'RATE_LIMIT') {
      setStatus('操作太频繁，信令会自动重试…', 'warn');
      return;
    }
    if (code) handleFatalCode(code, m);
  }
  function onWasabiJoined(ev) {
    if (state.link && !state.joined) handleJoined((ev && ev.detail) || {});
  }

  function bindDom() {
    if (els.actionCreate) els.actionCreate.addEventListener('change', function () {
      if (!els.actionCreate.checked) return;
      cfg.action = 'create';
      saveCfg();
      syncActionUI();
      updateUI();
      refreshConnectHint();
    });
    if (els.actionJoin) els.actionJoin.addEventListener('change', function () {
      if (!els.actionJoin.checked) return;
      cfg.action = 'join';
      saveCfg();
      syncActionUI();
      updateUI();
      refreshConnectHint();
    });
    if (els.roomInput) {
      els.roomInput.addEventListener('input', function () {
        var v = normalizeJoinRoom(els.roomInput.value);
        if (els.roomInput.value !== v) els.roomInput.value = v;
        cfg.room = v;
      });
      els.roomInput.addEventListener('blur', function () {
        var v = normalizeJoinRoom(els.roomInput.value);
        els.roomInput.value = v;
        cfg.room = v;
        saveCfg();
      });
    }
    if (els.keyInput) {
      els.keyInput.addEventListener('blur', function () {
        var v = normalizeKey(els.keyInput.value);
        els.keyInput.value = v;
        cfg.key = v;
        saveCfg();
      });
    }
    if (els.copyRoomBtn) els.copyRoomBtn.addEventListener('click', function () {
      copyValue(cfg.room, els.copyRoomBtn);
    });
    if (els.copyKeyBtn) els.copyKeyBtn.addEventListener('click', function () {
      copyValue(cfg.key, els.copyKeyBtn);
    });
    if (els.nameInput) {
      els.nameInput.addEventListener('input', function () {
        var nm = normalizeName(els.nameInput.value);
        if (els.panelName) els.panelName.textContent = nm || DEFAULT_NAME;
      });
    }
    if (els.connectBtn) els.connectBtn.addEventListener('click', startConnect);
    if (els.disconnectBtn) els.disconnectBtn.addEventListener('click', disconnectToConnect);
    if (els.localRefreshBtn) els.localRefreshBtn.addEventListener('click', function () {
      if (state.local.checking) return;
      setStatus('正在检测本机 DSH…', 'warn');
      updateUI();
      probeLocalLoader().then(function () { refreshConnectHint(); });
    });
    if (els.preferLocalCheck) els.preferLocalCheck.addEventListener('change', function () {
      cfg.preferLocal = !!els.preferLocalCheck.checked;
      saveCfg();
      updateUI();
      if (cfg.preferLocal && hasLocalBridge() && !state.local.checking) {
        setStatus('正在检测本机 DSH…', 'warn');
        probeLocalLoader().then(function () { refreshConnectHint(); });
      } else {
        refreshConnectHint();
      }
    });
    if (els.pairCancelBtn) els.pairCancelBtn.addEventListener('click', pairCancel);
    if (els.pairContinueBtn) els.pairContinueBtn.addEventListener('click', pairContinue);
    if (els.settingsDot) els.settingsDot.addEventListener('click', handleSettingsDotClick);
    if (els.globalSettingsBtn) els.globalSettingsBtn.addEventListener('click', function () {
      if (state.pairActive) return;
      toggleSettings();
    });
    if (els.harnessFrame) els.harnessFrame.addEventListener('load', function () {
      try {
        var src = String(els.harnessFrame.src || '');
        if (!src || src === 'about:blank') return;
      } catch (e) { return; }
      if (els.harnessLoading) els.harnessLoading.classList.add('hidden');
      hideCastOverlay();
      syncHarnessTheme();
      syncHarnessTitlebarOffset();
      try {
        if (state.themeObserver) state.themeObserver.disconnect();
        var themeDoc = harnessDocument();
        if (themeDoc && themeDoc.documentElement && typeof MutationObserver === 'function') {
          state.themeObserver = new MutationObserver(function () {
            syncHarnessTheme();
            syncHarnessTitlebarOffset();
          });
          state.themeObserver.observe(themeDoc.documentElement, {
            attributes: true,
            subtree: true,
            attributeFilter: ['data-ds-dark-theme', 'data-sidebar-collapsed']
          });
        }
      } catch (e) {}
    });
    if (els.settingsCloseBtn) els.settingsCloseBtn.addEventListener('click', handleSettingsCloseClick);
    if (els.settingsShade) els.settingsShade.addEventListener('click', handleSettingsShadeClick);
    if (els.fullscreenBtn) els.fullscreenBtn.addEventListener('click', handleFullscreenClick);
    if (els.reloadDshBtn) els.reloadDshBtn.addEventListener('click', handleReloadDshClick);
    if (els.disconnectPanelBtn) els.disconnectPanelBtn.addEventListener('click', handlePanelDisconnectClick);
    if (els.siteBtn) els.siteBtn.addEventListener('click', openSite);
    if (els.siteBtn2) els.siteBtn2.addEventListener('click', openSite);
    if (els.adClose) els.adClose.addEventListener('click', closeLoaderAds);
    if (els.overlayRetryBtn) els.overlayRetryBtn.addEventListener('click', handleOverlayRetryClick);
    if (els.overlayBackBtn) els.overlayBackBtn.addEventListener('click', handleOverlayBackClick);
    if (els.screenImg) {
      els.screenImg.addEventListener('pointerdown', onViewerPointerDown);
      els.screenImg.addEventListener('pointermove', onViewerPointerMove);
      els.screenImg.addEventListener('pointerup', function (e) { onViewerPointerUp(e, false); });
      els.screenImg.addEventListener('pointercancel', function (e) { onViewerPointerUp(e, true); });
      els.screenImg.addEventListener('wheel', onViewerWheel, { passive: false });
      els.screenImg.addEventListener('dragstart', function (e) { if (e.cancelable) e.preventDefault(); });
      els.screenImg.addEventListener('contextmenu', function (e) { if (e.cancelable) e.preventDefault(); });
    }
    if (els.keyCapture) {
      els.keyCapture.addEventListener('keydown', onKeyCaptureKeyDown);
      els.keyCapture.addEventListener('input', onKeyCaptureInput);
      els.keyCapture.addEventListener('compositionstart', onCompositionStart);
      els.keyCapture.addEventListener('compositionend', onCompositionEnd);
    }
    document.addEventListener('keydown', onWindowShortcut, true);
    window.addEventListener('resize', handleResize);
    window.addEventListener('focus', function () {
      if (canInteract()) focusCapture();
    });
    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('wasabi-link-error', onWasabiError);
    window.addEventListener('wasabi-link-joined', onWasabiJoined);
    window.addEventListener('beforeunload', function () {
      try { if (state.link) state.link.close(); } catch (e) {}
    });
  }

  async function init() {
    els.app = $('app');
    els.connectView = $('connectView');
    els.castView = $('castView');
    els.adBand = $('adBand');
    els.adBandInner = $('adBandInner');
    els.adClose = $('adClose');
    els.actionCreate = $('actionCreate');
    els.actionJoin = $('actionJoin');
    els.roomField = $('roomField');
    els.roomInput = $('roomInput');
    els.keyInput = $('keyInput');
    els.keyLabel = $('keyLabel');
    els.roomResult = $('roomResult');
    els.resultRoom = $('resultRoom');
    els.resultKey = $('resultKey');
    els.copyRoomBtn = $('copyRoomBtn');
    els.copyKeyBtn = $('copyKeyBtn');
    els.nameInput = $('nameInput');
    els.connectBtn = $('connectBtn');
    els.disconnectBtn = $('disconnectBtn');
    els.connectStatus = $('connectStatus');
    els.linkBadge = $('linkBadge');
    els.connectDeviceId = $('connectDeviceId');
    els.logBox = $('logBox');
    els.siteBtn = $('siteBtn');
    els.siteBtn2 = $('siteBtn2');
    els.screenImg = $('screenImg');
    els.castOverlay = $('castOverlay');
    els.castOverlayTitle = $('castOverlayTitle');
    els.castOverlayText = $('castOverlayText');
    els.castOverlayActions = $('castOverlayActions');
    els.overlayRetryBtn = $('overlayRetryBtn');
    els.overlayBackBtn = $('overlayBackBtn');
    els.castHint = $('castHint');
    els.castToast = $('castToast');
    els.keyCapture = $('keyCapture');
    els.settingsDot = $('settingsDot');
    els.pairGate = $('pairGate');
    els.pairCode = $('pairCode');
    els.pairCountdown = $('pairCountdown');
    els.pairDeviceId = $('pairDeviceId');
    els.pairContinueBtn = $('pairContinueBtn');
    els.pairCancelBtn = $('pairCancelBtn');
    els.syncTopbar = $('dshTitlebar');
    els.appMenuBtn = $('dshAppMenuBtn');
    els.editMenuBtn = $('dshEditMenuBtn');
    els.menuPopup = $('dshMenuPopup');
    els.titlebarDrag = $('dshTitlebarDrag');
    els.winMinBtn = $('winMinBtn');
    els.winMaxBtn = $('winMaxBtn');
    els.winCloseBtn = $('winCloseBtn');
    els.aboutDialog = $('aboutDialog');
    els.aboutShade = $('aboutShade');
    els.aboutCloseBtn = $('aboutCloseBtn');
    els.aboutHarnessVersion = $('aboutHarnessVersion');
    els.globalSettingsBtn = $('globalSettingsBtn');
    els.fullHarnessBtn = $('fullHarnessBtn');
    els.harnessFrame = $('harnessFrame');
    els.harnessLoading = $('harnessLoading');
    els.globalConnState = $('globalConnState');
    els.settingsPanel = $('settingsPanel');
    els.settingsSimpleStatus = $('settingsSimpleStatus');
    els.settingsTitle = $('settingsTitle');
    els.settingsShade = $('settingsShade');
    els.settingsCloseBtn = $('settingsCloseBtn');
    els.fullscreenBtn = $('fullscreenBtn');
    els.reloadDshBtn = $('reloadDshBtn');
    els.disconnectPanelBtn = $('disconnectPanelBtn');
    els.panelRoom = $('panelRoom');
    els.panelKey = $('panelKey');
    els.panelName = $('panelName');
    els.panelTarget = $('panelTarget');
    els.panelDeviceId = $('panelDeviceId');
    els.panelMode = $('panelMode');
    els.localPanel = $('localPanel');
    els.localTitle = $('localTitle');
    els.localHint = $('localHint');
    els.localRefreshBtn = $('localRefreshBtn');
    els.preferLocalCheck = $('preferLocalCheck');

    supported = supportsP2P();
    if (supported) fetchEndpoints();
    bindNativeBridge();
    await loadCfg();
    syncP2PInputs();
    bindTitlebar();
    bindDom();
    loadDeviceIdentity();
    startLoaderAds();
    updateUI();
    refreshConnectHint();
    logLine('DIY-GO-同步端 1.3.7 已启动（完整 DeepSeek Harness 界面 / P2P 5.0 秒连与同房全互联 / 手机授权准入 / 本机 DSH 直连优先 / 广告可关闭）');
    if (hasLocalBridge()) {
      if (cfg.preferLocal !== false) setStatus('正在自动检测本机 DSH…', 'warn');
      probeLocalLoader().then(function (info) {
        refreshConnectHint();
        if (maybeAutoLocal(info)) return;
        maybeAutoSavedP2P();
      }).catch(function () { maybeAutoSavedP2P(); });
    } else {
      maybeAutoSavedP2P();
    }
    scheduleAutoLocalProbe();
  }

  // Bridge used by the bundled full-Harness iframe. It exposes only JSON session
  // information and routes its gear button to the sync-client settings modal.
  window.__diygoApp = {
    isReady: function () { return state.view === 'cast' && canPollNow(); },
    requestInfo: requestInfo,
    downloadBegin: downloadBegin,
    downloadAppend: downloadAppend,
    downloadEnd: downloadEnd,
    openSettings: function () {
      if (!state.pairActive) openSettings();
    },
    openHarness: function () {
      if (state.view === 'cast') reloadHarnessFrame();
    },
    toast: function (text) {
      if (state.view === 'cast') showCastToast(text);
    },
    log: function (message) {
      logLine(String(message == null ? '' : message));
    }
  };

  window.__diygoSyncTestHooks = { createP2pInfoScheduler: createP2pInfoScheduler, sendRequest: sendRequest, handlePeerMessage: handlePeerMessage, state: state };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { init().catch(function (e) { try { console.error(e); } catch (x) {} }); });
  } else {
    init().catch(function (e) { try { console.error(e); } catch (x) {} });
  }

  window.__diygoSyncDebug = function () {
    var peerInfo = {};
    Object.keys(state.peers).forEach(function (pid) {
      peerInfo[pid] = { connected: !!state.peers[pid].connected, name: state.peers[pid].name, deviceId: state.peers[pid].deviceId || '' };
    });
    var connectedMesh = connectedPeerIds();
    return JSON.stringify({
      view: state.view,
      starting: state.starting,
      joined: state.joined,
      linkState: state.linkState,
      pairActive: state.pairActive,
      pairCode: state.pairCode ? '******' : '',
      pairId: state.pairId ? '******' : '',
      pairExpiresIn: state.pairActive ? Math.max(0, Math.ceil((state.pairExpiresAt - now()) / 1000)) : 0,
      action: cfg.action,
      hasKey: !!cfg.key,
      deviceId: state.deviceId,
      peers: peerInfo,
      mesh: { totalRoomPeers: Object.keys(state.peers).length, connectedCount: connectedMesh.length, connectedPeerIds: connectedMesh },
      transport: state.transport,
      target: state.target,
      model: state.model,
      local: { checking: state.local.checking, checked: state.local.checked, present: state.local.present, available: state.local.available, model: state.local.model, hasBase: !!state.local.base, active: state.local.active, fails: state.local.fails, error: state.local.error },
      frame: { w: state.frameW, h: state.frameH, seq: state.frameSeq, hasFrame: state.hasFrame, displayedSeq: state.displayedSeq },
      overlayVisible: state.overlayVisible,
      settingsOpen: state.settingsOpen,
      inputCount: state.inputs.length,
      lastError: state.lastError,
      fatal: state.fatal,
      room: cfg.room,
      name: cfg.name,
      viewport: state.viewport,
      infoQueue: p2pInfoScheduler.stats(),
      ad: {
        visible: state.ad.visible,
        loaded: state.ad.loaded,
        slotCount: state.ad.slotCount,
        imageSlides: state.ad.imageSlides,
        imageIndex: state.ad.imageIndex,
        dismissed: state.ad.dismissed,
        refreshActive: !!state.ad.timer
      }
    });
  };
})();
