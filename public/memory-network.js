// Decorative sample data only, independent of the workspace's memory graph.
// A cached landing.js can also call this export during a release.
export function drawMemoryNetwork(canvas) {
  if (!canvas || canvas.dataset.ready) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  canvas.dataset.ready = 'true';
  const controls = document.querySelectorAll('.network-motion');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const contrast = matchMedia('(forced-colors: active)');
  const theme = matchMedia('(prefers-color-scheme: dark)');
  let seed = 4821;
  const random = () => ((seed = seed * 16807 % 2147483647) / 2147483647);
  const dust = Array.from({ length: 100 }, () => [random(), random(), .5 + random()]);
  const clusters = [[.055, .28], [.92, .17], [.97, .68], [.13, .86]].map(([x, y]) => ({
    x, y, branches: Array.from({ length: 8 }, (_, i) => ({
      angle: (i + random() * .55) * Math.PI / 4, radius: .45 + random() * .55, phase: random(),
    })),
  }));
  let width, height, frame, last = 0, time = 0, paused = false;
  const preferenceKey = 'memrize-background-paused';
  function restoreMotion() {
    try { paused = sessionStorage.getItem(preferenceKey) === 'true'; }
    catch { /* Storage is optional. */ }
    refresh();
  }
  function dot(x, y, radius, alpha, ring = false) {
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    if (ring) ctx.stroke();
    else ctx.fill();
  }
  function paint() {
    ctx.clearRect(0, 0, width, height);
    ctx.strokeStyle = ctx.fillStyle = theme.matches ? '#e5e5e5' : '#393939';
    ctx.lineWidth = .9;
    const span = Math.min(width * .28, height * .26, 235);
    for (const [x, y, size] of dust) dot(x * width, y * height, size, .18);
    for (const { x, y, branches } of clusters) {
      const cx = width * x, cy = height * y;
      for (const { angle, radius, phase } of branches) {
        const dx = Math.cos(angle) * span * radius + 5 * Math.sin(time * .20 + phase * 7);
        const dy = Math.sin(angle) * span * radius + 5 * Math.cos(time * .18 + phase * 8);
        ctx.globalAlpha = .17;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(cx + dx, cy + dy);
        ctx.stroke();
        dot(cx + dx, cy + dy, 2.2, .38);
        const along = (phase + time * .095) % 1;
        dot(cx + dx * along, cy + dy * along, 1.7, .52 * Math.sin(Math.PI * along));
      }
      dot(cx, cy, 9, .32, true);
      dot(cx, cy, 3.1, .7);
    }
  }
  function tick(now) {
    if (now - last >= 1000 / 24) {
      time += Math.min(now - last, 100) / 1000;
      last = now;
      paint();
    }
    frame = requestAnimationFrame(tick);
  }
  function refresh() {
    cancelAnimationFrame(frame);
    if (document.hidden) return;
    ({ width, height } = canvas.getBoundingClientRect());
    for (const control of controls) {
      control.hidden = !width || !height || motion.matches || contrast.matches;
      control.textContent = paused ? 'Play background animation' : 'Pause background animation';
    }
    if (!width || !height || contrast.matches) return;
    const scale = Math.min(devicePixelRatio || 1, 2, Math.sqrt(4_000_000 / (width * height)));
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    paint();
    last = performance.now();
    if (!motion.matches && !paused) frame = requestAnimationFrame(tick);
  }
  function toggleMotion() {
    paused = !paused;
    try { sessionStorage.setItem(preferenceKey, String(paused)); }
    catch { /* The control still works on this page. */ }
    refresh();
  }
  for (const control of controls) control.addEventListener('click', toggleMotion);
  new ResizeObserver(refresh).observe(canvas);
  for (const preference of [motion, contrast, theme]) preference.addEventListener('change', refresh);
  document.addEventListener('visibilitychange', restoreMotion);
  restoreMotion();
}

drawMemoryNetwork(document.getElementById('memory-network'));
