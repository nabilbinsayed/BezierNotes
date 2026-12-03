// Resolves the colour theme before first paint so the window never flashes
// the wrong theme. Classic script (loaded in <head>); ui/theme.js owns changes.
(function () {
  var pref = 'system';
  try { pref = localStorage.getItem('bezier.theme') || 'system'; } catch (_) { /* storage blocked: follow the OS */ }
  var dark = pref === 'dark' || (pref !== 'light' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-stock', 'none');
})();
