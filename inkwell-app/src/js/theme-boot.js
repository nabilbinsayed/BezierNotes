// Resolves the colour theme before first paint so the window never flashes
// the wrong theme. Classic script (loaded in <head>); ui/theme.js owns changes.
(function () {
  var pref = 'system';
  try {
    if (localStorage.getItem('bezier.themeSyncV3') === '1') {
      pref = localStorage.getItem('bezier.theme') || 'system';
    }
  } catch (_) { /* storage blocked: follow the OS */ }

  var cached = null;
  try {
    var raw = localStorage.getItem('bezier.themeCache');
    if (raw) cached = JSON.parse(raw);
  } catch (_) {}

  var dark = false;
  if (pref === 'dark') dark = true;
  else if (pref === 'light') dark = false;
  else if (cached && (cached.mode === 'dark' || cached.mode === 'light')) dark = cached.mode === 'dark';
  else dark = Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);

  var root = document.documentElement;
  root.setAttribute('data-theme', dark ? 'dark' : 'light');
  root.setAttribute('data-stock', 'none');

  if (pref === 'system' && cached && cached.vars && typeof cached.vars === 'object') {
    var keys = Object.keys(cached.vars);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (typeof cached.vars[k] === 'string') {
        root.style.setProperty(k, cached.vars[k]);
      }
    }
    if (typeof cached.source === 'string' && cached.source) {
      root.setAttribute('data-theme-source', cached.source);
    }
  }
})();
