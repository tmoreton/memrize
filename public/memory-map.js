import { network, layout } from './map-layout.js';
import { relationshipLabel, statuses } from './memory-graph.js';
import { mapSections } from './map-overview.js';
import { element } from './ui.js';

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function groupedMap(graph, open) {
  // A busy profile may have hundreds of notes. Render the rest only if
  // the reader expands this particular section or branch.
  function preview(items, render, limit) {
    const visible = items.slice(0, limit).map(render);
    if (items.length > limit) {
      const more = element('details', {}, element('summary', {}, (items.length - limit) + ' more'));
      more.addEventListener('toggle', () => more.append(...items.slice(limit).map(render)), { once: true });
      visible.push(more);
    }
    return visible;
  }
  function point(row, relation, reference = false, project) {
    const parts = row.kind !== 'Skill' && /^([^·]{1,26}) · (.+)$/u.exec(row.title);
    const subject = parts && parts[1] !== row.kind && !/^(?:Project|Decision)$/iu.test(parts[1]) && parts[1];
    const label = [relation, subject].filter(Boolean).join(' · ');
    const status = row.status && row.status !== 'active' && statuses.get(row.status);
    let value = parts ? parts[2] : row.title;
    // In a confirmed project branch, the parent already names the project.
    if (project && parts && value.endsWith(' for ' + project) && value.length > project.length + 5) {
      value = value.slice(0, -project.length - 5);
    }
    const text = element('span', {}, ...(label ? [element('small', {}, label)] : []), value);
    const button = element('button', { type: 'button', class: 'map-point', 'data-kind': row.kind,
      'aria-haspopup': 'dialog', 'aria-label': [relation, row.title, row.kind, status].filter(Boolean).join(' · '),
      click: () => open(row) }, text);
    if (status && !reference) button.append(element('span', { class: 'badge', 'data-status': row.status }, status));
    return button;
  }
  function tree(entry, relation, project) {
    const { row, branches, links } = entry;
    const item = element('div', { class: 'map-tree' }, point(row, relation, false, project));
    if (branches.length || links.length) {
      item.append(element('div', { class: 'map-branches' }, ...preview([...branches, ...links], link => {
        const label = relationshipLabel(link.edge, row.id);
        const parent = link.edge.type === 'part_of' && link.edge.to === row.id && row.title.startsWith('Project · ')
          ? row.title.slice('Project · '.length) : null;
        return link.peer ? tree(link.peer, label, parent) : element('div', { class: 'map-tree map-reference' }, point(link.row, label, true));
      }, relation ? 1 : 3)));
    }
    return item;
  }
  return mapSections(graph).map(({ category, roots }) => {
    const size = roots.reduce((sum, item) => sum + 1 + item.branches.length, 0);
    // Allow up to four roots, leaving room for their visible neighbors.
    let limit = 0, points = 0;
    for (const item of roots.slice(0, 4)) {
      points += 1 + Math.min(3, item.branches.length + item.links.length);
      if (points > 6) break;
      limit++;
    }
    return element('section', { class: 'map-section' },
      element('h3', {}, category, element('span', {}, String(size))),
      ...preview(roots, item => tree(item), limit));
  });
}

export function memoryMap(root, open) {
  const find = selector => root.querySelector(selector);
  const stage = find('.map-stage'), layer = find('#map-nodes'), groups = find('#map-groups');
  const canvas = find('canvas'), ctx = canvas.getContext('2d');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const theme = matchMedia('(prefers-color-scheme: dark)');
  const contrast = matchMedia('(forced-colors: active)');
  const pause = find('#map-motion');
  const pointers = new Map();
  let graph, key, width, height, zoom, offsetX, offsetY;
  let highlighted, gesture, suppressClick, frame, last = 0, time = 0, paused = false;

  function clear() {
    cancelAnimationFrame(frame);
    pointers.clear();
    graph = key = highlighted = gesture = null;
    layer.replaceChildren();
    groups.replaceChildren();
    find('.map-key').replaceChildren();
    ctx?.clearRect(0, 0, width, height);
  }

  function show(rows, viewKey, highlights) {
    const previous = graph;
    const focused = layer.contains(document.activeElement) && document.activeElement.dataset.id;
    const reset = viewKey !== key;
    key = viewKey;
    graph = network(rows);
    const { nodes, edges } = graph;
    const unchanged = !reset && previous?.nodes.length === nodes.length && previous.nodes.every((n, i) =>
      n.row.id === nodes[i].row.id && n.row.updatedAt === nodes[i].row.updatedAt &&
      n.row.status === nodes[i].row.status && n.row.title === nodes[i].row.title && n.row.kind === nodes[i].row.kind &&
      JSON.stringify(n.row.links) === JSON.stringify(nodes[i].row.links));
    if (unchanged) {
      graph = previous;
      return;
    }
    highlighted = gesture = null;
    pointers.clear();
    const kinds = ['Note', 'Fact', 'Preference', 'Workflow', 'Skill', 'File', 'Conversation'].filter(kind => rows.some(row => row.kind === kind));
    find('.map-key').replaceChildren(...kinds.map(kind => element('span', { 'data-kind': kind }, kind)));
    root.dataset.links = edges.length;
    if (highlights) {
      cancelAnimationFrame(frame);
      layer.replaceChildren();
      groups.replaceChildren(...groupedMap(graph, open));
      return;
    }
    groups.replaceChildren();
    if (ctx) ctx.font = '600 12px system-ui, sans-serif';
    for (const n of nodes) {
      const { row } = n;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'map-node';
      button.id = 'point-' + row.id;
      button.dataset.id = row.id;
      button.dataset.kind = row.kind;
      button.dataset.status = row.status || 'active';
      if (!row.resource) button.setAttribute('aria-haspopup', 'dialog');
      const caption = [row.title, row.kind, statuses.get(row.status), n.neighbors.size + (n.neighbors.size === 1 ? ' link' : ' links')];
      button.setAttribute('aria-label', caption.filter(Boolean).join(' · '));
      button.title = button.getAttribute('aria-label');
      const dot = document.createElement('span');
      dot.className = 'map-dot';
      dot.textContent = ({ pinned: '✦', conflicting: '!', superseded: '−' })[row.status] ?? '';
      const label = document.createElement('span');
      label.className = 'map-label';
      const parts = !row.resource && row.kind !== 'Skill' && /^([^·]{1,26}) · (.+)$/u.exec(row.title);
      const measure = text => ctx?.measureText(text).width ?? Array.from(text).length * 7.5;
      if (parts) {
        const topic = document.createElement('small');
        topic.textContent = parts[1];
        label.append(topic, parts[2]);
        n.labelWidth = 16 + Math.max(measure(parts[1]), measure(parts[2]));
        n.halfHeight = 19;
      } else {
        label.textContent = row.title;
        n.labelWidth = 14 + measure(row.title);
        n.halfHeight = 12;
      }
      const relation = document.createElement('span');
      relation.className = 'map-relation';
      button.append(dot, label, relation);
      button.addEventListener('click', event => {
        if (!event.detail || !suppressClick) open(row);
      });
      button.addEventListener('pointerenter', event => {
        if (!gesture && event.pointerType === 'mouse') highlight(n);
      });
      button.addEventListener('pointerleave', () => {
        if (!gesture && highlighted === n) highlight(null);
      });
      button.addEventListener('focus', () => {
        if (!button.matches(':focus-visible')) return;
        if (n.px < 40 || n.px > width - 40 || n.py < 30 || n.py > height - 50) {
          offsetX = -n.x * zoom;
          offsetY = -n.y * zoom;
          position();
        }
        highlight(n);
      });
      button.addEventListener('blur', () => { if (highlighted === n) highlight(null); });
      n.button = button;
      n.relation = relation;
      n.radius = Math.min(19, 5.5 + n.score * 1.8);
    }
    layer.replaceChildren(...nodes.map(n => n.button));
    resize(reset);
    if (focused) document.getElementById('point-' + focused)?.focus({ preventScroll: true });
  }

  function highlight(node) {
    if (highlighted === node || !graph) return;
    highlighted = node;
    for (const n of graph.nodes) {
      n.button.classList.toggle('map-dim', !!node && n !== node && !node.neighbors.has(n));
      n.button.classList.toggle('map-current', n === node);
      n.relation.textContent = '';
    }
    if (node) for (const { from, to, edge } of graph.edges) {
      const peer = from === node ? to : to === node ? from : null;
      if (peer) {
        const prefix = peer.relation.textContent;
        const label = edge.labels ? edge.labels[edge.from === node.row.id ? 0 : 1] : relationshipLabel(edge, node.row.id);
        peer.relation.textContent = (prefix ? prefix + ' · ' : '') + label;
      }
    }
    draw();
  }

  function position() {
    if (!graph) return;
    const density = Math.min(1, Math.sqrt(width * height / (graph.nodes.length * 6400)) * zoom);
    const boxes = [], points = new Map();
    const cell = (x, y) => Math.floor(x / 110) + ',' + Math.floor(y / 48);
    for (const n of graph.nodes) {
      n.px = width / 2 + n.x * zoom + offsetX;
      n.py = height / 2 + n.y * zoom + offsetY - 7;
      n.r = Math.max(3, n.radius * Math.max(.36, density) * (width < 530 ? .84 : 1));
      const key = cell(n.px, n.py);
      if (!points.has(key)) points.set(key, []);
      points.get(key).push(n);
    }
    function spaceForLabel(box, node) {
      if (box.y < box.halfHeight || box.y > height - box.halfHeight || boxes.some(b =>
        Math.abs(b.x - box.x) < b.half + box.half && Math.abs(b.y - box.y) < b.halfHeight + box.halfHeight)) return false;
      for (let x = -2; x <= 2; x++) for (let y = -1; y <= 1; y++) {
        for (const other of points.get(cell(box.x + x * 110, box.y + y * 48)) ?? []) {
          if (node === other) continue;
          const pad = other.r + (other.row.status === 'pinned' ? 10 : 5);
          if (Math.abs(box.x - other.px) < box.half + pad && Math.abs(box.y - other.py) < box.halfHeight + pad) return false;
        }
      }
      return true;
    }
    for (const n of graph.nodes) {
      const limit = n.halfHeight > 12 ? (width < 530 ? 138 : 220) : (width < 530 ? 112 : 164);
      n.button.style.setProperty('--label-limit', limit + 'px');
      const labelWidth = Math.min(limit, n.labelWidth);
      const center = clamp(n.px, labelWidth / 2 + 4, width - labelWidth / 2 - 4);
      const onScreen = n.px > 0 && n.px < width && n.py > 0 && n.py < height;
      // At overview scale, give scarce label space to the most important notes.
      const distance = n.r + (n.row.status === 'pinned' ? 11 : 8) + n.halfHeight;
      const half = labelWidth / 2 + 2;
      let box;
      if (onScreen && boxes.length < 180) {
        // Prefer a label below the point, then try above and beside it.
        for (const [x, y] of [[center, n.py + distance], [center, n.py - distance],
          [center - half * .75, n.py + distance], [center + half * .75, n.py + distance],
          [center - half * .75, n.py - distance], [center + half * .75, n.py - distance],
          [n.px + half + distance - 8, n.py], [n.px - half - distance + 8, n.py]]) {
          const candidate = { x, y, half, halfHeight: n.halfHeight };
          if (x < half || x > width - half || !spaceForLabel(candidate, n)) continue;
          box = candidate;
          boxes.push(box);
          break;
        }
      }
      n.button.classList.toggle('map-above', box ? box.y < n.py : n.py > height / 2);
      n.button.classList.toggle('map-side', box?.y === n.py);
      n.button.classList.toggle('map-compact', !box);
      n.button.style.setProperty('--target', Math.max(16, 40 * density) + 'px');
      n.button.style.setProperty('--size', (2 * n.r).toFixed(1) + 'px');
      n.button.style.setProperty('--label-x', ((box?.x ?? center) - n.px) + 'px');
      n.button.style.setProperty('--shift', (onScreen ? center - n.px : 0) + 'px');
      n.button.style.transform = 'translate(' + Math.round(n.px) + 'px,' + Math.round(n.py) + 'px)';
    }
    draw();
  }

  function draw() {
    if (!graph || !ctx) return;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = ctx.strokeStyle = contrast.matches ? 'CanvasText' : theme.matches ? '#dbdee5' : '#414653';
    for (const { from, to, edge } of graph.edges) {
      const focus = highlighted === from || highlighted === to;
      const dx = to.px - from.px, dy = to.py - from.py;
      const length = Math.hypot(dx, dy);
      if (length < from.r + to.r + 8) continue;
      const ux = dx / length, uy = dy / length;
      const x = to.px - ux * (to.r + 5), y = to.py - uy * (to.r + 5);
      ctx.globalAlpha = contrast.matches ? 1 : focus ? .85 : highlighted ? .10 : .32;
      ctx.lineWidth = focus ? 1.6 : 1;
      ctx.setLineDash(edge.type === 'contradicts' ? [4, 4] : []);
      ctx.beginPath();
      ctx.moveTo(from.px + ux * (from.r + 4), from.py + uy * (from.r + 4));
      ctx.lineTo(x, y);
      if (!['related_to', 'contradicts'].includes(edge.type)) {
        ctx.moveTo(x - ux * 6 + uy * 3, y - uy * 6 - ux * 3);
        ctx.lineTo(x, y);
        ctx.lineTo(x - ux * 6 - uy * 3, y - uy * 6 + ux * 3);
      }
      ctx.stroke();
      if (!pause.hidden && !paused && (!highlighted || focus)) {
        const progress = (time * .11 + from.radius * .41 + to.radius * .23) % 1;
        ctx.globalAlpha = Math.sin(progress * Math.PI) * .65;
        ctx.beginPath();
        ctx.arc(from.px + progress * dx, from.py + progress * dy, 1.85, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
  }

  function animate() {
    cancelAnimationFrame(frame);
    if (!graph || stage.hidden) return;
    pause.hidden = !graph.edges.length || graph.edges.length > 400 || motion.matches || contrast.matches || !ctx;
    draw();
    if (pause.hidden || paused || document.hidden || root.hidden) return;
    last = performance.now();
    function tick(now) {
      if (now - last >= 1000 / 24) {
        time += Math.min(now - last, 100) / 1000;
        last = now;
        draw();
      }
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
  }

  function fit(reset = true) {
    if (!graph) return;
    if (reset) {
      zoom = 1;
      offsetX = offsetY = 0;
    }
    layout(graph, Math.max(100, width - (width < 530 ? 72 : 188)), Math.max(100, height - (width < 530 ? 90 : 126)));
    position();
  }

  function resize(reset) {
    if (!graph || !stage.clientWidth || !stage.clientHeight) return;
    const changed = width !== stage.clientWidth || height !== stage.clientHeight;
    width = stage.clientWidth;
    height = stage.clientHeight;
    const scale = Math.min(devicePixelRatio || 1, 2, Math.sqrt(4_000_000 / (width * height)));
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    ctx?.setTransform(scale, 0, 0, scale, 0, 0);
    fit(changed || reset || !zoom);
    animate();
  }

  function magnify(factor, x = width / 2, y = height / 2) {
    if (!graph) return;
    const next = clamp(zoom * factor, .45, 16);
    const ratio = next / zoom;
    offsetX = offsetX * ratio + (x - width / 2) * (1 - ratio);
    offsetY = offsetY * ratio + (y - height / 2 + 7) * (1 - ratio);
    zoom = next;
    position();
  }
  find('#map-in').addEventListener('click', () => magnify(1.35));
  find('#map-out').addEventListener('click', () => magnify(1 / 1.35));
  find('#map-fit').addEventListener('click', () => fit());
  pause.addEventListener('click', () => {
    paused = !paused;
    pause.title = paused ? 'Play animation' : 'Pause animation';
    pause.setAttribute('aria-label', pause.title);
    pause.classList.toggle('paused', paused);
    animate();
  });
  stage.addEventListener('wheel', event => {
    if (!graph || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const rect = stage.getBoundingClientRect();
    magnify(Math.exp(-clamp(event.deltaY, -100, 100) * .003), event.clientX - rect.left, event.clientY - rect.top);
  }, { passive: false });
  stage.addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === '0') fit();
    else if (event.key === '+' || event.key === '=') magnify(1.35);
    else if (event.key === '-') magnify(1 / 1.35);
    else return;
    event.preventDefault();
  });

  function distance() {
    const [a, b] = pointers.values();
    return Math.hypot(a.x - b.x, a.y - b.y);
  }
  stage.addEventListener('pointerdown', event => {
    if (!graph || event.button !== 0 || pointers.size >= 2) return;
    const x = event.clientX, y = event.clientY;
    pointers.set(event.pointerId, { x, y });
    const target = event.target.closest('.map-node');
    const node = target && graph.nodes.find(n => n.button === target);
    (target ?? stage).setPointerCapture(event.pointerId);
    if (pointers.size === 1) {
      suppressClick = false;
      gesture = { x, y, node, startX: node ? node.x : offsetX, startY: node ? node.y : offsetY };
    } else {
      suppressClick = true;
      gesture = { distance: distance() };
    }
  });
  stage.addEventListener('pointermove', event => {
    if (!gesture || !pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 2) {
      const [a, b] = pointers.values();
      const rect = stage.getBoundingClientRect();
      const d = distance();
      if (gesture.distance && d) magnify(d / gesture.distance, (a.x + b.x) / 2 - rect.left, (a.y + b.y) / 2 - rect.top);
      gesture.distance = d;
      return;
    }
    const dx = event.clientX - gesture.x, dy = event.clientY - gesture.y;
    if (!suppressClick && Math.hypot(dx, dy) < 5) return;
    suppressClick = true;
    const { node, startX, startY } = gesture;
    if (node) {
      node.x = startX + dx / zoom;
      node.y = startY + dy / zoom;
    } else {
      offsetX = startX + dx;
      offsetY = startY + dy;
    }
    position();
  });
  function release(event) {
    if (!pointers.delete(event.pointerId)) return;
    gesture = null;
    if (suppressClick) highlight(null);
  }
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) stage.addEventListener(name, release);
  new ResizeObserver(() => resize(false)).observe(stage);
  for (const pref of [theme, motion, contrast]) pref.addEventListener('change', animate);
  document.addEventListener('visibilitychange', animate);
  return { show, clear, get links() { return graph?.edges.length ?? 0; } };
}
