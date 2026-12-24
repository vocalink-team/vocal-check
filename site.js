/* 公式サイトに合わせた飾り：ヘッダー、スマートフォンのメニュー、背景の点と線 */
(function () {
  'use strict';

  const header = document.querySelector('.site-header');
  const onScroll = () => header.classList.toggle('scrolled', window.scrollY > 24);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  const menuBtn = document.querySelector('.menu-btn');
  const setOpen = (open) => {
    document.body.classList.toggle('menu-open', open);
    menuBtn.setAttribute('aria-expanded', String(open));
  };
  menuBtn.addEventListener('click', () => setOpen(!document.body.classList.contains('menu-open')));
  document.querySelectorAll('.nav-links a').forEach((a) => a.addEventListener('click', () => setOpen(false)));
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !document.body.classList.contains('menu-open')) return;
    setOpen(false);
    menuBtn.focus();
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
