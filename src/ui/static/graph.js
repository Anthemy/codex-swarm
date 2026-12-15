import { $, addressedMessage, avatar, escape, icon, planView, reports, richText, timestamp } from "./board.js";
import { t } from "./i18n.js";
import { drawTransmission } from "./transmission.js";

// Flat-top coordinates, in columns and half-rows. The first ring keeps small teams balanced.
export function hivePositions(count, narrow) {
  if (!count) return [];
  if (narrow && count > 2) return Array.from({ length: count }, (_, i) => [i % 2, i]);
  const ring = [[0, -2], [1, -1], [1, 1], [0, 2], [-1, 1], [-1, -1]];
  const orders = [[], [2], [5, 2], [0, 4, 2], [5, 1, 4, 2], [0, 1, 2, 4, 5], [0, 1, 2, 3, 4, 5]];
  const positions = [[0, 0], ...orders[Math.min(6, count - 1)].map((i) => ring[i])];
  for (let radius = 2; positions.length < count; radius++) {
    let x = 0, y = -2 * radius;
    for (let side = 0; side < 6; side++) {
      const [dx, dy] = ring[(side + 2) % 6];
      for (let step = 0; step < radius && positions.length < count; step++) {
        positions.push([x, y]);
        x += dx;
        y += dy;
      }
    }
  }
  return positions;
}

function label(m, members) {
  if (m.role === "coordinator") return t("role.coordinator");
  return members.some((other) => other !== m && other.name === m.name) ? m.instance_id : m.name;
}

// Membership changes happen between messages. A departure after #7 still belongs in frame #7.
export function rosterAt(members, frame) {
  if (!frame) return members.filter((m) => m.state !== "killed");
  const time = Date.parse(frame.time);
  return members.filter((m) => {
    if (m.role === "coordinator") return true;
    const joined = m.joined_after_seq != null ? m.joined_after_seq < frame.seq : !(m.created_at_ms > time);
    const left = m.left_after_seq != null ? m.left_after_seq < frame.seq : m.last_updated_at_ms < time;
    return joined && !left;
  });
}

export function hiveCells(members, plan, messages, allMembers = members, completedMembers = null) {
  const cells = [], used = new Set();
  const lead = members.find((m) => m.role === "coordinator");
  if (lead) {
    cells.push({ lead: true, members: [lead] });
    used.add(lead.instance_id);
  }
  if (plan) {
    // Retain completed tasks after the worker leaves, without drawing its old avatar.
    const known = allMembers.filter((m) => members.includes(m) || messages.some((msg) => msg.instance_id === m.instance_id));
    for (const group of planView(plan, known, messages, completedMembers).groups) {
      const workers = [...new Set(group.tasks.map((task) => task.member).filter((m) => members.includes(m) && !used.has(m.instance_id)))];
      for (const m of workers) used.add(m.instance_id);
      for (let i = 0; i < workers.length; i += 2) {
        const count = `${group.tasks.filter((task) => task.seq).length}/${group.tasks.length}`;
        cells.push({ title: group.title, count, members: workers.slice(i, i + 2) });
      }
    }
  }
  for (const m of members) if (!used.has(m.instance_id)) cells.push({ members: [m] });
  const last = messages.at(-1);
  if (last && !used.has(last.instance_id) && !members.some((m) => m.instance_id === last.instance_id)) {
    cells.push({ external: true, members: [{ name: last.agent, instance_id: last.instance_id, external: true }] });
  }
  return cells;
}

function occupant(m, members, message) {
  const speaking = m.instance_id === message?.instance_id;
  const receiving = message?.target_ids?.includes(m.instance_id);
  const role = speaking ? "speaking" : receiving ? "receiving" : "";
  const suffix = speaking ? ` · ${t("graph.sender")}` : receiving ? ` · ${t("graph.recipient")}` : "";
  const title = `@${escape(m.instance_id)}${suffix}`;
  if (m.external) {
    return `<div class="ext-occupant ${role}" title="${title}" aria-label="${title}">
      ${avatar(m.name)}${speaking ? icon("message-circle-more") : ""}<span>${escape(label(m, members))}</span></div>`;
  }
  return `<button data-member="${escape(m.instance_id)}" title="${title}" aria-label="${title}" class="${role}">
    ${avatar(m.name)}${speaking ? icon("message-circle-more") : ""}<span>${escape(label(m, members))}</span></button>`;
}

function drawHive(stage, width, members, plan, messages, allMembers, completedMembers = null) {
  const cells = hiveCells(members, plan, messages, allMembers, completedMembers);
  const points = hivePositions(cells.length, width < 455);
  const xs = points.map(([x]) => x), ys = points.map(([, y]) => y);
  const left = Math.min(...xs), top = Math.min(...ys);
  const cols = Math.max(...xs) - left, rows = Math.max(...ys) - top;
  const size = Math.floor(Math.max(155, Math.min(244, (width - 4) / (1 + cols * .79),
    Math.max(420, window.innerHeight - 310) / (.87 + rows * .46))));
  const done = reports(messages, completedMembers, members);
  const last = messages.at(-1);
  stage.style.width = `${size * (1 + cols * .79)}px`;
  stage.style.height = `${size * (.87 + rows * .46)}px`;
  stage.style.setProperty("--cell", `${size}px`);
  stage.innerHTML = cells.map((cell, i) => {
    const [x, y] = points[i];
    const complete = cell.members.every((m) => done.has(m.instance_id));
    const current = cell.members.some((m) => m.instance_id === last?.instance_id);
    const target = cell.members.some((m) => last?.target_ids?.includes(m.instance_id));
    const tone = current ? "sender" : target ? "target" : complete ? "done" : "idle";
    const title = cell.title || "";
    return `<div class="cell ${tone}${cell.lead ? " lead" : ""}" style="left:${(x - left) * size * .79}px;top:${(y - top) * size * .46}px">
      <div class="cell-body">${title ? `<div class="cell-heading"><strong title="${escape(title)}">${escape(title)}</strong><small>${cell.count}</small></div>` : ""}
        <div class="occupants">${cell.members.map((m) => occupant(m, members, last)).join("")}</div>
      </div></div>`;
  }).join("");
  drawTransmission(stage);
  $("legend").innerHTML = `<span class="sender">${escape(t("graph.sender"))}</span><span class="target">${escape(t("graph.recipient"))}</span><span class="done">${escape(t("graph.reportedDone"))}</span>`;
}

function turnHtml(message, current) {
  const { recipients, text } = addressedMessage(message);
  const names = recipients.length > 2
    ? t("graph.etAl", { preview: recipients.slice(0, 2).join(" "), rest: recipients.length })
    : recipients.join(" ");
  const destination = names || `#${message.channel}`;
  const target = `<span class="turn-target" title="${escape(recipients.join(" ") || destination)}">${escape(destination)}</span>`;
  return `<span class="turn-heading">${avatar(message.agent)}<b>@${escape(message.agent)}</b>${icon("arrow-right")}${target}
    ${current ? icon("chevron-right") : `<small>#${message.seq}</small>`}</span>
    <span class="turn-text">${richText(text.slice(0, current ? 1200 : 220))}</span>`;
}

function renderConversation(range) {
  const current = range.at(-1);
  $("conversation").hidden = !current;
  if (!current) return;
  $("event-time").textContent = timestamp(current);
  const preview = $("event-preview");
  preview.dataset.seq = current.seq;
  preview.innerHTML = turnHtml(current, true);
  const earlier = range.slice(-4, -1).reverse();
  $("earlier-turns").innerHTML = earlier.length ? `<h3>${escape(t("graph.earlierTurns"))}</h3>${earlier.map((msg) =>
    `<button data-replay="${msg.seq}" title="${escape(t("graph.jumpToSeqTitle", { seq: msg.seq }))}">${turnHtml(msg, false)}</button>`
  ).join("")}` : "";
}

export function mentionEdges(messages) {
  const edges = new Map();
  for (const msg of messages) {
    for (const target of msg.target_ids || []) {
      if (msg.instance_id === target) continue;
      const key = `${msg.instance_id}>${target}`;
      edges.set(key, { from: msg.instance_id, to: target, seq: msg.seq, count: (edges.get(key)?.count || 0) + 1 });
    }
  }
  return [...edges.values()];
}

function drawMentions(stage, width, members, messages, allMembers) {
  const nodes = [...members];
  const ids = new Set(allMembers.map((m) => m.instance_id));
  for (const msg of messages) {
    if (!ids.has(msg.instance_id)) {
      nodes.push({ name: msg.agent, instance_id: msg.instance_id, external: true });
      ids.add(msg.instance_id);
    }
  }
  const w = Math.max(Math.min(width, 810), nodes.length * 49, 280);
  const h = Math.max(Math.min(w * .7, 480), nodes.length * 40, 390);
  const points = new Map(nodes.map((m, i) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / nodes.length;
    const x = w / 2 + (nodes.length > 1 ? (w / 2 - 61) * Math.cos(angle) : 0);
    const y = h / 2 + (nodes.length > 1 ? (h / 2 - 54) * Math.sin(angle) : 0);
    return [m.instance_id, { x, y }];
  }));
  let paths = "";
  for (const m of members) {
    const from = points.get(m.parent), to = points.get(m.instance_id);
    if (from) paths += `<line x1="${from.x}" y1="${from.y}" x2="${to.x}" y2="${to.y}"/>`;
  }
  const last = messages.at(-1);
  for (const edge of mentionEdges(messages)) {
    const from = points.get(edge.from), to = points.get(edge.to);
    if (!from || !to) continue;
    const dx = to.x - from.x, dy = to.y - from.y;
    const dist = Math.hypot(dx, dy) || 1;
    const angle = Math.atan2(dy, dx), bend = Math.min(38, dist * .18);
    const cx = from.x + dx / 2 - dy / dist * bend, cy = from.y + dy / 2 + dx / dist * bend;
    const sx = from.x + 33 * Math.cos(angle + .25), sy = from.y + 33 * Math.sin(angle + .25);
    const ex = to.x - 38 * Math.cos(angle - .25), ey = to.y - 38 * Math.sin(angle - .25);
    const active = edge.seq === last.seq;
    paths += `<g opacity="${active ? 1 : .55}"><title>${escape(t("graph.mentionCountTitle", { from: edge.from, to: edge.to, count: edge.count }))}</title>
      <path d="M${sx} ${sy} Q${cx} ${cy} ${ex} ${ey}" stroke="var(--blue)" stroke-width="${active ? 2.4 : 1.5}" marker-end="url(#arrow)"/>
      <text x="${(sx + 2 * cx + ex) / 4}" y="${(sy + 2 * cy + ey) / 4}">${edge.count}</text></g>`;
  }
  stage.style.width = `${w}px`;
  stage.style.height = `${h}px`;
  stage.innerHTML = `<svg id="mention-graph" role="img" aria-label="${escape(t("graph.mentionGraphAria"))}" viewBox="0 0 ${w} ${h}">
    <defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L10 5 L0 10z" fill="var(--blue)"/></marker></defs>
    ${paths}</svg>${nodes.map((m) => {
      const { x, y } = points.get(m.instance_id);
      const tag = m.external ? "div" : "button";
      return `<${tag} class="node${last?.instance_id === m.instance_id ? " current" : ""}" style="left:${x}px;top:${y}px" data-member="${escape(m.instance_id)}" title="@${escape(m.instance_id)}">
        ${avatar(m.name)}<span>${escape(label(m, nodes))}</span></${tag}>`;
    }).join("")}`;
  $("legend").innerHTML = `<span class="sender">${escape(t("graph.legendMentions"))}</span><span class="parent">${escape(t("graph.legendHierarchy"))}</span>`;
}

export function relationshipGraph(state) {
  let mode = "hive", seq = null, timer = null;
  const timeline = $("timeline"), stage = $("graph-stage"), play = $("play");

  function render() {
    if (state.tab !== "graph") return;
    const { messages, status, plan } = state;
    const last = messages.length - 1;
    if (seq != null && (!messages.length || seq < messages[0].seq || seq > messages[last].seq)) {
      seq = null;
      stop();
    }
    const index = seq == null ? last : messages.findIndex((m) => m.seq >= seq);
    const current = messages[index];
    const range = messages.slice(0, index + 1);
    timeline.max = Math.max(last, 0);
    timeline.value = Math.max(index, 0);
    play.disabled = timeline.disabled = last < 1;
    $("prev").disabled = $("first").disabled = index <= 0;
    $("next").disabled = index === last;
    $("live").textContent = seq == null ? t("graph.latest") : `#${current?.seq || 0}`;
    $("live").dataset.state = seq == null ? "connected" : "waiting";
    $("live").setAttribute("aria-label", t("graph.latestTitle"));
    const minutes = Math.floor((Date.parse(messages[last]?.time) - Date.parse(messages[0]?.time)) / 60000);
    const hours = Math.floor(minutes / 60);
    const duration = minutes > 0
      ? (hours ? t("graph.durationHours", { hours, minutes: minutes % 60 }) : t("graph.durationMinutes", { minutes }))
      : "";
    const allMembers = status?.members || [];
    const members = rosterAt(allMembers, seq == null ? null : current);
    $("event-count").innerHTML = `<span>${escape(t("graph.memberCount", { label: seq == null ? t("graph.now") : t("graph.then"), count: members.length }))}</span>
      <span>${escape(t("graph.eventCount", { prefix: messages[0]?.seq > 1 ? t("graph.recentPrefix") : "", count: messages.length }))}</span>${duration ? `<span>${escape(duration)}</span>` : ""}`;
    renderConversation(range);
    const width = $("graph-scroll").clientWidth;
    if (!members.length) {
      stage.removeAttribute("style");
      stage.innerHTML = `<p class="empty">${escape(t("graph.empty"))}</p>`;
      $("legend").innerHTML = "";
    } else if (mode === "hive") drawHive(stage, width, members, plan, range, allMembers, seq == null ? state.completedMembers : null);
    else drawMentions(stage, width, members, range, allMembers);
  }

  function stop() {
    clearInterval(timer);
    timer = null;
    play.innerHTML = icon("play");
    play.setAttribute("aria-label", play.title = t("graph.play"));
  }
  function seek(index) {
    if (!state.messages.length) return;
    if (index >= state.messages.length - 1) {
      seq = null;
      stop();
    } else seq = state.messages[Math.max(index, 0)].seq;
    render();
  }
  function start() {
    if (seq == null || seq === state.messages.at(-1)?.seq) seek(0);
    play.innerHTML = icon("pause");
    play.setAttribute("aria-label", play.title = t("graph.pause"));
    timer = setInterval(() => seek(timeline.valueAsNumber + 1), 1200 / Number($("speed").value));
  }
  play.onclick = () => timer ? stop() : start();
  $("speed").onchange = () => { if (timer) { stop(); start(); } };
  $("first").onclick = () => { stop(); seek(0); };
  $("prev").onclick = () => { stop(); seek(timeline.valueAsNumber - 1); };
  $("next").onclick = () => { stop(); seek(timeline.valueAsNumber + 1); };
  function showMessage(number) {
    const index = state.messages.findIndex((m) => m.seq === number);
    if (index < 0) return;
    stop();
    seek(index);
  }
  $("earlier-turns").onclick = (e) => {
    const button = e.target.closest("[data-replay]");
    if (!button) return;
    showMessage(Number(button.dataset.replay));
    $("event-preview").focus();
  };
  timeline.oninput = () => { stop(); seek(timeline.valueAsNumber); };
  function reset() { stop(); seq = null; render(); }
  $("live").onclick = reset;
  for (const key of ["hive", "mentions"]) {
    $(`${key}-mode`).onclick = () => {
      mode = key;
      $("hive-mode").setAttribute("aria-pressed", String(mode === "hive"));
      $("mentions-mode").setAttribute("aria-pressed", String(mode === "mentions"));
      render();
    };
  }
  let resizeTimer = null;
  window.addEventListener("resize", () => {
    if (state.tab !== "graph") return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      render();
    }, 100);
  });
  return { render, reset, stop, showMessage };
}
