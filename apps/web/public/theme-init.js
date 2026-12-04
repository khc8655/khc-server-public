// 首屏前应用主题，避免闪烁：跟随系统，可手动覆盖（外链静态文件以兼容严格 CSP script-src 'self'）
(function () {
  try {
    var mode = window.localStorage.getItem('khc.theme') || 'system';
    var dark =
      mode === 'dark' ||
      (mode !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  } catch (error) {
    document.documentElement.dataset.theme = 'light';
  }
})();
