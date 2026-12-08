// 首屏前应用主题与配色，避免闪烁：跟随系统，可手动覆盖（外链静态文件以兼容严格 CSP script-src 'self'）
(function () {
  var root = document.documentElement;
  try {
    var mode = window.localStorage.getItem('khc.theme') || 'system';
    var dark =
      mode === 'dark' ||
      (mode !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    root.dataset.theme = dark ? 'dark' : 'light';
  } catch (error) {
    root.dataset.theme = 'light';
  }
  try {
    var accent = window.localStorage.getItem('khc.accent') || 'blue';
    if (accent !== 'blue' && accent !== 'zinc' && accent !== 'teal' && accent !== 'indigo') {
      accent = 'blue';
    }
    root.dataset.accent = accent;
  } catch (error) {
    root.dataset.accent = 'blue';
  }
})();
