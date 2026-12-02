/* Login v40: fios de seda dourada em movimento lento + contador do cartão de exemplo. */
(function () {
  'use strict';
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  document.addEventListener('DOMContentLoaded', () => {
    const cv = document.querySelector('.lx-silk');
    if (cv) {
      const ctx = cv.getContext('2d');
      let W, H, dpr, t = 0, raf;
      const LINES = 26;
      function size() {
        const r = cv.parentElement.getBoundingClientRect();
        dpr = Math.min(devicePixelRatio || 1, 2); W = r.width; H = r.height;
        cv.width = W * dpr; cv.height = H * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      function draw() {
        ctx.clearRect(0, 0, W, H);
        for (let i = 0; i < LINES; i++) {
          const k = i / (LINES - 1);
          const base = H * (0.30 + k * 0.62);
          const amp = H * (0.05 + 0.07 * Math.sin(k * 3.1 + 1));
          const a = 0.06 + 0.5 * Math.pow(Math.sin(Math.PI * k), 2);
          ctx.beginPath();
          for (let x = -10; x <= W + 10; x += 8) {
            const u = x / W;
            const y = base
              + Math.sin(u * 3.2 + t * 0.35 + k * 2.2) * amp
              + Math.sin(u * 7.1 - t * 0.22 + k * 5.0) * amp * 0.28
              - Math.exp(-Math.pow((u - 0.62) * 2.6, 2)) * H * 0.10 * (1 - k * 0.5);
            x < 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
          }
          const g = ctx.createLinearGradient(0, 0, W, 0);
          g.addColorStop(0, `rgba(214,178,94,0)`);
          g.addColorStop(0.45, `rgba(230,201,131,${a})`);
          g.addColorStop(0.75, `rgba(214,178,94,${a * 0.8})`);
          g.addColorStop(1, `rgba(214,178,94,0)`);
          ctx.strokeStyle = g; ctx.lineWidth = 1.1; ctx.stroke();
        }
      }
      function loop() { t += 0.008; draw(); raf = requestAnimationFrame(loop); }
      size(); draw();
      addEventListener('resize', () => { size(); draw(); });
      if (!reduce) loop();
      document.addEventListener('visibilitychange', () => { if (document.hidden) cancelAnimationFrame(raf); else if (!reduce) loop(); });
    }
    // contador do anel (uma vez)
    const b = document.querySelector('.lx-ring-c b');
    if (b) {
      const end = +b.dataset.count;
      if (reduce) { b.textContent = end; return; }
      const t0 = performance.now() + 700, dur = 1600;
      (function step(now) {
        const p = Math.min(1, Math.max(0, (now - t0) / dur));
        b.textContent = Math.round(end * (1 - Math.pow(1 - p, 3)));
        if (p < 1) requestAnimationFrame(step);
      })(t0);
    }
  });
})();
