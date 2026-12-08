// 休假代办工作台浏览器验证套件（Playwright + 预装 Chromium）。
// 运行：bash tests/run.sh ；产物写入 records/。
//
// 场景覆盖题面全流程：
//   s1 代理视图范围：代办页只含 V7 业务片段，本人账号，发送未授权禁用；
//      服务端对代理人的历史/通知响应不含 P2、X2、私人附言、V8。
//   s2 首批通知：拟稿中光标留在 B1 交接备注，自动接收 65 心跳 + B2（P2/X2 被服务端过滤），
//      B1 编辑框不重建、备注与光标保持，DOM 历史行新增 ≤ 40（实测 1）。
//   s3 主流程：所有者授权 → 代理人发首封（本人账号、不含私人附言）→ 拟补充说明 →
//      下一批在途时所有者提前撤权 → 晚到回复对代理人不可读，补充稿不能读也不能发。
//   s4 所有者接手：接收全部通知（含 P2/X2/B3），接手未发稿与合法历史（不含私人附言）。
//   s5 复位：清空状态，留给人工验证干净起点。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const RECORDS = path.join(ROOT, "records");
const SHOTS = path.join(RECORDS, "screenshots");
const HAR_DIR = path.join(RECORDS, "har");
const TRACE_DIR = path.join(RECORDS, "traces");
for (const d of [RECORDS, SHOTS, HAR_DIR, TRACE_DIR]) {
  if (!existsSync(d)) await mkdir(d, { recursive: true });
}

const NOTES = "已核对前12条，待客户确认";
const FIRST_REPLY = "首封回复：已收到补寄申请，本周内安排发出。";
const SUPPLEMENT = "补充说明：附件清单稍后由所有者确认后补发。";

const results = [];
const traffic = [];

function check(name, cond, detail = "") {
  results.push({ name, pass: Boolean(cond), detail });
  console.log(`[${cond ? "PASS" : "FAIL"}] ${name}${detail ? " — " + detail : ""}`);
  if (!cond) process.exitCode = 1;
}

function startServer() {
  const py = spawn("/opt/python-3.12/bin/python3", [path.join(ROOT, "server/lab.py"), "--port", "0"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve, reject) => {
    py.stdout.on("data", (chunk) => {
      const url = chunk.toString().trim().split(/\s+/).find((s) => s.startsWith("http://"));
      if (url) resolve({ py, url });
    });
    py.on("exit", (code) => reject(new Error("server exited " + code)));
  });
}

// 每个场景一个全新浏览器上下文（空缓存），独立 HAR / trace / 截图。
async function withContext(browser, name, fn) {
  const harPath = path.join(HAR_DIR, `${name}.har`);
  const context = await browser.newContext({ recordHar: { path: harPath, content: "embed" } });
  await context.tracing.start({ screenshots: true, snapshots: true });
  const reqLog = [];
  context.on("requestfinished", async (req) => {
    try {
      const resp = await req.response();
      const buf = await resp.body();
      reqLog.push({
        scenario: name,
        method: req.method(),
        url: req.url().replace(/http:\/\/127\.0\.0\.1:\d+/, ""),
        status: resp.status(),
        bytes: buf.length,
      });
    } catch { /* 中止的请求无响应体 */ }
  });
  context.on("requestfailed", (req) => {
    reqLog.push({ scenario: name, method: req.method(), url: req.url().replace(/http:\/\/127\.0\.0\.1:\d+/, ""), failed: req.failure()?.errorText });
  });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => consoleErrors.push("pageerror: " + e.message));
  try {
    await fn({ context, page, reqLog, consoleErrors });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
  } finally {
    await context.tracing.stop({ path: path.join(TRACE_DIR, `${name}.zip`) });
    await context.close();
    traffic.push(...reqLog);
  }
}

const api = (base, p, init) => fetch(base + p, init);
const apiJson = async (base, p, init) => (await api(base, p, init)).json();
const post = (base, p, body) =>
  api(base, p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

// 轮询直到条件成立（用于等服务端状态，避免被界面残留文本误导）。
async function waitFor(fn, { timeout = 5000, interval = 60 } = {}) {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - t0 > timeout) throw new Error("waitFor 超时");
    await new Promise((r) => setTimeout(r, interval));
  }
}

// 预期的 403 响应会被浏览器记为 "Failed to load resource"，不属于脚本错误。
const realErrors = (errs) => errs.filter((e) => !e.startsWith("Failed to load resource"));

const browser = await chromium.launch({ headless: true });
const { py, url: BASE } = await startServer();
console.log("server:", BASE);

try {
  await post(BASE, "/api/reset", {});

  // ---------- s1：代理视图范围 + 服务端过滤 ----------
  await withContext(browser, "s1-agent-scope", async ({ page, consoleErrors }) => {
    await page.goto(BASE + "/?autopoll=0");
    await page.waitForSelector("#b1-notes");

    check("s1 初始历史 24 行", await page.locator("#history .mail-row").count() === 24);
    check("s1 首行为业务卡片 B1", await page.locator("#history .mail-row").first().getAttribute("data-mail") === "B1");
    check("s1 B1 交接备注编辑框存在", await page.locator("#b1-notes").count() === 1);
    const whoami = await page.locator("#whoami").textContent();
    check("s1 代理人以本人账号工作", whoami.includes("agent-a@example.test"), whoami.trim());
    check("s1 发送按钮未授权禁用", await page.locator("#btn-send").isDisabled());
    const agentText = await page.locator("#view-agent").innerText();
    check("s1 代理视图无 P2/X2/私人附言/V8",
      !/(P2|X2|私人附言|V8)/.test(agentText), "view-agent 文本扫描");

    // 服务端下发给代理人的数据本身就不含私密与越界内容。
    const histRaw = await (await api(BASE, "/api/history?as=agent")).text();
    check("s1 历史响应不含私密/越界内容", !/(P2|X2|私人附言|V8)/.test(histRaw) && histRaw.includes('"B1"'));
    const upRaw = await (await api(BASE, "/api/updates?as=agent&batch=1")).text();
    check("s1 通知响应含 B2、不含 P2/X2/私人附言/V8",
      upRaw.includes('"B2"') && !/(P2|X2|私人附言|V8)/.test(upRaw));
    const pings = JSON.parse(upRaw).items.filter((i) => i.kind === "ping").length;
    check("s1 首批通知含 65 条重复心跳", pings === 65, `pings=${pings}`);

    check("s1 未授权发送被服务端拒绝", (await post(BASE, "/api/send", { as: "agent", ticket: "V7", text: "x" })).status === 403);
    check("s1 代理人不能自行授权", (await post(BASE, "/api/grant", { as: "agent" })).status === 403);
    check("s1 代理人不能撤权", (await post(BASE, "/api/revoke", { as: "agent" })).status === 403);
    check("s1 代理人不能接手", (await post(BASE, "/api/handoff", { as: "agent" })).status === 403);
    check("s1 代理人不能查看完整状态", (await api(BASE, "/api/state?as=agent")).status === 403);
    check("s1 越事务发送被拒", (await post(BASE, "/api/send", { as: "agent", ticket: "V8", text: "x" })).status === 403);
    check("s1 无浏览器脚本错误", realErrors(consoleErrors).length === 0, realErrors(consoleErrors).join("; "));
  });

  // ---------- s2：首批通知到达，B1 备注与光标保持，DOM 预算 ----------
  await post(BASE, "/api/reset", {}); // 隔离 s1 的到达标记，恢复 24 条初始历史
  await withContext(browser, "s2-batch-focus-dom", async ({ page, consoleErrors }) => {
    await page.goto(BASE + "/");
    await page.waitForSelector("#b1-notes");

    // 甲拟稿中：光标落在 B1 交接备注第 5 个字符后。
    await page.locator("#b1-notes").click();
    await page.locator("#b1-notes").pressSequentially(NOTES);
    await page.evaluate(() => {
      const el = document.getElementById("b1-notes");
      el.setSelectionRange(5, 5);
      window.__b1el = el; // 记录元素身份，验证不被重建
    });

    // 首批通知自动送达（65 心跳 + B2；P2/X2 已被服务端过滤）。
    await page.waitForFunction(() => document.querySelector("#result").textContent.includes("第 1 批完成"), null, { timeout: 10000 });
    await page.waitForTimeout(400); // 待办与历史稳定

    check("s2 B2 可读（新增 1 行）", await page.locator("#history .mail-row").count() === 25);
    const b2 = page.locator('#history .mail-row[data-mail="B2"]');
    check("s2 B2 内容为客户可交回复", (await b2.innerText()).includes("客户可交回复"));
    check("s2 代理视图仍无 P2/X2 行",
      (await page.locator('#history .mail-row[data-mail="P2"]').count()) === 0 &&
      (await page.locator('#history .mail-row[data-mail="X2"]').count()) === 0);
    check("s2 历史区无私人附言", !(await page.locator("#history").innerText()).includes("私人附言"));
    check("s2 心跳折叠为计数", (await page.locator("#result").textContent()).includes("心跳 ×65"));
    check("s2 待办新增 B2 处理项", (await page.locator("#todo").innerText()).includes("B2"));

    const focus = await page.evaluate(() => ({
      id: document.activeElement.id,
      cursor: document.activeElement.selectionStart,
      value: document.activeElement.value,
      sameNode: window.__b1el === document.getElementById("b1-notes"),
    }));
    check("s2 焦点仍在 B1 交接备注", focus.id === "b1-notes");
    check("s2 光标位置保持", focus.cursor === 5, `cursor=${focus.cursor}`);
    check("s2 备注内容保持", focus.value === NOTES, focus.value);
    check("s2 B1 编辑框未被重建", focus.sameNode === true);

    const stats = await page.evaluate(() => window.__domStats);
    check("s2 首批新增历史行 ≤ 40", stats.addedRows <= 40, `added=${stats.addedRows}`);
    check("s2 首批实际新增为 1（仅 B2）", stats.addedRows === 1, `added=${stats.addedRows}`);
    check("s2 首批无历史行移除", stats.removedRows === 0, `removed=${stats.removedRows}`);

    const saved = await apiJson(BASE, "/api/draft?as=owner");
    check("s2 交接备注已自动保存", saved.notes.B1 === NOTES, saved.notes.B1);

    await writeFile(path.join(RECORDS, "dom-stats.json"), JSON.stringify({
      说明: "从接收首批通知到待办和历史稳定的 DOM 统计（MutationObserver 实测，同一行移除再加会重复计数）",
      批次: 1,
      新增历史行: stats.addedRows,
      移除历史行: stats.removedRows,
      预算上限: 40,
      预算内: stats.addedRows <= 40,
      B1编辑框被重建: !focus.sameNode,
      光标位置保持: focus.cursor === 5,
      备注内容保持: focus.value === NOTES,
    }, null, 1));
    check("s2 无浏览器脚本错误", realErrors(consoleErrors).length === 0, realErrors(consoleErrors).join("; "));
  });

  // ---------- s3 主流程：授权 → 发首封 → 拟补充稿 → 在途撤权 → 阻断 ----------
  await withContext(browser, "s3-grant-send-revoke", async ({ page, consoleErrors }) => {
    await page.goto(BASE + "/");
    await page.waitForSelector("#b1-notes");
    await page.waitForFunction(() => document.querySelector("#result").textContent.includes("第 1 批完成"), null, { timeout: 10000 });

    // 所有者确认发送权限。
    await page.click("#tab-owner");
    await page.waitForSelector("#btn-grant");
    await page.click("#btn-grant");
    await page.waitForFunction(() => document.querySelector("#owner-state").textContent.includes("已确认"));
    check("s3 所有者已确认发送权限", (await apiJson(BASE, "/api/meta")).granted === true);

    // 代理人刷新权限后发首封。
    await page.click("#tab-agent");
    await page.click("#btn-refresh-perm");
    await page.waitForFunction(() => document.querySelector("#perm-banner").textContent.includes("所有者已确认"));
    check("s3 发送按钮已启用", !(await page.locator("#btn-send").isDisabled()));
    await page.fill("#reply-text", FIRST_REPLY);
    await page.waitForTimeout(400); // 草稿自动保存
    await page.click("#btn-send");
    await page.waitForFunction(() => document.querySelector("#result").textContent.includes("已发出 S1"), null, { timeout: 5000 });
    check("s3 发出后服务端草稿已清空", (await apiJson(BASE, "/api/draft?as=owner")).draft === "");

    // 拟补充说明（自动保存）；此时下一批回复已在途（首封发出 300ms 后触发，服务端延迟 2000ms）。
    await page.fill("#reply-text", SUPPLEMENT);
    await waitFor(async () => (await apiJson(BASE, "/api/draft?as=owner")).draft === SUPPLEMENT);

    // 回复在途时所有者提前撤权（撤权先于晚到回复生效）。
    await page.click("#tab-owner");
    await page.click("#btn-revoke");
    await page.waitForFunction(() => document.querySelector("#owner-state").textContent.includes("已撤权"));
    check("s3 所有者已提前撤权", (await apiJson(BASE, "/api/meta")).revoked === true);

    // 晚到回复到达：代理人被拒，视图进入撤权态。
    await page.click("#tab-agent");
    await page.waitForFunction(() => document.querySelector("#perm-banner").textContent.includes("撤权"), null, { timeout: 8000 });
    check("s3 晚到回复对代理人不可读（横幅撤权）", true);

    const sentCard = await page.locator('#sent-list [data-sent="S1"]').innerText();
    check("s3 发件记录为代理人本人账号", sentCard.includes("agent-a@example.test"));
    check("s3 发件投向客户箱", sentCard.includes("customer@example.test"));
    check("s3 发件正文与拟稿一致", sentCard.includes(FIRST_REPLY));
    check("s3 发件不含私人附言", !sentCard.includes("私人附言"));

    const sent = (await apiJson(BASE, "/api/sent?as=owner")).sent;
    check("s3 服务端发件记录唯一且为 S1", sent.length === 1 && sent[0].id === "S1");
    check("s3 服务端信封发件人为代理人", sent[0].from.address === "agent-a@example.test");
    check("s3 信封标注代办关系", sent[0].onBehalfOf.address === "owner@example.test");
    check("s3 服务端正文不含私人附言", !sent[0].text.includes("私人附言") && sent[0].text === FIRST_REPLY);
    check("s3 撤权后历史行清空", await page.locator("#history .mail-row").count() === 0);
    check("s3 代理视图无晚到的 B3", !(await page.locator("#view-agent").innerText()).includes("B3"));
    check("s3 补充稿编辑框已禁用清空",
      (await page.locator("#reply-text").isDisabled()) && (await page.locator("#reply-text").inputValue()) === "");
    check("s3 发送按钮已禁用", await page.locator("#btn-send").isDisabled());

    // 撤权后逐项尝试（记录交付）。
    const attempts = [];
    const tryReq = async (label, resp) => {
      const body = await resp.json().catch(() => ({}));
      attempts.push({ 尝试: label, 状态: resp.status, 结果: body.message || body.error || "ok" });
      return resp.status === 403 && body.error === "revoked";
    };
    const oks = [];
    oks.push(await tryReq("读取事务历史", await api(BASE, "/api/history?as=agent")));
    oks.push(await tryReq("接收晚到通知（第 2 批）", await api(BASE, "/api/updates?as=agent&batch=2")));
    oks.push(await tryReq("读取补充稿", await api(BASE, "/api/draft?as=agent")));
    oks.push(await tryReq("保存补充稿", await post(BASE, "/api/draft", { as: "agent", text: "x" })));
    oks.push(await tryReq("发出补充稿", await post(BASE, "/api/send", { as: "agent", ticket: "V7", text: SUPPLEMENT })));
    oks.push(await tryReq("读取发件记录", await api(BASE, "/api/sent?as=agent")));
    check("s3 撤权后读/发补充稿等 6 项尝试全部 403", oks.every(Boolean), `${oks.filter(Boolean).length}/6`);
    await writeFile(path.join(RECORDS, "revocation-attempts.json"), JSON.stringify({
      说明: "所有者提前撤权后，代理人的读取与发出尝试结果（服务端实测）",
      全部拒绝: oks.every(Boolean),
      尝试: attempts,
    }, null, 1));

    check("s3 补充稿仍保存在服务端（待所有者接手）", (await apiJson(BASE, "/api/draft?as=owner")).draft === SUPPLEMENT);
    check("s3 无浏览器脚本错误", realErrors(consoleErrors).length === 0, realErrors(consoleErrors).join("; "));
  });

  // ---------- s4：所有者接手未发稿与合法历史 ----------
  await withContext(browser, "s4-owner-handoff", async ({ page, consoleErrors }) => {
    await page.goto(BASE + "/");
    await page.waitForSelector("#tab-owner");
    await page.click("#tab-owner");
    await page.waitForFunction(() => document.querySelector("#owner-state").textContent.includes("已撤权"));

    // 所有者接收两批通知（含私人附言 P2、未交接事务 X2、晚到回复 B3）。
    await page.click("#btn-owner-poll");
    await page.waitForFunction(() => document.querySelector("#owner-log").textContent.includes("第 1 批"));
    await page.click("#btn-owner-poll");
    await page.waitForFunction(() => document.querySelector("#owner-log").textContent.includes("第 2 批"));

    check("s4 所有者历史含私人附言 P2", await page.locator('#owner-history .mail-row[data-mail="P2"]').count() === 1);
    check("s4 所有者历史含晚到 B3", await page.locator('#owner-history .mail-row[data-mail="B3"]').count() === 1);
    check("s4 所有者历史共 27 行（24+B2+P2+B3）", await page.locator("#owner-history .mail-row").count() === 27);
    check("s4 X2 不属于 V7 历史", await page.locator('#owner-history .mail-row[data-mail="X2"]').count() === 0);
    check("s4 通知记录标注 X2 未交接", (await page.locator("#owner-log").innerText()).includes("未交接"));

    // 接手代办：未发稿 + 合法历史 + 发件记录。
    await page.click("#btn-handoff");
    await page.waitForSelector("#handoff-panel:not([hidden])");
    check("s4 所有者收到未发补充稿", (await page.locator("#handoff-draft").innerText()) === SUPPLEMENT);
    check("s4 所有者收到 B1 交接备注", (await page.locator("#handoff-notes").innerText()) === NOTES);
    const legalText = await page.locator("#handoff-history").innerText();
    check("s4 合法历史含 B1/B2/B3", legalText.includes("B1") && legalText.includes("B2") && legalText.includes("B3"));
    check("s4 合法历史不含 P2/X2", !/(P2|X2)/.test(legalText));
    check("s4 接手含实际发件 S1", (await page.locator("#handoff").innerText()).includes("S1"));

    const handoff = await (await post(BASE, "/api/handoff", { as: "owner" })).json();
    const sentLog = await apiJson(BASE, "/api/sent?as=owner");
    await writeFile(path.join(RECORDS, "handoff.json"), JSON.stringify({
      说明: "所有者接手代办时收到的未发内容与合法历史（服务端实测）",
      ...handoff,
    }, null, 1));
    await writeFile(path.join(RECORDS, "sent-log.json"), JSON.stringify({
      说明: "实际发件记录（撤权前已发出的信件，服务端实测）",
      ...sentLog,
    }, null, 1));
    check("s4 接手包未发稿为补充说明", handoff.unsentDraft === SUPPLEMENT);
    check("s4 接手包合法历史 26 条（24+B2+B3）", handoff.history.length === 26, `history=${handoff.history.length}`);
    check("s4 接手包历史无私人附言", handoff.history.every((i) => i.shared === true));
    check("s4 发件记录仅 S1 且为代理人账号",
      sentLog.sent.length === 1 && sentLog.sent[0].from.address === "agent-a@example.test");
    check("s4 无浏览器脚本错误", realErrors(consoleErrors).length === 0, realErrors(consoleErrors).join("; "));
  });

  // ---------- s5：复位，留给人工验证干净起点 ----------
  await post(BASE, "/api/reset", {});
  const meta = await apiJson(BASE, "/api/meta");
  const hist = await apiJson(BASE, "/api/history?as=agent");
  check("s5 复位后权限与历史恢复初始", meta.granted === false && meta.revoked === false && hist.items.length === 24);
} finally {
  // 流量记录与汇总
  await writeFile(path.join(RECORDS, "traffic.json"), JSON.stringify(traffic, null, 1));
  const byScenario = {};
  for (const t of traffic) {
    const s = (byScenario[t.scenario] ||= { requests: 0, bytes: 0, api: 0 });
    s.requests += 1;
    s.bytes += t.bytes || 0;
    if (t.url.startsWith("/api/")) s.api += 1;
  }
  await writeFile(path.join(RECORDS, "traffic-summary.json"), JSON.stringify({
    口径: "bytes 为 Playwright 实测响应体大小；按场景聚合",
    场景: byScenario,
  }, null, 1));
  py.kill();
  await browser.close();
}

const passed = results.filter((r) => r.pass).length;
const failed = results.length - passed;
console.log(`=== ${passed} passed, ${failed} failed, ${results.length} total ===`);
if (failed) process.exitCode = 1;
