(function() {
  window.__bezierQaLogs = window.__bezierQaLogs || [];
  function recordLog(prefix, text) {
    try {
      const buf = window.__bezierQaLogs;
      buf.push({ ts: Date.now(), level: prefix, message: text });
      if (buf.length > 200) buf.shift();
    } catch (_) {}
  }
  function sendLog(prefix, args) {
    try {
      const joined = args.map(a => {
        if (a instanceof Error) return a.stack || a.message;
        if (typeof a === 'object') {
          try { return JSON.stringify(a); } catch (_) { return String(a); }
        }
        return String(a);
      }).join(' ');
      recordLog(prefix, joined);
      const msg = prefix + ' ' + joined;
      if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
        window.__TAURI__.core.invoke('log_frontend', { msg }).catch(() => {});
      } else if (window.__TAURI__ && window.__TAURI__.invoke) {
        window.__TAURI__.invoke('log_frontend', { msg }).catch(() => {});
      }
    } catch (_) {}
  }
  ['error', 'warn'].forEach(level => {
    const orig = console[level];
    console[level] = function(...args) {
      orig.apply(console, args);
      sendLog(`[${level.toUpperCase()}]`, args);
    };
  });
  window.addEventListener('error', e => sendLog('[FATAL]', [e.message, e.filename + ':' + e.lineno]));
  window.addEventListener('unhandledrejection', e => sendLog('[REJECTION]', [e.reason]));
})();
