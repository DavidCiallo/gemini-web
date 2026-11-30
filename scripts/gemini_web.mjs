#!/usr/bin/env node
// 免费网页版 Gemini 当文字工人：真实 Chrome(CDP) + 已登录 profile 发一条消息、取回答。
// `--serve` 对外开一个 OpenAI 兼容接口，于是它在 dsh 里能挂成一个 provider / subagent。
//
// 用法：
//   node gemini_web.mjs --login              # 首次：开 Chrome，人工登录 Google
//   node gemini_web.mjs --ask "你好"          # 一次性问答，回答打到 stdout
//   node gemini_web.mjs --file a.tsx          # 审单个文件（不写 --ask 就用内置审稿提示）
//   node gemini_web.mjs --serve [--port 8095] # 本地 OpenAI 兼容服务
// 所有模式都可加 --headless（需先用 headed 登录过，且该 profile 没有别的 Chrome 占着）。
// 环境变量（容器里用）：CHROME_PATH / GEMINI_PROFILE / GEMINI_MODEL / CDP_PORT / PORT / HOST /
// HEADLESS / TIMEOUT_MS / CHROME_EXTRA_FLAGS。模型是锁死的：请求里的 model 一律忽略。
//
// 依赖：本机 Chrome。Chrome 一旦被本脚本拉起就一直留着（下次直接复用登录态）。

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const flag = (name) => argv.includes("--" + name);

// 命令行参数优先于环境变量；环境变量是给容器用的（docker-compose 里设置的那几个）。
const env = process.env;
const CHROME = env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PROFILE = env.GEMINI_PROFILE || "C:/Users/David/.zcode/chrome-gemini";
const CFG = {
  cdpPort: Number(env.CDP_PORT || arg("cdp-port", 9231)),
  servePort: Number(env.PORT || arg("port", 8095)),
  host: env.HOST || "127.0.0.1",
  model: env.GEMINI_MODEL || arg("model", "neon"),
  timeoutMs: Number(env.TIMEOUT_MS || arg("timeout", 240000)),
  headless: env.HEADLESS ? env.HEADLESS !== "0" : flag("headless"),
  extraFlags: (env.CHROME_EXTRA_FLAGS || "").split(/\s+/).filter(Boolean),
};
const CDP = `http://127.0.0.1:${CFG.cdpPort}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error("[gemini-web]", ...a);

// ---------------- Chrome / CDP ----------------

async function ensureChrome() {
  try {
    if ((await fetch(CDP + "/json/version")).ok) {
      if (CFG.headless) log(`已有 Chrome 在 ${CFG.cdpPort} 上运行，--headless 只对新启动的实例生效`);
      return;
    }
  } catch {}
  log(CFG.headless ? "启动 Chrome（无头）…" : "启动 Chrome…");
  spawn(
    CHROME,
    [
      `--remote-debugging-port=${CFG.cdpPort}`,
      `--user-data-dir=${PROFILE}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      ...(CFG.headless ? ["--headless=new", "--window-size=1280,900"] : []),
      ...CFG.extraFlags,
      "about:blank",
    ],
    { detached: true, stdio: "ignore" }
  ).unref();
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    try {
      if ((await fetch(CDP + "/json/version")).ok) return;
    } catch {}
  }
  throw new Error("Chrome 启动失败");
}

async function openTab(url) {
  const r = await fetch(CDP + "/json/new?" + encodeURIComponent(url), { method: "PUT" });
  if (!r.ok) throw new Error("无法创建标签页: " + r.status);
  return r.json();
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.onopen = () =>
      resolve({
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const mid = ++id;
            pending.set(mid, { res, rej });
            ws.send(JSON.stringify({ id: mid, method, params }));
          });
        },
        close() {
          try {
            ws.close();
          } catch {}
        },
      });
    ws.onerror = () => reject(new Error("CDP ws error"));
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
      }
    };
  });
}

async function attach(target) {
  const c = await connect(target.webSocketDebuggerUrl);
  await c.send("Runtime.enable");
  await c.send("Page.enable");
  await c.send("Page.bringToFront").catch(() => {});
  await c.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
  const evalJs = async (expr) => {
    const r = await c.send("Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error(
        "页面脚本异常: " +
          (r.exceptionDetails.exception?.description || r.exceptionDetails.text || "").slice(0, 300)
      );
    }
    return r.result?.value;
  };
  return { c, evalJs, close: () => c.close() };
}

async function waitFor(evalJs, expr, { timeout = 30000, interval = 500, label = expr } = {}) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try {
      v = await evalJs(expr);
    } catch {
      v = false;
    }
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`等待超时：${label}`);
    await sleep(interval);
  }
}

// ---------------- Gemini 页面（注入到页面里执行） ----------------
// 改版时先改这几个函数：选择器都在这里。

function pgEditor() {
  return (
    document.querySelector('rich-textarea div[contenteditable="true"]') ||
    document.querySelector('div[contenteditable="true"]')
  );
}

// 未登录时页面同样有输入框（访客模式），所以「登录了」只能靠登录链接消失来判断。
function pgState() {
  return {
    editor: !!(
      document.querySelector('rich-textarea div[contenteditable="true"]') ||
      document.querySelector('div[contenteditable="true"]')
    ),
    signedIn: !document.querySelector('a[href*="ServiceLogin"]'),
  };
}

const PG_READY = `(() => { const s = (${pgState.toString()})(); return !!(s.editor && s.signedIn); })()`;

async function ready(p, { timeout = 60000, interval = 500 } = {}) {
  try {
    await waitFor(p.evalJs, PG_READY, { timeout, interval, label: "Gemini 页面就绪" });
  } catch {
    const s = await p.evalJs(inject(pgState));
    throw new Error(
      s.editor ? "Gemini 没登录（页面上还有 Sign in），先跑 node gemini_web.mjs --login" : "Gemini 页面没加载出来"
    );
  }
}

// 模型锁死：请求里带什么 model 都不看，用 CFG.model。选择器是 popover 里的 gem-menu-item[role=menuitemradio]。
function pgModeLabel() {
  const b = document.querySelector('button[aria-label*="模式选择器"]');
  return b ? b.getAttribute("aria-label") || "" : "";
}

function pgOpenMode() {
  const btn = document.querySelector('button[aria-label*="模式选择器"]');
  if (!btn) return "no-selector";
  btn.click();
  return "menu-opened";
}

// 菜单项文案是「更深入的分析 / 4 Neon」这种，模型名在第二行，所以整段 innerText 一起匹配。
// 思考等级（低/中/高）也是 menuitemradio 但收起时不可见，用 getClientRects 而不是 offsetParent 判可见。
function pgClickMode(name) {
  const items = [...document.querySelectorAll('gem-menu-item[role="menuitemradio"]')].filter(
    (e) => e.getClientRects().length > 0
  );
  const hit = items.find((e) => new RegExp(name, "i").test(e.innerText || ""));
  if (!hit) return "not-found";
  hit.click();
  return "clicked";
}

const modeIs = async (p) => new RegExp(CFG.model, "i").test(await p.evalJs(inject(pgModeLabel)));

// 按钮标签会滞后：菜单里已经勾上 Neon，标签仍写着上一个模型。以菜单项的 aria-checked 为准，
// 弹层收起时读不到，就打开一次再读（typeAndSend 会先按 Esc 关掉残留弹层）。
const checkedMode = `[...document.querySelectorAll('gem-menu-item[role="menuitemradio"][aria-checked="true"]')].map((e) => e.innerText || "").join(" ")`;

async function currentMode(p) {
  const label = await p.evalJs(inject(pgModeLabel));
  if (new RegExp(CFG.model, "i").test(label)) return label;
  await p.evalJs(inject(pgOpenMode));
  await sleep(600);
  return (await p.evalJs(checkedMode)) || label;
}

async function ensureModel(p) {
  if (await modeIs(p)) return;
  // 弹层要等它自己渲染出来，刚导航完点开常常是空的，所以多试几次
  for (let attempt = 0; attempt < 3; attempt++) {
    const opened = await p.evalJs(inject(pgOpenMode));
    if (opened !== "menu-opened") throw new Error("找不到模型选择器");
    try {
      await waitFor(p.evalJs, `document.querySelectorAll('gem-menu-item[role="menuitemradio"]').length > 0`, {
        timeout: 6000,
        interval: 300,
        label: "模型菜单展开",
      });
    } catch {
      continue;
    }
    const clicked = await p.evalJs(`(${pgClickMode.toString()})(${JSON.stringify(CFG.model)})`);
    if (clicked !== "clicked") continue;
    await sleep(1200);
    const now = await currentMode(p);
    if (new RegExp(CFG.model, "i").test(now)) return log(`模型已锁定：${now}`);
    log(`切到 ${CFG.model} 失败，当前是「${now}」，重试`);
  }
  throw new Error(`模型列表里没有 ${CFG.model}`);
}

// 问完就删掉这次会话，别在历史里堆垃圾。Gemini 的删除入口：对话操作菜单 → 删除 →（可能有）确认框。
function pgOpenDelete() {
  const btn = document.querySelector('button[aria-label*="对话操作菜单"]');
  if (!btn) return "no-menu-button";
  btn.click();
  return "menu-opened";
}

function pgClickDelete() {
  const label = /^(删除|Delete)$/;
  // 菜单是 fixed 定位，offsetParent 拿不到可见性，用 getClientRects
  const item = [...document.querySelectorAll("*")].find(
    (e) => e.getClientRects().length > 0 && e.children.length === 0 && label.test((e.textContent || "").trim())
  );
  if (!item) return "no-delete-item";
  let el = item;
  while (el && el !== document.body && !["BUTTON", "LI"].includes(el.tagName) && !el.getAttribute("role")) {
    el = el.parentElement;
  }
  (el || item).click();
  return "clicked-item";
}

function pgConfirmDelete() {
  const dlg = document.querySelector("mat-dialog-container,[role=dialog]");
  if (!dlg) return "no-dialog";
  const btn = [...dlg.querySelectorAll("button")].find((b) => /^(删除|Delete)$/.test((b.innerText || "").trim()));
  if (!btn) return "no-confirm-button";
  btn.click();
  return "deleted";
}

async function deleteChat(p) {
  const opened = await p.evalJs(inject(pgOpenDelete));
  if (opened !== "menu-opened") return log("会话清理跳过：" + opened);
  // 弹层渲染有延迟，几秒内反复找一次
  let clicked = "no-delete-item";
  for (let i = 0; i < 8 && clicked !== "clicked-item"; i++) {
    await sleep(400);
    clicked = await p.evalJs(inject(pgClickDelete));
  }
  if (clicked !== "clicked-item") return log("会话清理跳过：" + clicked);
  await sleep(1000);
  const confirmed = await p.evalJs(inject(pgConfirmDelete));
  log(confirmed === "deleted" ? "已删除本次会话" : "已点删除，没有确认框（" + confirmed + "）");
}

// 回答正文：message-content 里的 pre 换成 ``` 代码块，再取 innerText（innerText 需要元素在文档里才有换行）。
function pgSnapshot() {
  const md = (el) => {
    const src = el.querySelector("message-content") || el;
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;left:-99999px;top:0;width:900px;white-space:pre-wrap;";
    const clone = src.cloneNode(true);
    clone.querySelectorAll("pre").forEach((pre) => {
      const code = pre.querySelector("code") || pre;
      const lang = ((code.className || "").match(/language-([\w-]+)/) || [])[1] || "";
      pre.replaceWith(
        document.createTextNode("\n```" + lang + "\n" + code.innerText.replace(/\s+$/, "") + "\n```\n")
      );
    });
    document.body.appendChild(host);
    host.appendChild(clone);
    const out = clone.innerText.trim();
    host.remove();
    return out;
  };
  const responses = document.querySelectorAll("model-response");
  const last = responses[responses.length - 1];
  return {
    n: responses.length,
    // 「停止」按钮在就是还在生成；中文界面的 aria-label 是「停止」，只认 Stop 会把长回答当成品截断
    busy: !!document.querySelector('button[aria-label*="Stop" i], button[aria-label*="停止"]'),
    text: last ? md(last) : "",
  };
}

const inject = (fn) => `(${fn.toString()})()`;

// ---------------- 一次问答 ----------------

async function geminiTab() {
  const targets = await (await fetch(CDP + "/json/list")).json();
  const t = targets.find((x) => x.type === "page" && x.url.startsWith("https://gemini.google.com"));
  if (t) return t;
  const created = await openTab("https://gemini.google.com/app");
  await sleep(1500);
  return created;
}

const editorLen = `(() => { const ed = (${pgEditor.toString()})(); return ed ? ed.innerText.trim().length : -1; })()`;

async function typeAndSend(p, text) {
  // 锁模型会打开选择器弹层；弹层残留时输入会被它吞掉，先按 Esc 关掉
  if (await p.evalJs(`!!document.querySelector(".cdk-overlay-pane")`)) {
    await p.c.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await sleep(300);
  }
  await p.evalJs(`(() => { const ed = (${pgEditor.toString()})(); if (ed) ed.focus(); return !!ed; })()`);
  await p.c.send("Input.insertText", { text });
  let len = await p.evalJs(editorLen);
  if (len === 0) {
    // insertText 被 Quill 吞掉时退回 execCommand
    await p.evalJs(
      `(() => { const ed = (${pgEditor.toString()})(); if (!ed) return false; ed.focus();
        document.execCommand("insertText", false, ${JSON.stringify(text)}); return true; })()`
    );
    len = await p.evalJs(editorLen);
  }
  if (!len || len < 0) throw new Error("没能把文字塞进 Gemini 输入框");

  const how = await p.evalJs(`(() => {
    const ed = (${pgEditor.toString()})();
    if (!ed) return "no-editor";
    ed.focus();
    // 按钮 aria-label 跟着账号语言变：中文界面是「发送」，英文是「Send message」
    const btn = document.querySelector('button[aria-label*="Send" i]') || document.querySelector('button[aria-label*="发送"]') || document.querySelector('button.send-button');
    if (btn && !btn.disabled && btn.offsetParent !== null) { btn.click(); return "clicked"; }
    return btn ? "disabled" : "no-button";
  })()`);
  if (how !== "clicked") {
    for (const type of ["keyDown", "keyUp"]) {
      await p.c.send("Input.dispatchKeyEvent", {
        type,
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
    }
    log("没有可点的发送按钮，改用 Enter 发送");
  }
}

// 网页版偶尔不回话：连续 30 秒没有任何新内容就刷新页面重发，最多重试 3 次。
const STALL_MS = 30_000;
const MAX_RETRIES = 3;

async function sendOnce(p, prompt) {
  // 换新会话，避免把上一轮的上下文带进来
  const stale = await p.evalJs(`!/^https:\\/\\/gemini\\.google\\.com\\/app\\/?$/.test(location.href)`);
  if (stale) {
    await p.c.send("Page.navigate", { url: "https://gemini.google.com/app" });
    await sleep(2500);
    await ready(p);
  }
  await ensureModel(p);

  const before = (await p.evalJs(inject(pgSnapshot))).n;
  await typeAndSend(p, prompt);

  // 确认真的发出去了：输入框清空，或者新回答出现
  const t0 = Date.now();
  for (;;) {
    await sleep(400);
    const s = await p.evalJs(inject(pgSnapshot));
    if (s.n > before || (await p.evalJs(editorLen)) === 0) break;
    if (Date.now() - t0 > 15000) throw new Error("点了发送但 Gemini 没反应");
  }

  let last = "",
    stable = 0,
    lastChange = Date.now();
  const t1 = Date.now();
  for (;;) {
    await sleep(500);
    const s = await p.evalJs(inject(pgSnapshot));
    if (Date.now() - t1 > CFG.timeoutMs) {
      const tail = await p.evalJs(`document.body.innerText.slice(-800)`);
      throw new Error(`等回答超时。页面尾部：\n${tail}`);
    }
    if (s.n <= before || !s.text) {
      if (Date.now() - lastChange > STALL_MS) {
        const err = new Error(`超过 ${STALL_MS / 1000} 秒没有新内容`);
        err.stalled = true;
        throw err;
      }
      continue;
    }
    if (s.text === last && !s.busy) {
      if (++stable >= 2) {
        await deleteChat(p);
        return s.text;
      }
    } else {
      stable = 0;
      if (s.text !== last) lastChange = Date.now();
    }
    last = s.text;
  }
}

async function askOnce(prompt) {
  await ensureChrome();
  const tab = await geminiTab();
  const p = await attach(tab);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await ready(p);
        return await sendOnce(p, prompt);
      } catch (e) {
        if (!e.stalled || attempt >= MAX_RETRIES) throw e;
        log(`${e.message}，刷新页面重发（第 ${attempt + 1}/${MAX_RETRIES} 次）`);
        await p.c.send("Page.navigate", { url: "https://gemini.google.com/app" });
        await sleep(2500);
      }
    }
  } finally {
    p.close();
  }
}

// ---------------- OpenAI 兼容服务 ----------------

// 网页版没有 role 概念：整段对话压成一条 prompt。Gemini 每轮都能看到完整上下文，代价是重复生成。
function flatten(messages = []) {
  const text = (c) =>
    Array.isArray(c) ? c.map((p) => (typeof p === "string" ? p : p.text || "")).join("") : String(c ?? "");
  return messages
    .map((m) => {
      const t = text(m.content);
      if (m.role === "system") return "[system]\n" + t;
      if (m.role === "assistant") return "[assistant]\n" + t;
      return t;
    })
    .join("\n\n");
}

// 严格串行：上一个回答没结束，后面的请求就排在队列里等着。
let queue = Promise.resolve();
let pending = 0;
function enqueue(fn) {
  if (pending > 0) log(`排队中：前面还有 ${pending} 个回答没结束`);
  pending++;
  const run = queue.then(fn, fn);
  queue = run.then(
    () => pending--,
    () => pending--
  );
  return run;
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

const MODELS = [CFG.model];

function startServer() {
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
      res.end(body);
    };

    if (req.method === "GET" && path === "/v1/models") {
      return send(200, {
        object: "list",
        data: MODELS.map((id) => ({ id, object: "model", owned_by: "gemini-web" })),
      });
    }

    if (req.method === "POST" && path === "/v1/chat/completions") {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        return send(400, { error: { message: "请求体不是 JSON: " + e.message } });
      }
      const model = CFG.model; // 请求里带的 model 一律忽略
      const base = {
        id: "chatcmpl-" + Date.now().toString(36),
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
      };

      if (!body.stream) {
        try {
          const answer = await enqueue(() => askOnce(flatten(body.messages)));
          return send(200, {
            ...base,
            choices: [
              { index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          });
        } catch (e) {
          return send(500, { error: { message: String(e.message || e) } });
        }
      }

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const chunk = (delta, finish = null) =>
        res.write(
          "data: " +
            JSON.stringify({
              ...base,
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta, finish_reason: finish }],
            }) +
            "\n\n"
        );
      try {
        const answer = await enqueue(() => askOnce(flatten(body.messages)));
        chunk({ role: "assistant", content: answer });
        chunk({}, "stop");
      } catch (e) {
        res.write("data: " + JSON.stringify({ error: { message: String(e.message || e) } }) + "\n\n");
      }
      res.write("data: [DONE]\n\n");
      return res.end();
    }

    send(404, { error: { message: "只支持 GET /v1/models 和 POST /v1/chat/completions" } });
  });

  server.listen(CFG.servePort, CFG.host, () => {
    log(`OpenAI 兼容接口就绪：http://${CFG.host}:${CFG.servePort}/v1  model=${MODELS.join(",")}`);
  });
}

// ---------------- 入口 ----------------

// 审的是「给人看的文字」，不是代码：代码逻辑不用解释，只看它旁边的话说得对不对。
const REVIEW_PROMPT = `你在审一份文件里「给人看的文字」：注释、提示语、错误信息、界面文案、文档段落。代码逻辑不用解释，也不用评价实现好不好。

挑这几类问题：
1. 废话与自我叙述：说了等于没说的句子，把思考过程写进成品的话。
2. 过度解释：一个意思说三遍、形容词堆叠、提示语比功能本身还长。
3. 语气：自我表扬、居高临下、空喊的形容词。
4. 和事实不符：文字描述的和它旁边的代码、行为对不上。

输出：按「位置 → 问题 → 具体要求改成什么」列出，最多 8 条，从严重到轻。某一类没问题就跳过，不要挨个说没问题。不要写总结，不要夸奖。`;

// PowerShell 重定向出来的文本常是 UTF-16LE（可能带 BOM），按 UTF-8 读会得到满屏乱码。
function readTextFile(file) {
  const buf = fs.readFileSync(file);
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder("utf-16be").decode(buf.subarray(2));
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString("utf8");
  const text = buf.toString("utf8");
  return text.includes("\u0000") ? new TextDecoder("utf-16le").decode(buf) : text;
}

const readStdin = async () => {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
};

try {
  if (flag("login")) {
    await ensureChrome();
    const tab = await geminiTab();
    const p = await attach(tab);
    log("Chrome 已打开 gemini.google.com，请在窗口里登录 Google 账号…");
    await ready(p, { timeout: 600000, interval: 2000 });
    p.close();
    log("已登录，profile 存在 " + PROFILE + "，后续 --ask / --serve 直接复用");
  } else if (flag("serve")) {
    await ensureChrome();
    const tab = await geminiTab();
    const p = await attach(tab);
    // 容器里第一次跑必然还没登录：服务照常起，登录走 noVNC，由请求去报「没登录」
    await ready(p).catch((e) => log(e.message + "；服务照常启动，登录后再发请求即可"));
    p.close();
    startServer();
  } else {
    const file = arg("file", null);
    let prompt = arg("ask", null);
    if (file) {
      const body = readTextFile(file);
      log(`送审 ${file}（${body.length} 字符）`);
      prompt = `${prompt || REVIEW_PROMPT}\n\n文件：${file}\n\`\`\`\n${body}\n\`\`\``;
    } else {
      prompt = prompt ?? (await readStdin()).trim();
    }
    if (!prompt) {
      console.error(
        '用法: node gemini_web.mjs --login | --ask "..." | --file <path> [--ask "..."] | --serve [--port 8095] [--model neon]'
      );
      process.exit(2);
    }
    process.stdout.write((await askOnce(prompt)) + "\n");
  }
} catch (e) {
  console.error("[gemini-web] 失败：" + (e.message || e));
  process.exit(1);
}
