// Every port lies on the avatar ring, never on the text beneath it.
function ports(node, angle, obstacles, clearance) {
  return [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6].map((step) => {
    const theta = angle + step * Math.PI / 6;
    const dx = Math.cos(theta), dy = Math.sin(theta);
    const r = node.r + 4;
    const x = node.x + dx * r, y = node.y + dy * r;
    // Keep the full arrowhead clear of masked labels, even when the line has to pass behind one.
    const blocked = [0, clearance / 2, clearance].some((len) => obstacles.some((o) =>
      x + dx * len > o.left - 2 && x + dx * len < o.right + 2 &&
      y + dy * len > o.top - 2 && y + dy * len < o.bottom + 2));
    return { x, y, dx, dy, step: Math.abs(step), blocked };
  });
}

// Prefer a shallow arc. Bend it around the other bees, workline titles and name labels.
export function transmissionPath(from, to, obstacles, bounds) {
  const dx = to.x - from.x, dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (!distance) return "";
  if (from.cell && from.cell === to.cell) {
    const sign = Math.sign(dx) || 1;
    const x1 = from.x + sign * (from.r + 4);
    const x2 = to.x - sign * (to.r + 4);
    if ((x2 - x1) * sign <= 2) return `M${from.x} ${from.y} L${to.x} ${to.y}`;
    return `M${x1} ${from.y} L${x2} ${to.y}`;
  }
  const angle = Math.atan2(dy, dx);
  const starts = ports(from, angle, obstacles, 6), ends = ports(to, angle + Math.PI, obstacles, 14);
  const steps = Math.max(32, Math.ceil(distance / 5));
  let best = "", score = Infinity;
  for (const a of starts) for (const b of ends) {
    const turns = a.step + b.step;
    let cost = turns + (a.blocked ? 500 : 0) + (b.blocked ? 1000 : 0);
    if (cost >= score) continue;
    const length = Math.max(26, distance * (.32 + turns * .04));
    const p = { x: a.x + a.dx * length, y: a.y + a.dy * length };
    const q = { x: b.x + b.dx * length, y: b.y + b.dy * length };
    for (let i = 0; i <= steps; i++) {
      const t = i / steps, u = 1 - t;
      const x = u ** 3 * a.x + 3 * t * u * (u * p.x + t * q.x) + t ** 3 * b.x;
      const y = u ** 3 * a.y + 3 * t * u * (u * p.y + t * q.y) + t ** 3 * b.y;
      if (x < 4 || y < 4 || x > bounds.width - 4 || y > bounds.height - 4) cost += 100;
      if (obstacles.some((o) => x > o.left && x < o.right && y > o.top && y < o.bottom)) cost += 10;
      if (Math.hypot(x - from.x, y - from.y) < from.r + 3 || Math.hypot(x - to.x, y - to.y) < to.r + 3) cost += 30;
      if (cost >= score) break;
    }
    if (cost < score) {
      score = cost;
      best = `M${a.x} ${a.y} C${p.x} ${p.y} ${q.x} ${q.y} ${b.x} ${b.y}`;
    }
    if (cost === 0) return best;
  }
  return best;
}

export function drawTransmission(stage) {
  const source = stage.querySelector(".speaking .avatar");
  const targets = stage.querySelectorAll(".receiving .avatar");
  if (!source || !targets.length) return;
  const bounds = stage.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  const obstacles = [], nodes = new Map(), cutouts = [];
  for (const el of stage.querySelectorAll(".occupants button, .occupants .ext-occupant, .cell-heading")) {
    const rect = el.getBoundingClientRect();
    const x = rect.left - bounds.left, y = rect.top - bounds.top;
    const avatar = el.querySelector(".avatar");
    if (avatar) {
      const box = avatar.getBoundingClientRect();
      const r = box.width / 2, cx = box.left - bounds.left + r, cy = box.top - bounds.top + box.height / 2;
      nodes.set(avatar, { x: cx, y: cy, r, cell: el.parentElement });
      cutouts.push(`<circle cx="${cx}" cy="${cy}" r="${r + 2}"/>`);
      const label = el.lastElementChild.getBoundingClientRect();
      obstacles.push({ left: x - 3, right: x + rect.width + 3, top: label.top - bounds.top - 3, bottom: y + rect.height + 3 });
    }
    obstacles.push({ avatar, left: x - 3, top: y - 3, right: x + rect.width + 3, bottom: y + rect.height + 3 });
  }
  // A dense hive may have no unobstructed curve. Keep all text above the route.
  for (const box of obstacles) {
    if (!box.avatar) cutouts.push(`<rect x="${box.left}" y="${box.top}" width="${box.right - box.left}" height="${box.bottom - box.top}"/>`);
  }
  const paths = [...targets].map((target) => {
    const d = transmissionPath(nodes.get(source), nodes.get(target), obstacles.filter((o) => o.avatar !== target && o.avatar !== source), bounds);
    return `<path class="route-underlay" d="${d}"/><path class="route" d="${d}" marker-end="url(#route-tip)"/>
      <path class="packet" d="${d}" pathLength="100"/>`;
  });
  stage.insertAdjacentHTML("beforeend", `<svg class="transmission" aria-hidden="true" viewBox="0 0 ${bounds.width} ${bounds.height}">
    <defs><mask id="route-mask" maskUnits="userSpaceOnUse" stroke="none" fill="black">
      <rect width="100%" height="100%" fill="white"/>${cutouts.join("")}
    </mask><marker id="route-tip" viewBox="0 0 10 10" markerWidth="4" markerHeight="4" refX="9" refY="5" orient="auto">
      <path d="M0 0 L10 5 L0 10 Z" fill="currentColor" stroke="none"/>
    </marker></defs><g mask="url(#route-mask)">${paths.join("")}</g></svg>`);
}
