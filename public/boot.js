// Applied before first paint so a remembered theme never flashes the wrong one.
// It is a file of its own, not an inline block, so the page runs under
// script-src 'self' with no exception for inline script.
(function () {
  try {
    var q = new URLSearchParams(location.search).get('theme');
    var t = q || localStorage.getItem('dash.theme') || 'retro';
    document.documentElement.dataset.theme = t;
  } catch (e) {}
})();
