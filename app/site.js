/* ヘッダーのサービス切り替えと、背景の点と線の飾り */
(function () {
  'use strict';

  // サービスの切り替えは、外側を押すかEscキーで閉じる
  const menu = document.querySelector('.site-switch');
  document.addEventListener('click', (e) => { if (!menu.contains(e.target)) menu.open = false; });
  menu.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !menu.open) return;
    menu.open = false;
    menu.querySelector('summary').focus();
  });

  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const canvas = document.getElementById('field'), ctx = canvas.getContext('2d');
  const LINK = 120; // この距離より近い点どうしを線で結ぶ
  let w = 0, h = 0, points = [], frame = 0;

  function resize() {
    const ratio = Math.min(window.devicePixelRatio || 1, 2), widthChanged = w !== window.innerWidth;
    w = window.innerWidth;
    h = window.innerHeight;
    canvas.width = w * ratio;
    canvas.height = h * ratio;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    if (!widthChanged) return; // スマートフォンのアドレスバーの伸び縮みでは点を作り直さない
    points = Array.from({ length: Math.round(Math.min(70, (w * h) / 18000)) }, () => ({
      x: Math.random() * w, y: Math.random() * h,
      vx: (Math.random() - 0.5) * 0.25, vy: (Math.random() - 0.5) * 0.25,
      color: Math.random() < 0.5 ? '10,10,10' : '36,87,214'
    }));
  }
  function draw() {
    ctx.clearRect(0, 0, w, h);
    points.forEach((p, i) => {
      p.x = (p.x + p.vx + w) % w;
      p.y = (p.y + p.vy + h) % h;
      ctx.fillStyle = `rgba(${p.color},.35)`;
      ctx.fillRect(p.x - 1, p.y - 1, 2, 2);
      for (let j = i + 1; j < points.length; j++) {
        const q = points[j], d = Math.hypot(p.x - q.x, p.y - q.y);
        if (d >= LINK) continue;
        ctx.strokeStyle = `rgba(${p.color},${(1 - d / LINK) * 0.12})`;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(q.x, q.y);
        ctx.stroke();
      }
    });
    frame = requestAnimationFrame(draw);
  }
  window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', () => {
    cancelAnimationFrame(frame);
    if (!document.hidden) draw();
  });
  resize();
  draw();
})();
