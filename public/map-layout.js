// Use the same score for placement, label priority and the size of each point.
// A pin outweighs recency. A second relation to the same note adds no weight.
export function importance(row, now) {
  const neighbors = new Set((row.links ?? []).map(edge => edge.from === row.id ? edge.to : edge.from));
  const days = Math.max(0, now - row.updatedAt) / 86_400_000;
  const retired = row.status === 'archived' || row.status === 'superseded';
  const score = Math.min(5, Math.log2(1 + neighbors.size)) + 1 / (1 + days / 30) + (row.status === 'pinned' ? 4 : 0);
  return retired ? score * .25 : score;
}

export function network(rows, now = Date.now()) {
  const nodes = rows.map(row => ({ row, score: importance(row, now), neighbors: new Set() }))
    .sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt || a.row.id.localeCompare(b.row.id));
  const byId = new Map(nodes.map(node => [node.row.id, node]));
  const edges = [];
  for (const from of nodes) {
    for (const edge of from.row.links ?? []) {
      if (edge.from !== from.row.id || edge.to === edge.from) continue;
      const to = byId.get(edge.to);
      // A filter, an unloaded page, or a concurrent unlink can leave one copy.
      if (!to?.row.links?.some(e => e.from === edge.from && e.to === edge.to && e.type === edge.type)) continue;
      edges.push({ from, to, edge });
      from.neighbors.add(to);
      to.neighbors.add(from);
    }
  }
  return { nodes, edges };
}

// Partition space by connected component, then let linked points pull together.
// Positions use logical pixels. The renderer zooms the result to fit the panel.
function place(groups, left, top, width, height) {
  if (groups.length === 1) {
    const group = groups[0];
    const x = left + width / 2, y = top + height / 2;
    for (const [i, node] of group.entries()) {
      const angle = i * 2.39996 + group.length * .73 + left * .005;
      const radius = Math.sqrt(i / group.length) * .49;
      node.x = node.originX = x + Math.cos(angle) * width * radius;
      node.y = node.originY = y + Math.sin(angle) * height * radius;
    }
    return;
  }
  const total = groups.reduce((count, group) => count + group.length, 0);
  let amount = groups[0].length, split = 1;
  while (split < groups.length - 1 && amount + groups[split].length / 2 < total / 2) amount += groups[split++].length;
  const fraction = amount / total;
  if (width > height * 1.35) {
    place(groups.slice(0, split), left, top, width * fraction, height);
    place(groups.slice(split), left + width * fraction, top, width * (1 - fraction), height);
  } else {
    place(groups.slice(0, split), left, top, width, height * fraction);
    place(groups.slice(split), left, top + height * fraction, width, height * (1 - fraction));
  }
}

export function layout({ nodes, edges }, width, height) {
  if (!nodes.length) return;
  const groups = [], seen = new Set();
  for (const node of nodes) {
    if (seen.has(node)) continue;
    const group = [node];
    seen.add(node);
    for (const item of group) for (const other of item.neighbors) {
      if (!seen.has(other)) {
        group.push(other);
        seen.add(other);
      }
    }
    groups.push(group);
  }
  const scale = Math.max(1, Math.sqrt(nodes.length * 16500 / (width * height)));
  const w = width * scale, h = height * scale;
  place(groups.sort((a, b) => b.length - a.length), -w / 2, -h / 2, w, h);
  for (const [i, n] of nodes.entries()) {
    // Break symmetry even for a profile of entirely unlinked notes.
    n.x += Math.sin(i * 7.78 + .4) * 27;
    n.y += Math.cos(i * 5.31 + .6) * 19;
  }
  const steps = nodes.length > 300 ? 22 : 54;
  for (let t = 0; t < steps; t++) {
    const heat = 1 - t / steps;
    for (const n of nodes) {
      n.x += (n.originX - n.x) * .028 * heat;
      n.y += (n.originY - n.y) * .028 * heat;
    }
    for (const { from, to } of edges) {
      const dx = to.x - from.x, dy = to.y - from.y;
      const distance = Math.hypot(dx, dy) || 1;
      const pull = (distance - Math.min(210, w * .32, h * .38)) * .055 * heat / distance;
      from.x += dx * pull;
      from.y += dy * pull;
      to.x -= dx * pull;
      to.y -= dy * pull;
    }
    // A local grid bounds collision work for profiles with many memories.
    const grid = new Map();
    for (const n of nodes) {
      const x = Math.floor(n.x / 170), y = Math.floor(n.y / 98);
      for (let i = x - 1; i <= x + 1; i++) for (let j = y - 1; j <= y + 1; j++) {
        for (const other of grid.get(i + ',' + j) ?? []) {
          const dx = n.x - other.x, dy = n.y - other.y;
          const distance = Math.hypot(dx / 170, dy / 98);
          if (distance >= 1 || !distance) continue;
          const push = .32 * (1 - distance) / distance;
          n.x += dx * push;
          n.y += dy * push;
          other.x -= dx * push;
          other.y -= dy * push;
        }
      }
      const key = x + ',' + y;
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(n);
    }
  }
  // Center the actual bounds, including the one-note case.
  const xs = nodes.map(n => n.x), ys = nodes.map(n => n.y);
  const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
  const fit = Math.min(width / Math.max(1, right - left), height / Math.max(1, bottom - top), 1.35);
  for (const n of nodes) {
    n.x = (n.x - (left + right) / 2) * fit;
    n.y = (n.y - (top + bottom) / 2) * fit;
  }
}
