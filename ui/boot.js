// Runs synchronously in <head>, before first paint: embedded detection and theme.
(function () {
  var d = document.documentElement;
  try { if (window.top !== window.self) d.classList.add('embedded'); } catch (e) { d.classList.add('embedded'); }
  // Theme follows prefers-color-scheme (live). A host may force one with ?theme=light|dark.
  var m = /[?&]theme=(light|dark)\b/.exec(location.search);
  var forced = m && m[1];
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function apply() { d.setAttribute('data-theme', forced || (mq && mq.matches ? 'dark' : 'light')); }
  apply();
  if (mq && !forced) { if (mq.addEventListener) mq.addEventListener('change', apply); else if (mq.addListener) mq.addListener(apply); }
})();
