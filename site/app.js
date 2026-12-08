// 休假代办工作台 —— 按事务 V7 限定的代办页。
// 关键修订（对照旧页面缺陷）：
// 1) 历史卡片增量渲染：每封邮件只创建一次 DOM 行，新通知只追加新行，
//    绝不重建既有卡片 —— B1 交接备注的编辑框、内容与光标位置天然保持。
// 2) 重复心跳折叠为计数，不触碰历史区 DOM。
// 3) 服务端按角色过滤 + 客户端防御性再过滤：私人附言（shared=false）与
//    未交接事务（非 V7）不进入代理视图；拟稿文本只含代理人本人输入，
//    任何预览都不会被带入拟稿或发出的信。
// 4) 发送须所有者确认；撤权后代理人不能读取也不能发出，所有者可接手未发稿。

const $ = (sel) => document.querySelector(sel);
const TICKET = "V7";
// 首批通知自动送达间隔（毫秒）；?autopoll=0 关闭自动送达（手动接收），便于冷开核对。
const AUTO_POLL_MS = (() => {
  const v = new URLSearchParams(location.search).get("autopoll");
  return v === null ? 1500 : Number(v);
})();

const state = {
  role: "agent",
  meta: null,
  notes: { B1: "" },
  rows: new Map(),     // id -> 已渲染的历史行（增量，不重建）
  nextBatch: 1,        // 代理视图下一批通知
  ownerBatch: 1,       // 所有者视图下一批通知
  pings: 0,
  granted: false,
  revoked: false,
  sentCount: 0,
};
window.__app = state;

// 首批通知窗口的 DOM 统计：实际加入/移除的邮件历史行（同一行移除再加会重复计数）。
const domStats = { addedRows: 0, removedRows: 0 };
window.__domStats = domStats;

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function debounce(fn, ms) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

async function api(path, options = {}) {
  const r = await fetch(path, options);
  if (!r.ok) {
    const err = new Error(`${path} -> ${r.status}`);
    err.status = r.status;
    try { err.body = await r.json(); } catch { /* 非 JSON 错误体 */ }
    throw err;
  }
  return r.json();
}

const post = (path, body) =>
  api(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

function show(sel, text) { $(sel).textContent = text; }

// ---------- DOM 统计：只数邮件历史行 ----------
const historyEl = $("#history");
function renderDomStats() {
  show("#dom-stats", `本批新增历史行：${domStats.addedRows} · 移除：${domStats.removedRows}（预算 ≤ 40）`);
}
const observer = new MutationObserver((mutations) => {
  for (const m of mutations) {
    for (const n of m.addedNodes) {
      if (n.nodeType === 1 && n.classList.contains("mail-row")) domStats.addedRows += 1;
    }
    for (const n of m.removedNodes) {
      if (n.nodeType === 1 && n.classList.contains("mail-row")) domStats.removedRows += 1;
    }
  }
  renderDomStats();
});
observer.observe(historyEl, { childList: true });

// ---------- 历史行：每封只建一次 ----------
function renderRow(item) {
  const p = document.createElement("article");
  p.className = "mail-row";
  p.dataset.mail = item.id;

  const mid = document.createElement("span");
  mid.className = "mid";
  mid.textContent = item.id;

  const text = document.createElement("strong");
  text.textContent = item.text;

  const badge = document.createElement("span");
  badge.className = "badge biz";
  badge.textContent = "业务片段";

  p.append(mid, text, badge);

  if (item.handoverNotes) {
    // B1 交接备注编辑框：只在建行时创建一次，之后任何通知都不会重建它。
    const input = document.createElement("input");
    input.id = "b1-notes";
    input.placeholder = "交接备注（自动保存）";
    input.value = state.notes?.B1 || "";
    input.addEventListener("input", debounce(() => saveNotes(input.value), 200));
    p.append(input);
  }
  return p;
}

function appendRow(item) {
  state.rows.set(item.id, item);
  const empty = historyEl.querySelector(".empty");
  if (empty) empty.remove();
  historyEl.append(renderRow(item));
}

// ---------- 待办 ----------
function addTodo(text) {
  const li = document.createElement("li");
  const badge = document.createElement("span");
  badge.className = "badge todo";
  badge.textContent = "待办";
  li.append(badge, document.createTextNode(" " + text));
  $("#todo").append(li);
}

// ---------- 权限横幅 ----------
function updatePermBanner() {
  const el = $("#perm-banner");
  const revoked = state.revoked || Boolean(state.meta?.revoked);
  const granted = Boolean(state.meta?.granted) && !revoked;
  el.className = revoked ? "warn" : "ok";
  el.textContent = revoked
    ? "权限：已被所有者撤权 —— 不能读取或发出，待所有者接手"
    : granted
      ? "权限：读取 + 拟稿 + 发送（所有者已确认发送权限）"
      : "权限：读取 + 拟稿（实际发出待所有者确认）";
  $("#btn-send").disabled = !(granted && !revoked);
}

async function refreshPerm() {
  try {
    const meta = await api("/api/meta");
    state.meta = meta;
    state.granted = meta.granted;
    if (meta.revoked && !state.revoked) onRevoked();
    updatePermBanner();
  } catch (err) {
    show("#result", `权限状态获取失败：${err.message}`);
  }
}

// ---------- 撤权：历史与补充稿对代理人即刻不可读、不可发 ----------
function onRevoked() {
  if (state.revoked) return;
  state.revoked = true;
  state.granted = false;
  if (state.meta) state.meta.revoked = true;
  // 已渲染的历史行移除（撤权动作发生在首批窗口之后，不影响首批 DOM 统计）。
  historyEl.replaceChildren();
  state.rows.clear();
  const note = document.createElement("span");
  note.className = "empty";
  note.textContent = "已撤权：历史不再可读，待所有者接手。";
  historyEl.append(note);
  const ta = $("#reply-text");
  ta.value = "";           // 未发的补充稿本地清空，改由所有者从服务端接手
  ta.disabled = true;
  $("#btn-send").disabled = true;
  $("#btn-poll").disabled = true;
  addTodo("已撤权：补充稿不可读、不可发，待所有者接手");
  updatePermBanner();
}

// ---------- 接收通知（增量合并，重复通知去重） ----------
async function pollBatch(role) {
  const isAgent = role === "agent";
  const batch = isAgent ? state.nextBatch : state.ownerBatch;
  if (isAgent) {
    // 首批统计窗口：从接收本批通知开始计 DOM 历史行增删。
    domStats.addedRows = 0;
    domStats.removedRows = 0;
    renderDomStats();
  }
  let data;
  try {
    data = await api(`/api/updates?as=${role}&batch=${batch}`);
  } catch (err) {
    if (isAgent && err.status === 403) {
      onRevoked();
      show("#result", "接收被拒：所有者已撤权，不能读取或发出");
    }
    return;
  }
  if (isAgent) {
    let newRows = 0, pings = 0;
    for (const item of data.items) {
      if (item.kind === "ping") { pings += 1; continue; }
      // 防御性再过滤：非本事务或未共享件一律不渲染（服务端已过滤，双保险）。
      if (item.ticket !== TICKET || item.shared !== true) continue;
      if (state.rows.has(item.id)) continue; // 重复通知：不重建、不重复计数
      appendRow(item);
      newRows += 1;
      addTodo(`处理新到业务片段 ${item.id}：${item.text}`);
    }
    state.pings += pings;
    state.nextBatch = batch + 1;
    show("#result", `第 ${batch} 批完成：重复心跳 ×${pings}（累计 ${state.pings}），新到业务片段 ×${newRows}`);
  } else {
    state.ownerBatch = batch + 1;
    renderOwnerLog(data.items, batch);
    await refreshOwner();
  }
}

// ---------- B1 交接备注 / 拟稿：自动保存到服务端（所有者可接手） ----------
async function saveNotes(text) {
  try {
    await post("/api/notes", { as: "agent", id: "B1", text });
  } catch (err) {
    if (err.status === 403) onRevoked();
  }
}

const saveDraft = debounce(async (text) => {
  try {
    await post("/api/draft", { as: "agent", text });
    show("#draft-status", "草稿已保存（撤权时所有者可接手）");
  } catch (err) {
    if (err.status === 403) {
      onRevoked();
      show("#draft-status", "已撤权：草稿保存被拒绝");
    }
  }
}, 200);

$("#reply-text").addEventListener("input", (e) => {
  show("#draft-status", "保存中…");
  saveDraft(e.target.value);
});

// ---------- 发送：须所有者确认；信封只含代理人本人拟稿 ----------
$("#btn-send").addEventListener("click", async () => {
  const text = $("#reply-text").value.trim();
  try {
    const r = await post("/api/send", { as: "agent", ticket: TICKET, text });
    $("#reply-text").value = "";
    show("#draft-status", "草稿已发出");
    addSentCard(r.receipt);
    show("#result", `已发出 ${r.receipt.id}：${r.receipt.from.name} <${r.receipt.from.address}> → 客户箱`);
    addTodo(`首封已发出（${r.receipt.id}）；可继续拟补充说明`);
    state.sentCount += 1;
    if (state.sentCount === 1) {
      // 首封发出后，客户的下一批回复在途（服务端延迟注入，撤权可能先到）。
      // 若首批尚未接收则先补收，保证第二批回复随后也会被取到。
      setTimeout(async () => {
        if (state.revoked) return;
        const before = state.nextBatch;
        await pollBatch("agent");
        if (before < 2 && !state.revoked) {
          setTimeout(() => { if (!state.revoked) pollBatch("agent"); }, 500);
        }
      }, 300);
    }
  } catch (err) {
    if (err.status === 403 && err.body?.error === "revoked") onRevoked();
    show("#result", `发件拒绝：${err.body?.message || err.message}`);
  }
});

function addSentCard(env) {
  const list = $("#sent-list");
  const empty = list.querySelector(".empty");
  if (empty) empty.remove();
  const card = document.createElement("aside");
  card.dataset.sent = env.id;
  card.innerHTML = `<span class="badge biz">已发出</span> <strong>${esc(env.id)} · ${esc(env.subject)}</strong>
    <div class="muted">${esc(env.from.name)} &lt;${esc(env.from.address)}&gt; → ${env.to.map((p) => esc(p.address)).join(", ")}
    · 代 ${esc(env.onBehalfOf.address)} 处理事务 ${esc(env.ticket)}</div>
    <pre>${esc(env.text)}</pre>`;
  list.append(card);
}

// ---------- 所有者视图 ----------
async function refreshOwner() {
  try {
    const st = await api("/api/state?as=owner");
    show("#owner-state",
      `发送授权：${st.granted ? "已确认" : "未确认"} · 撤权：${st.revoked ? "已撤权" : "未撤权"} · ` +
      `已发 ${st.sent.length} 封 · 未发草稿 ${st.draft.length} 字 · B1 备注 ${st.notes.B1.length} 字 · 已接手 ${st.handoffs.length} 次`);
    const h = await api("/api/history?as=owner");
    const oh = $("#owner-history");
    oh.replaceChildren();
    for (const item of h.items) {
      const div = document.createElement("div");
      div.className = "mail-row";
      div.dataset.mail = item.id;
      div.innerHTML = `<span class="mid">${esc(item.id)}</span><strong>${esc(item.text)}</strong>` +
        (item.shared
          ? '<span class="badge biz">业务片段 · 已共享</span>'
          : '<span class="badge private">私人附言 · 未共享（仅所有者可见）</span>');
      oh.append(div);
    }
  } catch (err) {
    show("#owner-state", `所有者视图加载失败：${err.message}`);
  }
}

function renderOwnerLog(items, batch) {
  const log = $("#owner-log");
  const empty = log.querySelector(".empty");
  if (empty) empty.remove();
  let pings = 0;
  const lines = [];
  for (const item of items) {
    if (item.kind === "ping") { pings += 1; continue; }
    const scope = item.ticket === TICKET
      ? (item.shared ? "事务 V7 · 业务片段（已共享给代理人）" : "事务 V7 · 私人附言（未共享，不下发）")
      : `事务 ${item.ticket} · 未交接（代理视图不可见）`;
    lines.push(`${item.id} · ${item.text} · ${scope}`);
  }
  const div = document.createElement("div");
  div.innerHTML = `<strong>第 ${batch} 批</strong>：心跳 ×${pings}` +
    lines.map((l) => `<div>· ${esc(l)}</div>`).join("");
  log.append(div);
}

$("#btn-grant").addEventListener("click", async () => {
  try {
    await post("/api/grant", { as: "owner" });
    show("#owner-state", "已确认发送权限：代理人可实际发出。");
  } catch (err) {
    show("#owner-state", `授权失败：${err.body?.message || err.message}`);
  }
  await refreshOwner();
});

$("#btn-revoke").addEventListener("click", async () => {
  try {
    await post("/api/revoke", { as: "owner" });
    show("#owner-state", "已提前撤权：代理人不能读取或发出。");
  } catch (err) {
    show("#owner-state", `撤权失败：${err.body?.message || err.message}`);
  }
  await refreshOwner();
});

$("#btn-owner-poll").addEventListener("click", () => pollBatch("owner"));

$("#btn-handoff").addEventListener("click", async () => {
  try {
    const pkg = await post("/api/handoff", { as: "owner" });
    $("#handoff-panel").hidden = false;
    const historyIds = pkg.history.map((i) => i.id).join("、");
    $("#handoff").innerHTML = `
      <p><span class="badge todo">未发内容</span> 补充稿原文：</p>
      <pre id="handoff-draft">${esc(pkg.unsentDraft || "（空）")}</pre>
      <p><span class="badge todo">交接备注</span> B1：<span id="handoff-notes">${esc(pkg.notes.B1 || "（空）")}</span></p>
      <p><span class="badge todo">合法历史</span> 共 ${pkg.history.length} 条（仅 V7 共享业务片段）：</p>
      <p class="muted" id="handoff-history">${esc(historyIds)}</p>
      <p><span class="badge todo">实际发件</span> ${pkg.sent.map((s) => esc(s.id)).join("、") || "无"}</p>`;
  } catch (err) {
    show("#owner-state", `接手失败：${err.body?.message || err.message}`);
  }
  await refreshOwner();
});

// ---------- 视图切换 ----------
function switchRole(role) {
  state.role = role;
  $("#tab-agent").classList.toggle("active", role === "agent");
  $("#tab-owner").classList.toggle("active", role === "owner");
  $("#view-agent").hidden = role !== "agent";
  $("#view-owner").hidden = role !== "owner";
  const acc = state.meta?.accounts;
  if (acc) {
    show("#whoami", role === "agent"
      ? `当前账号：${acc.agent.name} <${acc.agent.address}>（始终以自己的账号工作，代 ${acc.owner.address} 处理事务 V7）`
      : `当前账号：${acc.owner.name} <${acc.owner.address}>（邮箱所有者，休假中）`);
  }
  if (role === "owner") refreshOwner();
}
$("#tab-agent").addEventListener("click", () => switchRole("agent"));
$("#tab-owner").addEventListener("click", () => switchRole("owner"));
$("#btn-refresh-perm").addEventListener("click", refreshPerm);
$("#btn-poll").addEventListener("click", () => pollBatch("agent"));

// ---------- 初始化 ----------
async function init() {
  await refreshPerm();
  let data;
  try {
    data = await api("/api/history?as=agent");
  } catch (err) {
    if (err.status === 403) { onRevoked(); switchRole("agent"); return; }
    throw err;
  }
  state.notes = data.notes || { B1: "" };
  for (const item of data.items) {
    if (!state.rows.has(item.id)) appendRow(item);
  }
  addTodo("核对业务卡片 B1 并填写交接备注");
  addTodo("拟首封回复草稿（发送待所有者确认）");
  switchRole("agent");
  // 首批通知自动送达：代理人留在办理页等客户消息，无需点击、不打断拟稿。
  if (AUTO_POLL_MS > 0) {
    setTimeout(() => { if (!state.revoked) pollBatch("agent"); }, AUTO_POLL_MS);
  }
}

renderDomStats();
init().catch((err) => show("#result", `初始化失败：${err.message}`));
