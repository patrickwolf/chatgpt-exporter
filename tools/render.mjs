#!/usr/bin/env node
// Render the archive's saved chats (json/*.json + files/*/_filemap.json) into readable Markdown and HTML.
// Reads only local files, never contacts ChatGPT, so it can be run again whenever the layout improves.
//
//   node tools/render.mjs <archive folder> [--official-export <folder>] [--only <text in file name>] [--self-contained]
//
// Writes markdown/<chat>.md (Obsidian-friendly: frontmatter, your messages as callouts, cards as callouts)
// and html/<chat>.html next to each json/ folder. Shows what a person needs: your messages, the answers,
// images, files and web sources. ChatGPT's internal steps (code runs, searches, file reads) are left out;
// they stay in the JSON.
// Also writes index.html (all projects), and per project index.html + project-info.md/.html (settings,
// instructions, GPTs used, and what lies outside the project folder). --self-contained hard-links the
// GPTs a project uses into projects/<name>/gpts/, so the project folder can be handed on by itself.
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, statSync, linkSync, copyFileSync } from "node:fs";
import { join, basename, dirname, relative, sep } from "node:path";
import { genuiToHtmlMarkdown, genuiToObsidian, GENUI_CSS } from "./genui.mjs";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : null; };
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? !!args.splice(i, 1) : false; };
const exportDir = opt("--official-export"), only = opt("--only"), selfContained = flag("--self-contained");
const root = args[0];
if (!root || !existsSync(root)) { console.error("Usage: node tools/render.mjs <archive folder> [--official-export <folder>] [--only <text>]"); process.exit(1); }

// ── Lookups ──────────────────────────────────────────────────────────────
// Library files: libfile id → file id (from the official export), so Library links can point to the local copy
const library = new Map();
if (exportDir) {
  try {
    for (const f of JSON.parse(readFileSync(join(exportDir, "library_files.json"), "utf8"))) {
      const lib = JSON.stringify(f.id ?? "").match(/libfile_[0-9a-f]+/)?.[0];
      if (lib && f.file_id) library.set(lib, { fileId: f.file_id, name: f.file_name || f.normalized_name || "" });
    }
  } catch (e) { console.warn(`No library list in the official export (${e.message})`); }
}
const readJson = (p, fallback) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return fallback; } };

// shortcut: same lookup as connectorLinks() in server.js; move it to one shared module when the exporter stops rendering
function connectorLinks(convo) {
  const links = new Map(), mapping = convo.mapping || {};
  for (const node of Object.values(mapping)) {
    const atts = (node.message?.metadata?.attachments || []).filter((a) => a.source === "connector" && a.id);
    if (!atts.length) continue;
    let p = node.parent;
    for (let step = 0; p && step < 6; step++, p = mapping[p]?.parent) {
      const m = mapping[p]?.message, t = m?.content?.text;
      if (m?.author?.role !== "assistant" || !t?.startsWith("{")) continue;
      let call; try { call = JSON.parse(t); } catch { break; }
      const a = call.args || {}, path = call.path || "";
      const url = a.url || (/Google Drive/.test(path) && a.id ? `https://drive.google.com/open?id=${a.id}` : null)
        || (/Gmail/.test(path) && a.message_id ? `https://mail.google.com/mail/u/0/#all/${a.message_id}` : null);
      if (url) for (const att of atts) if (!links.has(att.id)) links.set(att.id, url);
      break;
    }
  }
  return links;
}

// The conversation as shown in ChatGPT: the branch that ends at current_node (edited/regenerated
// branches are left out); without current_node, every message in tree order
function visibleNodes(convo) {
  const mapping = convo.mapping || {};
  if (convo.current_node && mapping[convo.current_node]) {
    const path = [];
    for (let id = convo.current_node; id && mapping[id]; id = mapping[id].parent) path.push(mapping[id]);
    return path.reverse();
  }
  const out = [], queue = [Object.keys(mapping).find((k) => mapping[k].parent == null)].filter(Boolean);
  while (queue.length) { const n = mapping[queue.shift()]; if (n) { out.push(n); queue.push(...(n.children || [])); } }
  return out;
}

const cleanUrl = (u) => u.replace(/[?&]utm_source=chatgpt\.com$/, "");
const mdUrl = (p) => /[\s()<>]/.test(p) ? `<${p}>` : p;
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return "link"; } };

// Answer text: citation markers become small source links, Library and sandbox links point to local copies
function answerText(msg, fileMap, byName) {
  let text = (msg.content?.parts || []).filter((p) => typeof p === "string").join("\n");
  const refs = [...(msg.metadata?.content_references || [])].filter((r) => r.matched_text?.trim()) // some markers are a single space: never replace those
    .sort((a, b) => b.matched_text.length - a.matched_text.length);
  const sources = new Map();
  for (const r of msg.metadata?.content_references || []) {
    for (const it of [...(r.items || []), ...(r.sources || [])]) if (it?.url) sources.set(cleanUrl(it.url), it.title || host(it.url));
  }
  for (const r of refs) {
    let rep = "";
    if (r.type === "grouped_webpages" && r.items?.[0]?.url) {
      const it = r.items[0];
      rep = ` ([${(it.attribution || host(it.url)).replace(/[[\]]/g, "")}](${mdUrl(cleanUrl(it.url))}))`;
    } else if (r.type === "entity") rep = r.name || r.alt || "";
    text = text.split(r.matched_text).join(rep);
  }
  text = text.replace(/\ue200[^\ue201]*\ue201/g, "").replace(/\u3010[^\u3011]*\u3011/g, "");
  // Library links: empty link text gets the file name; saved files point to the local copy
  text = text.replace(/\[([^\]]*)\]\((https:\/\/chatgpt\.com\/library\?file_id=(libfile_[0-9a-f]+)[^)\s]*)\)/g, (all, label, url, lib) => {
    const f = library.get(lib), p = f && typeof fileMap[f.fileId] === "string" ? fileMap[f.fileId] : null;
    return `[${label || f?.name || "Library file"}](${p ? mdUrl(p) : url})`;
  });
  // Code-run files: the copy saved for this exact path, else a saved file with the same name
  text = text.replace(/\((sandbox:\/(?:[^()\n]|\([^()\n]*\))+)\)/g, (m, path) => {
    const p = typeof fileMap[path] === "string" ? fileMap[path] : byName.get(basename(path));
    return p ? `(${mdUrl(p)})` : m;
  });
  return { text: text.trim(), sources };
}

// ── One chat → list of messages a person reads ────────────────────────────
function messagesOf(convo, fileMap) {
  const links = connectorLinks(convo);
  const byName = new Map(Object.values(fileMap).filter((p) => typeof p === "string").map((p) => [basename(p), p]));
  const imageOf = (part) => {
    const m = part?.content_type === "image_asset_pointer" && part.asset_pointer?.match(/^(?:file-service|sediment):\/\/(.+)$/);
    return m && typeof fileMap[m[1]] === "string" ? fileMap[m[1]] : null;
  };
  // local copy if saved, plus the original in Drive/Gmail when ChatGPT fetched it from there
  const fileOf = (att) => {
    const local = typeof fileMap[att.id] === "string" ? fileMap[att.id] : null, url = links.get(att.id) || null;
    return { name: att.name || "file", href: local || url, url, where: url ? (url.includes("mail.google") ? "Gmail" : "Google Drive") : null };
  };
  const out = [];
  let pending = { images: [], files: [] }; // made or used by internal steps, shown with the next answer
  const flushPending = () => {
    if (!pending.images.length && !pending.files.length) return;
    const last = out[out.length - 1];
    if (last?.role === "assistant") { last.images.push(...pending.images); last.files.push(...pending.files); }
    else out.push({ role: "assistant", text: "", images: pending.images, files: pending.files, sources: new Map() });
    pending = { images: [], files: [] };
  };
  for (const node of visibleNodes(convo)) {
    const msg = node.message;
    if (!msg?.content) continue;
    const role = msg.author?.role, ct = msg.content.content_type;
    if (role === "system" || ct === "user_editable_context") continue;
    // internal: tool results, and assistant messages that are not text for you (thoughts, code
    // sent to python or another tool via recipient)
    if (role === "tool" || (role === "assistant" && (ct !== "text" || (msg.recipient && msg.recipient !== "all")))) {
      for (const part of msg.content.parts || []) { const img = imageOf(part); if (img) pending.images.push(img); }
      for (const att of msg.metadata?.attachments || []) { const f = fileOf(att); if (f.href && !pending.files.some((x) => x.href === f.href)) pending.files.push(f); }
      continue;
    }
    if (msg.metadata?.is_visually_hidden_from_conversation) continue;
    if (role === "user") {
      flushPending();
      const text = (msg.content.parts || []).filter((p) => typeof p === "string").join("\n").trim();
      const images = (msg.content.parts || []).map(imageOf).filter(Boolean);
      const files = (msg.metadata?.attachments || []).map(fileOf).filter((f) => !images.includes(f.href));
      if (text || images.length || files.length) out.push({ role, text, images, files, sources: new Map() });
    } else if (role === "assistant") {
      const { text, sources } = answerText(msg, fileMap, byName);
      if (!text) continue;
      const files = pending.files, images = pending.images; pending = { images: [], files: [] };
      out.push({ role, text, images, files, sources, model: msg.metadata?.model_slug });
    }
  }
  flushPending();
  return out;
}

const fileLine = (f) => !f.href ? `📎 ${f.name} *(not saved)*`
  : `📎 [${f.name}](${mdUrl(f.href)})${f.url ? (f.href === f.url ? ` *(${f.where})*` : ` · [${f.where}](${mdUrl(f.url)})`) : ""}`;
const iso = (t) => typeof t === "number" ? new Date(t * 1000).toISOString() : t || "";
const yamlStr = (s) => JSON.stringify(String(s ?? ""));

// ── Markdown for Obsidian ─────────────────────────────────────────────────
function toMarkdown(convo, msgs, project) {
  const title = convo.title || "Untitled";
  const id = convo.conversation_id || convo.id;
  const fm = ["---", `title: ${yamlStr(title)}`, `aliases: [${yamlStr(title)}]`, "provider: chatgpt", `conversation_id: ${id}`,
    `create_time: ${iso(convo.create_time)}`, `update_time: ${iso(convo.update_time)}`, `url: https://chatgpt.com/c/${id}`]
    .concat(project ? [`project: ${yamlStr(project)}`] : [], convo.is_archived ? ["archived: true"] : [], convo._savedFromOfficialExport ? ["source: official-export"] : [], ["---", ""]);
  const body = [`# ${title}`, ""];
  for (const m of msgs) {
    const extras = [...m.images.map((p) => `![](${mdUrl(p)})`), ...m.files.map(fileLine)];
    if (m.role === "user") {
      const lines = [...(m.text ? m.text.split("\n") : []), ...(m.text && extras.length ? [""] : []), ...extras];
      body.push("> [!question] You", ...lines.map((l) => `> ${l}`), "");
    } else {
      if (m.text) body.push(genuiToObsidian(m.text).trim(), "");
      if (extras.length) body.push(...extras, "");
      if (m.sources.size) body.push("**Sources**", ...[...m.sources].map(([u, t]) => `- [${t.replace(/[[\]]/g, "")}](${mdUrl(u)})`), "");
      body.push("---", "");
    }
  }
  return fm.join("\n") + body.join("\n").replace(/\n{3,}/g, "\n\n");
}

// ── Light/dark theme: follows the system until you pick one; the choice is shared by all pages ──
const THEME_CSS = `
html.dark body{background:#212121;color:#ececec} html.dark nav{background:#171717;border-color:#2f2f2f}
html.dark nav .item,html.dark .item{color:#d6d6d6} html.dark nav .item:hover,html.dark .item:hover,html.dark summary:hover{background:#2a2a2a} html.dark nav .item.active,html.dark .item.on{background:#333}
html.dark header{border-color:#2f2f2f} html.dark header .date,html.dark .where{color:#9a9a9a} html.dark .bubble{background:#303030}
html.dark .md a,html.dark a{color:#5fd3b0} html.dark .md code{background:#2f2f2f} html.dark .md pre{background:#0d0d0d} html.dark .md th{background:#2a2a2a}
html.dark .md th,html.dark .md td{border-color:#3a3a3a} html.dark .md blockquote{border-color:#444;color:#bbb} html.dark .md hr,html.dark .md h2{border-color:#333}
html.dark .file{background:#2a2a2a;border-color:#3a3a3a;color:#ececec} html.dark .sources summary{color:#9a9a9a} html.dark input{background:#2a2a2a;border-color:#3a3a3a;color:#ececec}
html.dark .g-card{background:#2a2a2a;border-color:#3a3a3a} html.dark .g-box.g-bg{background:#333} html.dark .g-caption,html.dark .c-muted,html.dark .c-secondary{color:#a0a0a0}
html.dark .g-badge{background:#3a3a3a;color:#ddd} html.dark .g-divider{border-color:#3a3a3a} html.dark .g-button{border-color:#555;color:#ddd}
html.dark .g-badge.c-success{background:#123d31;color:#6fe0bd} html.dark .g-badge.c-danger,html.dark .g-badge.c-error{background:#4a1d1d;color:#ff9b9b}
html.dark .g-badge.c-warning{background:#4a3a12;color:#f5c66b} html.dark .g-badge.c-info,html.dark .g-badge.c-primary{background:#1c2f4f;color:#9cc2ff}
html.dark .g-svg svg{background:#f5f5f5;border-radius:8px} html.dark img{opacity:.95}
.theme-btn{position:fixed;top:10px;right:14px;z-index:9;border:1px solid #d0d0d0;background:#fff;color:#333;border-radius:999px;padding:3px 10px;font-size:12px;cursor:pointer}
html.dark .theme-btn{background:#2a2a2a;border-color:#444;color:#ddd} .framed .theme-btn{display:none}`;
const THEME_HEAD = `<script>(function () {
  var mem = null;
  function get() { try { return localStorage.getItem('theme') || mem || 'auto'; } catch (e) { return mem || 'auto'; } }
  function set(t) { mem = t; try { localStorage.setItem('theme', t); } catch (e) {} }
  function apply() { var t = get();
    var dark = t === 'dark' || (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.classList.toggle('dark', dark);
    var b = document.querySelector('.theme-btn'); if (b) b.textContent = { auto: '◐ Auto', light: '☀ Light', dark: '☾ Dark' }[t]; }
  // an index page passes the choice to the page it shows
  function tell() { var f = document.querySelector('iframe'); if (f && f.contentWindow) f.contentWindow.postMessage({ theme: get() }, '*'); }
  window.cycleTheme = function () { set({ auto: 'light', light: 'dark', dark: 'auto' }[get()]); apply(); tell(); };
  addEventListener('message', function (e) { if (e.data && e.data.theme) { set(e.data.theme); apply(); } });
  addEventListener('DOMContentLoaded', function () { apply(); var f = document.querySelector('iframe'); if (f) f.addEventListener('load', tell); });
  apply(); addEventListener('storage', apply);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', apply);
})();</script>`;
const THEME_BTN = `<button class="theme-btn" onclick="cycleTheme()" title="Light, dark, or follow the system">◐ Auto</button>`;

// ── HTML ──────────────────────────────────────────────────────────────────
const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const isImg = (p) => /\.(png|jpe?g|gif|webp|svg)$/i.test(p);
function toHtml(convo, msgs, sidebar, assetsRel, homeLabel) {
  const title = convo.title || "Untitled";
  const date = convo.create_time ? iso(convo.create_time).replace("T", " ").slice(0, 16) + " UTC" : "";
  const filesHtml = (fs) => fs.length ? `<div class="files">${fs.map((f) => f.href
    ? `<span class="file"><a href="${esc(f.href)}" target="_blank">📎 ${esc(f.name)}</a>${f.url ? (f.href === f.url ? ` <span class="where">${f.where}</span>` : ` <a class="where" href="${esc(f.url)}" target="_blank">${f.where} ↗</a>`) : ""}</span>`
    : `<span class="file missing">📎 ${esc(f.name)} <span class="where">not saved</span></span>`).join("")}</div>` : "";
  const imagesHtml = (ps) => ps.length ? `<div class="images">${ps.map((p) => `<a href="${esc(p)}" target="_blank"><img src="${esc(p)}" loading="lazy" alt=""></a>`).join("")}</div>` : "";
  const body = msgs.map((m) => {
    if (m.role === "user") {
      return `<div class="msg user"><div class="bubble">${esc(m.text).replace(/\n/g, "<br>")}${imagesHtml(m.images)}${filesHtml(m.files)}</div></div>`;
    }
    const sources = m.sources.size ? `<details class="sources"><summary>Sources (${m.sources.size})</summary><ul>${[...m.sources].map(([u, t]) =>
      `<li><a href="${esc(u)}" target="_blank">${esc(t)}</a> <span class="where">${esc(host(u))}</span></li>`).join("")}</ul></details>` : "";
    return `<div class="msg assistant"><div class="md" data-md="${b64(genuiToHtmlMarkdown(m.text))}"></div>${imagesHtml(m.images)}${filesHtml(m.files)}${sources}</div>`;
  }).join("\n");
  const side = `<a class="item home" href="../index.html" target="_top">← ${esc(homeLabel)}</a>` + sidebar.map((c) => `<a class="${c.active ? "item active" : "item"}" href="${esc(encodeURIComponent(c.fname))}.html" title="${esc(c.title)}">${esc(c.title)}</a>`).join("");
  return `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
*{box-sizing:border-box} body{margin:0;display:flex;font-family:-apple-system,"Segoe UI",Roboto,sans-serif;font-size:15.5px;line-height:1.6;color:#0d0d0d;background:#fff}
nav{width:270px;min-width:270px;height:100vh;position:sticky;top:0;overflow-y:auto;background:#f9f9f9;border-right:1px solid #e5e5e5;padding:12px 8px}
nav .item{display:block;padding:7px 10px;border-radius:8px;font-size:13px;color:#0d0d0d;text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
nav .item:hover{background:#ececec} nav .item.home{color:#6b6b6b;margin-bottom:6px} nav .item.active{background:#e3e3e3;font-weight:600}
main{flex:1;min-width:0} header,.chat{max-width:780px;margin:0 auto;padding:0 24px} header{padding-top:32px;padding-bottom:12px;border-bottom:1px solid #eee}
header h1{font-size:22px;margin:0} header .date{color:#6b6b6b;font-size:13px;margin-top:4px}
.chat{padding-top:24px;padding-bottom:80px} .msg{margin:0 0 28px}
.msg.user{display:flex;justify-content:flex-end} .bubble{background:#f2f2f2;border-radius:18px;padding:10px 16px;max-width:85%;white-space:normal;word-break:break-word}
.md h1,.md h2,.md h3{line-height:1.3;margin:22px 0 8px} .md h1{font-size:21px} .md h2{font-size:19px} .md h3{font-size:17px}
.md p{margin:8px 0} .md ul,.md ol{padding-left:24px} .md a{color:#1a7f64}
.md code{background:#f0f0f0;border-radius:4px;padding:1px 5px;font-size:14px} .md pre{background:#0d0d0d;color:#f2f2f2;padding:14px;border-radius:10px;overflow-x:auto} .md pre code{background:none;padding:0;color:inherit}
.md table{border-collapse:collapse;margin:12px 0;display:block;overflow-x:auto} .md th,.md td{border:1px solid #e5e5e5;padding:6px 10px;text-align:left} .md th{background:#f7f7f7}
.md blockquote{border-left:3px solid #ddd;margin:8px 0;padding-left:12px;color:#555} .md hr{border:none;border-top:1px solid #eee;margin:20px 0}
.images img{max-width:100%;max-height:520px;border-radius:10px;margin:6px 0;display:block} .bubble .images img{max-width:280px}
.files{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px} .file{display:inline-flex;gap:6px;align-items:center;border:1px solid #e5e5e5;background:#fafafa;border-radius:8px;padding:5px 10px;font-size:13px;color:#0d0d0d;text-decoration:none;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.file a{color:inherit;text-decoration:none} .file a.where:hover{text-decoration:underline} .file.missing{color:#888} .where{color:#888;font-size:12px}
.sources{margin-top:8px;font-size:13px} .sources summary{cursor:pointer;color:#6b6b6b} .sources ul{margin:6px 0;padding-left:20px}
@media (max-width:800px){nav{display:none}} .framed nav{display:none}
${GENUI_CSS}
.g-svg svg{max-width:100%;height:auto}
${THEME_CSS}
</style>${THEME_HEAD}</head><body>${THEME_BTN}
<nav>${side}</nav>
<main><header><h1>${esc(title)}</h1>${date ? `<div class="date">${date}</div>` : ""}</header>
<div class="chat">${body}</div></main>
<script src="${assetsRel}/marked.min.js"></script>
<script>
if (!window.marked) document.write('<script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"><\\/script>');
</script>
<script>
if (window.top !== window) document.documentElement.classList.add('framed'); // inside an index page, which has its own list
document.querySelectorAll('.md').forEach(function (el) {
  var text = new TextDecoder().decode(Uint8Array.from(atob(el.dataset.md), function (c) { return c.charCodeAt(0); }));
  try { el.innerHTML = marked.parse(text, { breaks: true }); } catch (e) { el.textContent = text; }
});
var a = document.querySelector('nav .active'); if (a) a.parentNode.scrollTop = a.offsetTop - a.parentNode.clientHeight / 2;
</script>
</body></html>`;
}

// ── Project info and index pages ──────────────────────────────────────────
// A Markdown page shown as HTML (project info, GPT info), with the same look as the chats
function mdPage(title, md, assetsRel) {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;font-family:-apple-system,"Segoe UI",Roboto,sans-serif;font-size:15.5px;line-height:1.6;color:#0d0d0d}
.md{max-width:820px;margin:0 auto;padding:28px 24px 80px} .md a{color:#1a7f64} .md h1{font-size:24px} .md h2{font-size:19px;margin-top:28px;border-bottom:1px solid #eee;padding-bottom:4px}
.md code{background:#f0f0f0;border-radius:4px;padding:1px 5px;font-size:14px} .md pre{background:#f6f6f6;padding:12px;border-radius:8px;white-space:pre-wrap}
.md table{border-collapse:collapse} .md th,.md td{border:1px solid #e5e5e5;padding:5px 9px;text-align:left} .md blockquote{border-left:3px solid #ddd;margin:8px 0;padding-left:12px;color:#555}${THEME_CSS}</style>${THEME_HEAD}
<script>if (window.top !== window) document.documentElement.classList.add('framed');</script></head>
<body>${THEME_BTN}<div class="md" data-md="${b64(md)}"></div>
<script src="${assetsRel}/marked.min.js"></script>
<script>if (!window.marked) document.write('<script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"><\\/script>');</script>
<script>var el = document.querySelector('.md'), t = new TextDecoder().decode(Uint8Array.from(atob(el.dataset.md), function (c) { return c.charCodeAt(0); }));
try { el.innerHTML = marked.parse(t); } catch (e) { el.textContent = t; }
document.querySelectorAll('.md a[href$="index.html"]').forEach(function (a) { a.target = '_top'; });</script>
</body></html>`;
}

// Viewer: a list on the left, the chosen page on the right. groups = [{ name, items: [{ title, href, meta }] }]
function indexPage(title, groups, start) {
  const link = (i) => `<a class="${i.meta ? "item meta" : "item"}" href="${esc(enc(i.href))}" target="view">${esc(i.title)}</a>`;
  const list = groups.map((g) => !g.name ? g.items.map(link).join("") : `<details${groups.length === 1 ? " open" : ""}><summary>${esc(g.name)} <span class="n">${g.items.filter((i) => !i.meta).length}</span></summary>` +
    g.items.map(link).join("") + `</details>`).join("");
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>*{box-sizing:border-box} body{margin:0;display:flex;height:100vh;font-family:-apple-system,"Segoe UI",Roboto,sans-serif;color:#0d0d0d}
nav{width:300px;min-width:300px;overflow-y:auto;background:#f9f9f9;border-right:1px solid #e5e5e5;padding:10px 8px}
h1{font-size:16px;margin:4px 8px 10px} input{width:100%;padding:7px 10px;border:1px solid #ddd;border-radius:8px;margin-bottom:8px;font-size:13px}
summary{cursor:pointer;padding:6px 8px;font-weight:600;font-size:14px;border-radius:8px} summary:hover{background:#ececec} .n{color:#999;font-weight:400;font-size:12px}
.item{display:block;padding:5px 10px 5px 22px;border-radius:8px;font-size:13px;color:#0d0d0d;text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.item:hover{background:#ececec} .item.on{background:#e3e3e3;font-weight:600} .item.meta{color:#6b6b6b;font-style:italic}
iframe{flex:1;border:none;height:100vh} html.dark iframe{background:#212121}${THEME_CSS}</style>${THEME_HEAD}</head>
<body>${THEME_BTN}<nav><h1>${esc(title)}</h1><input placeholder="Search titles…" oninput="filter(this.value)">${list}</nav>
<iframe name="view" src="${esc(start ? enc(start) : "about:blank")}"></iframe>
<script>
document.querySelectorAll('.item').forEach(function (a) { a.onclick = function () { document.querySelectorAll('.item.on').forEach(function (x) { x.classList.remove('on'); }); a.classList.add('on'); }; });
function filter(q) { q = q.toLowerCase(); document.querySelectorAll('details').forEach(function (d) {
  var any = false; d.querySelectorAll('.item').forEach(function (a) { var ok = !q || a.textContent.toLowerCase().indexOf(q) >= 0; a.style.display = ok ? '' : 'none'; any = any || ok; });
  d.style.display = any ? '' : 'none'; if (q) d.open = any; }); }
</script></body></html>`;
}

const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const enc = (p) => p.split("/").map(encodeURIComponent).join("/");
// link to a local path (encoded) or a web address (as is)
const mdLink = (label, href) => `[${label.replace(/[[\]]/g, "")}](${/^https?:/.test(href) ? mdUrl(href) : enc(href)})`;
// project-info.md: settings, instructions, knowledge files, GPTs used, and everything the chats rely on outside the project folder
function projectInfo(dir, name, stats, gpts, gptHref) {
  const proj = readJson(join(dir, "project.json"), {}), g = proj.gizmo || {};
  const resources = existsSync(join(dir, "resources")) ? readdirSync(join(dir, "resources")).filter((f) => !f.startsWith(".")).sort() : [];
  const used = [...stats.gpts].sort((a, b) => b[1].size - a[1].size);
  const drive = stats.links, lib = stats.library;
  const outside = (selfContained ? 0 : used.length) + drive.size + lib.size;
  const L = [`# ${g.display?.name || name}`, ""];
  if (g.display?.description) L.push(g.display.description, "");
  L.push(`- **Chats saved:** ${stats.chats}`);
  if (g.created_at) L.push(`- **Created:** ${String(g.created_at).slice(0, 10)}`);
  if (g.memory_scope) L.push(`- **Memory:** ${/project/.test(g.memory_scope) ? "project only (chats here only see other chats of this project)" : "shared (chats here could also use what ChatGPT remembered from your other chats)"}`);
  L.push(`- **Self-contained:** ${outside ? `no, ${plural(outside, "thing")} outside this folder (see below)` : "yes, everything that was saved is in this folder"}`);
  if (proj.gizmoId) L.push(`- **Open in ChatGPT:** https://chatgpt.com/g/${g.short_url || proj.gizmoId}/project`);
  L.push("", "## Instructions", "", g.instructions ? g.instructions.split("\n").map((l) => `> ${l}`).join("\n") : "*None.*", "");
  L.push("## Project files", "", resources.length ? resources.map((f) => `- ${mdLink(f, `resources/${f}`)}`).join("\n") : "*None.*", "");
  L.push("## GPTs used", "");
  if (!used.length) L.push("*No custom GPT answered in this project's chats.*", "");
  for (const [id, chats] of used) {
    const gpt = gpts.get(id.slice(0, 8));
    L.push(`### ${gpt ? mdLink(gpt.name, gptHref(gpt)) : `${id} *(not one of your GPTs, not saved)*`}`, "",
      `Used in ${plural(chats.size, "chat")}: ${[...chats].sort().map(([f, t]) => mdLink(t, `html/${f}.html`)).join(", ")}`, "");
  }
  L.push("## Outside this project folder", "");
  if (!outside) L.push("*Nothing. You can hand on this folder as it is.*", "");
  if (used.length && !selfContained) L.push(`- **${plural(used.length, "custom GPT")}** (see above), in the archive's gpts/ folder. Render with --self-contained to put them in this folder.`);
  if (drive.size) L.push(`- **${plural(drive.size, "Google Drive/Gmail file")}**, linked and not downloaded; opening them needs access to that account:`, "",
    ...[...drive].map(([url, c]) => `  - ${mdLink(c.name, url)} (${c.where}) in ${mdLink(c.title, `html/${c.fname}.html`)}`));
  if (lib.size) L.push(`- **${plural(lib.size, "ChatGPT Library file")}**, not in the official export; opening them needs the ChatGPT account:`, "",
    ...[...lib].map(([url, c]) => `  - ${mdLink(c.name, url)} in ${mdLink(c.title, `html/${c.fname}.html`)}`));
  // Not saved anywhere: ChatGPT no longer has them and they are not in the official export
  const missing = new Map();
  for (const m of stats.missing) {
    if (!missing.has(m.fname)) missing.set(m.fname, { title: m.title, names: new Set() });
    missing.get(m.fname).names.add(basename(m.name.trim()));
  }
  if (missing.size) {
    const n = [...missing.values()].reduce((k, c) => k + c.names.size, 0);
    L.push("", "## Files that could not be saved", "", `${plural(n, "file")} in ${plural(missing.size, "chat")}: ChatGPT no longer has them, and they are not in the official export.`, "",
      ...[...missing].map(([f, c]) => `- ${mdLink(c.title, `html/${f}.html`)}: ${[...c.names].join(", ")}`));
  }
  return L.join("\n").replace(/\n{3,}/g, "\n\n") + "\n";
}

// ── Run over the archive ──────────────────────────────────────────────────
const writeIfChanged = (p, s) => {
  try { if (readFileSync(p, "utf8") === s) return false; } catch {}
  mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s, "utf8"); return true;
};
// Hard link (no extra disk space; same drive only), falling back to a copy
function linkInto(src, dest) {
  if (statSync(src).isDirectory()) { for (const n of readdirSync(src)) linkInto(join(src, n), join(dest, n)); return; }
  if (existsSync(dest)) { if (statSync(dest).ino === statSync(src).ino) return; copyFileSync(src, dest); return; }
  mkdirSync(dirname(dest), { recursive: true });
  try { linkSync(src, dest); } catch { copyFileSync(src, dest); }
}
// A copy of the Markdown viewer the HTML pages use, so they also work offline
const assetsDir = join(root, "_assets");
if (!existsSync(join(assetsDir, "marked.min.js"))) {
  try {
    const r = await fetch("https://cdn.jsdelivr.net/npm/marked@15/marked.min.js");
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    mkdirSync(assetsDir, { recursive: true }); writeFileSync(join(assetsDir, "marked.min.js"), await r.text());
  } catch (e) { console.warn(`Could not save marked.min.js (${e.message}); pages will load it online`); }
}

// Saved GPTs: gpts/<name>_g-xxxxxx.json; chats name the full id, the folder its first 6 characters
const gpts = new Map();
const gptDir = join(root, "gpts");
if (existsSync(gptDir)) for (const f of readdirSync(gptDir).filter((n) => n.endsWith(".json"))) {
  const d = readJson(join(gptDir, f), {}), id = d.gizmo?.id || "", base = f.slice(0, -5);
  if (!id) continue;
  if (existsSync(join(gptDir, base + ".md"))) writeIfChanged(join(gptDir, base + ".html"), mdPage(d.gizmo.display?.name || base, readFileSync(join(gptDir, base + ".md"), "utf8"), "../_assets"));
  gpts.set(id.slice(0, 8), { id, name: d.gizmo.display?.name || base, base });
}

const jsonDirs = [];
(function find(d) {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith("_") || e.name === "files" || e.name === "gpts") continue;
    if (e.name === "json") jsonDirs.push(join(d, e.name)); else find(join(d, e.name));
  }
})(root);
if (existsSync(join(root, "json"))) jsonDirs.includes(join(root, "json")) || jsonDirs.push(join(root, "json"));

let rendered = 0, changed = 0, failed = 0;
const groups = [], overview = [], archived = [];
for (const dir of jsonDirs.sort()) {
  const base = dirname(dir);
  const project = relative(root, base).split(sep)[0] === "projects" ? basename(base) : null;
  const names = readdirSync(dir).filter((n) => n.endsWith(".json")).sort().reverse();
  const chats = names.map((n) => ({ fname: n.slice(0, -5), title: null }));
  const stats = { chats: 0, gpts: new Map(), links: new Map(), library: new Map(), missing: [] };
  // Project folders get their own copy of the viewer script, so they work when handed on alone
  const localAssets = join(base, "_assets");
  if (project && existsSync(join(assetsDir, "marked.min.js"))) linkInto(join(assetsDir, "marked.min.js"), join(localAssets, "marked.min.js"));
  const assetsRel = relative(join(base, "html"), project ? localAssets : assetsDir).split(sep).join("/");
  const loaded = new Map(); // all titles first, for the chat list in every page
  for (const c of chats) {
    const convo = readJson(join(dir, c.fname + ".json"), null);
    if (convo?.mapping) { c.title = (convo.is_archived ? "🗄 " : "") + (convo.title || c.fname); c.archived = !!convo.is_archived; loaded.set(c.fname, convo); }
  }
  const sidebarAll = chats.filter((c) => c.title);
  for (const c of sidebarAll) {
    const convo = loaded.get(c.fname);
    if (only && !c.fname.includes(only)) continue;
    try {
      const fileMap = readJson(join(base, "files", c.fname, "_filemap.json"), {});
      const msgs = messagesOf(convo, fileMap);
      stats.chats++;
      for (const node of Object.values(convo.mapping)) {
        const gid = node.message?.metadata?.gizmo_id;
        if (gid && !gid.startsWith("g-p-") && node.message.author?.role === "assistant") {
          if (!stats.gpts.has(gid)) stats.gpts.set(gid, new Map());
          stats.gpts.get(gid).set(c.fname, c.title);
        }
      }
      for (const m of msgs) for (const [, label, url] of m.text.matchAll(/\[([^\]]*)\]\((https:\/\/chatgpt\.com\/library\?[^)\s]*)\)/g))
        stats.library.set(url, { name: label || "Library file", title: c.title, fname: c.fname });
      for (const m of msgs) for (const f of m.files) {
        if (f.url && f.href === f.url) stats.links.set(f.url, { name: f.name, where: f.where, title: c.title, fname: c.fname });
        else if (!f.href) stats.missing.push({ name: f.name, title: c.title, fname: c.fname });
      }
      const md = toMarkdown(convo, msgs, project);
      const html = toHtml(convo, msgs, sidebarAll.map((x) => ({ ...x, active: x.fname === c.fname })), assetsRel, project || "All chats");
      changed += writeIfChanged(join(base, "markdown", c.fname + ".md"), md) + writeIfChanged(join(base, "html", c.fname + ".html"), html) > 0;
      rendered++;
    } catch (e) { failed++; console.warn(`FAILED ${c.fname}: ${e.message}`); }
    loaded.delete(c.fname);
  }
  const items = sidebarAll.map((c) => ({ title: c.title, href: `html/${c.fname}.html` }));
  const prefix = relative(root, base).split(sep).join("/");
  for (const c of sidebarAll) if (c.archived) archived.push({ title: c.title, href: prefix ? `${prefix}/html/${c.fname}.html` : `html/${c.fname}.html` });
  if (only) continue; // index and project pages need every chat
  if (!project) { groups.push({ name: "Chats without a project", prefix: relative(root, base).split(sep).join("/"), items }); continue; }
  // GPTs this project uses: linked from the archive, or hard-linked into the project folder
  if (selfContained) for (const id of stats.gpts.keys()) {
    const g = gpts.get(id.slice(0, 8));
    if (!g) continue;
    for (const ext of [".json", ".md", ".html", ""]) if (existsSync(join(gptDir, g.base + ext))) linkInto(join(gptDir, g.base + ext), join(base, "gpts", g.base + ext));
  }
  const gptHref = (g) => (selfContained ? `gpts/${g.base}.html` : `${relative(base, gptDir).split(sep).join("/")}/${g.base}.html`);
  const info = projectInfo(base, project, stats, gpts, gptHref);
  overview.push(`| ${mdLink(project, `${relative(root, base).split(sep).join("/")}/index.html`)} | ${stats.chats} | ${info.match(/\*\*Self-contained:\*\* (yes|no)/)[1]} | ${stats.gpts.size || ""} | ${stats.links.size || ""} | ${stats.library.size || ""} | ${new Set(stats.missing.map((m) => m.fname + m.name)).size || ""} |`);
  writeIfChanged(join(base, "project-info.md"), info);
  writeIfChanged(join(base, "project-info.html"), mdPage(project, info, "_assets"));
  const projItems = [{ title: "📋 Project info", href: "project-info.html", meta: true }, ...items];
  writeIfChanged(join(base, "index.html"), indexPage(project, [{ name: project, items: projItems }], "project-info.html"));
  groups.push({ name: project, prefix: relative(root, base).split(sep).join("/"), items: projItems });
}
if (!only) {
  const all = groups.sort((a, b) => (a.prefix === "") - (b.prefix === "") || a.name.localeCompare(b.name))
    .map((g) => ({ name: g.name, items: g.items.map((i) => ({ ...i, href: g.prefix ? `${g.prefix}/${i.href}` : i.href })) }));
  if (archived.length) all.push({ name: "Archived chats", items: archived });
  if (gpts.size) all.push({ name: "Custom GPTs", items: [...gpts.values()].sort((a, b) => a.name.localeCompare(b.name)).map((g) => ({ title: g.name, href: `gpts/${g.base}.html` })) });
  const rootChats = groups.find((g) => g.prefix === "")?.items.length || 0;
  writeIfChanged(join(root, "overview.html"), mdPage("Overview", [`# ChatGPT Archive`, "",
    `${plural(overview.length, "project")}, ${plural(rootChats, "chat")} without a project, ${plural(gpts.size, "custom GPT")}. Each project folder has its own index.html.`, "",
    "| Project | Chats | Self-contained | GPTs | Drive/Gmail links | Library links | Files not saved |", "|---|---:|---|---:|---:|---:|---:|", ...overview].join("\n"), "_assets"));
  writeIfChanged(join(root, "index.html"), indexPage("ChatGPT Archive", [{ name: null, items: [{ title: "📋 Overview", href: "overview.html", meta: true }] }, ...all], "overview.html"));
}
console.log(`Rendered ${rendered} chats (${changed} changed, ${failed} failed) from ${jsonDirs.length} folders${only ? "" : "; index.html and project pages written"}${selfContained ? "; GPTs linked into their projects" : ""}`);
