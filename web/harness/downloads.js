/* DIY-GO full-Harness download bridge.
 *
 * DSH's browser download paths create an <a download> and let the browser
 * download manager fetch an API route. Inside the DIY-GO WebView/iframe the
 * DSH origin is a local shell, so that route must go through the info tunnel
 * instead. Fetch the bytes here and hand them to the native save bridge.
 */
(function installDiyGoDownloads() {
  if (window.__diygoDownloadBridgeInstalled) return;
  window.__diygoDownloadBridgeInstalled = true;

  var transport = window.__DSH_TRANSPORT__ || null;
  var originalAnchorClick = HTMLAnchorElement.prototype.click;
  var CHUNK_SIZE = 64 * 1024;

  function bytesToBase64(bytes) {
    var binary = '';
    var size = 0x8000;
    for (var i = 0; i < bytes.length; i += size) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + size));
    }
    return btoa(binary);
  }

  function safeDownloadName(value) {
    var name = String(value || '');
    name = name.replace(/\\/g, '/');
    name = name.slice(name.lastIndexOf('/') + 1);
    name = name.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_').trim();
    name = name.replace(/[. ]+$/g, '');
    if (!name || name === '.' || name === '..') name = 'download.bin';
    return name.slice(0, 180);
  }

  function safeMime(value) {
    var mime = String(value || '').split(';')[0].trim().toLowerCase();
    if (!mime || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mime)) mime = 'application/octet-stream';
    return mime.slice(0, 120);
  }

  function filenameFromDisposition(value) {
    if (!value) return '';
    var match = /filename\*=UTF-8''([^;]+)/i.exec(value);
    if (match) {
      try { return decodeURIComponent(match[1].trim().replace(/^"|"$/g, '')); } catch (e) {}
    }
    match = /filename="?([^";]+)"?/i.exec(value);
    return match ? match[1].trim() : '';
  }

  function filenameFromUrl(href) {
    try {
      var url = new URL(href, document.baseURI);
      var fromQuery = url.searchParams.get('name') || url.searchParams.get('filename') || '';
      if (fromQuery) return fromQuery;
      var leaf = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
      return leaf || '';
    } catch (e) { return ''; }
  }

  function nativeSaver() {
    try {
      var parentApp = window.parent && window.parent !== window ? window.parent.__diygoApp : null;
      if (parentApp && typeof parentApp.downloadBegin === 'function'
          && typeof parentApp.downloadAppend === 'function'
          && typeof parentApp.downloadEnd === 'function') {
        return {
          begin: function (id, name, mime) { parentApp.downloadBegin(id, name, mime); },
          append: function (id, chunk) { parentApp.downloadAppend(id, chunk); },
          end: function (id, ok, message) { parentApp.downloadEnd(id, ok, message); }
        };
      }
    } catch (e) {}
    try {
      var bridge = window.DiyGo;
      if (bridge && typeof bridge.beginDownload === 'function'
          && typeof bridge.appendDownload === 'function'
          && typeof bridge.finishDownload === 'function') {
        return {
          begin: function (id, name, mime) { bridge.beginDownload(id, name, mime); },
          append: function (id, chunk) { bridge.appendDownload(id, chunk); },
          end: function (id, ok, message) { bridge.finishDownload(id, ok ? 'true' : 'false', String(message || '')); }
        };
      }
    } catch (e) {}
    return null;
  }

  function fallbackBrowserDownload(name, mime, bytes) {
    var blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
    var url = URL.createObjectURL(blob);
    var anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    anchor.style.display = 'none';
    try { originalAnchorClick.call(anchor); } catch (e) {}
    setTimeout(function () { try { URL.revokeObjectURL(url); } catch (e) {} }, 60000);
  }

  async function streamToSaver(saver, id, response) {
    if (response.body && typeof response.body.getReader === 'function') {
      var reader = response.body.getReader();
      while (true) {
        var chunk = await reader.read();
        if (chunk.done) break;
        var value = chunk.value;
        if (!(value instanceof Uint8Array)) value = new Uint8Array(value);
        saver.append(id, bytesToBase64(value));
      }
      return;
    }
    var bytes = new Uint8Array(await response.arrayBuffer());
    for (var offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
      saver.append(id, bytesToBase64(bytes.subarray(offset, offset + CHUNK_SIZE)));
    }
  }

  async function downloadThroughBridge(href, suggestedName) {
    var url;
    try { url = new URL(href, document.baseURI); } catch (e) { return; }
    var isBlobOrData = /^(blob:|data:)/i.test(href);
    if (!isBlobOrData && url.origin !== location.origin) return;
    var response;
    if (isBlobOrData) response = await fetch(href);
    else if (transport && typeof transport.fetch === 'function') response = await transport.fetch(url.href, { method: 'GET' });
    else response = await fetch(url.href, { method: 'GET' });
    if (!response || !response.ok) {
      console.warn('[DIY-GO] download failed', href, response ? response.status : 'no response');
      return;
    }
    var mime = safeMime(response.headers.get('content-type'));
    var name = suggestedName
      || filenameFromDisposition(response.headers.get('content-disposition'))
      || filenameFromUrl(href)
      || 'download.bin';
    name = safeDownloadName(name);
    var saver = nativeSaver();
    if (!saver) {
      fallbackBrowserDownload(name, mime, new Uint8Array(await response.arrayBuffer()));
      return;
    }
    var id = 'dl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    saver.begin(id, name, mime);
    try {
      await streamToSaver(saver, id, response);
      saver.end(id, true, '');
    } catch (error) {
      try { saver.end(id, false, String(error && error.message || error)); } catch (e) {}
      console.warn('[DIY-GO] download bridge failed', error);
    }
  }

  function interceptAnchor(anchor) {
    if (!anchor || !anchor.getAttribute) return false;
    var href = anchor.href || anchor.getAttribute('href') || '';
    if (!href || !anchor.hasAttribute('download')) return false;
    if (!/^(blob:|data:)/i.test(href)) {
      try { if (new URL(href, document.baseURI).origin !== location.origin) return false; } catch (e) { return false; }
    }
    var name = anchor.getAttribute('download') || '';
    downloadThroughBridge(href, name).catch(function (error) {
      console.warn('[DIY-GO] download failed', error);
    });
    return true;
  }

  // DSH's downloadUrl() creates an anchor and calls .click() programmatically,
  // so a document-level click listener alone is not enough.
  HTMLAnchorElement.prototype.click = function () {
    if (interceptAnchor(this)) return;
    return originalAnchorClick.apply(this, arguments);
  };

  // Also catch real user clicks on download links rendered by the UI.
  document.addEventListener('click', function (event) {
    var target = event.target;
    var anchor = target && target.closest ? target.closest('a') : null;
    if (!anchor || !anchor.hasAttribute || !anchor.hasAttribute('download')) return;
    if (interceptAnchor(anchor)) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
})();
