#!/usr/bin/env node
// Render the archive's saved chats (json/*.json + files/*/_filemap.json) into readable Markdown and HTML.
// Reads only local files, never contacts ChatGPT, so it can be run again whenever the layout improves.
//
//   node tools/render.mjs <archive folder> [--official-export <folder>] [--only <text in file name>]
//
// Writes markdown/<chat>.md (Obsidian-friendly: frontmatter, your messages as callouts, cards as callouts)
// and html/<chat>.html next to each json/ folder. Shows what a person needs: your messages, the answers,
// images, files and web sources. ChatGPT's internal steps (code runs, searches, file reads) are left out;
// they stay in the JSON.
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { join, basename, dirname, relative, sep } from "node:path";
import { genuiToHtmlMarkdown, genuiToObsidian, GENUI_CSS } from "./genui.mjs";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : null; };
const exportDir = opt("--official-export"), only = opt("--only");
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
  text = text.replace(/\(sandbox:\/mnt\/data\/([^)]+)\)/g, (m, name) => byName.get(basename(name)) ? `(${mdUrl(byName.get(basename(name)))})` : m);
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
  const fileOf = (att) => ({ name: att.name || "file", href: links.get(att.id) || (typeof fileMap[att.id] === "string" ? fileMap[att.id] : null),
    where: links.has(att.id) ? (links.get(att.id).includes("mail.google") ? "Gmail" : "Google Drive") : null });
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

const fileLine = (f) => f.href ? `📎 [${f.name}](${mdUrl(f.href)})${f.where ? ` *(${f.where})*` : ""}` : `📎 ${f.name} *(not saved)*`;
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

// ── HTML ──────────────────────────────────────────────────────────────────
const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const isImg = (p) => /\.(png|jpe?g|gif|webp|svg)$/i.test(p);
function toHtml(convo, msgs, sidebar, assetsRel) {
  const title = convo.title || "Untitled";
  const date = convo.create_time ? iso(convo.create_time).replace("T", " ").slice(0, 16) + " UTC" : "";
  const filesHtml = (fs) => fs.length ? `<div class="files">${fs.map((f) => f.href
    ? `<a class="file" href="${esc(f.href)}" target="_blank">📎 ${esc(f.name)}${f.where ? ` <span class="where">${f.where}</span>` : ""}</a>`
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
  const side = sidebar.map((c) => `<a class="${c.active ? "item active" : "item"}" href="${esc(encodeURIComponent(c.fname))}.html" title="${esc(c.title)}">${esc(c.title)}</a>`).join("");
  return `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
*{box-sizing:border-box} body{margin:0;display:flex;font-family:-apple-system,"Segoe UI",Roboto,sans-serif;font-size:15.5px;line-height:1.6;color:#0d0d0d;background:#fff}
nav{width:270px;min-width:270px;height:100vh;position:sticky;top:0;overflow-y:auto;background:#f9f9f9;border-right:1px solid #e5e5e5;padding:12px 8px}
nav .item{display:block;padding:7px 10px;border-radius:8px;font-size:13px;color:#0d0d0d;text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
nav .item:hover{background:#ececec} nav .item.active{background:#e3e3e3;font-weight:600}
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
.file.missing{color:#888} .where{color:#888;font-size:12px}
.sources{margin-top:8px;font-size:13px} .sources summary{cursor:pointer;color:#6b6b6b} .sources ul{margin:6px 0;padding-left:20px}
@media (max-width:800px){nav{display:none}}
${GENUI_CSS}
.g-svg svg{max-width:100%;height:auto}
</style></head><body>
<nav>${side}</nav>
<main><header><h1>${esc(title)}</h1>${date ? `<div class="date">${date}</div>` : ""}</header>
<div class="chat">${body}</div></main>
<script src="${assetsRel}/marked.min.js"></script>
<script>
if (!window.marked) document.write('<script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"><\\/script>');
</script>
<script>
document.querySelectorAll('.md').forEach(function (el) {
  var text = new TextDecoder().decode(Uint8Array.from(atob(el.dataset.md), function (c) { return c.charCodeAt(0); }));
  try { el.innerHTML = marked.parse(text, { breaks: true }); } catch (e) { el.textContent = text; }
});
var a = document.querySelector('nav .active'); if (a) a.parentNode.scrollTop = a.offsetTop - a.parentNode.clientHeight / 2;
</script>
</body></html>`;
}

// ── Run over the archive ──────────────────────────────────────────────────
const writeIfChanged = (p, s) => {
  try { if (readFileSync(p, "utf8") === s) return false; } catch {}
  mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s, "utf8"); return true;
};
// A copy of the Markdown viewer the HTML pages use, so they also work offline
const assetsDir = join(root, "_assets");
if (!existsSync(join(assetsDir, "marked.min.js"))) {
  try {
    const r = await fetch("https://cdn.jsdelivr.net/npm/marked@15/marked.min.js");
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    mkdirSync(assetsDir, { recursive: true }); writeFileSync(join(assetsDir, "marked.min.js"), await r.text());
  } catch (e) { console.warn(`Could not save marked.min.js (${e.message}); pages will load it online`); }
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
for (const dir of jsonDirs) {
  const base = dirname(dir);
  const project = relative(root, base).split(sep)[0] === "projects" ? basename(base) : null;
  const names = readdirSync(dir).filter((n) => n.endsWith(".json")).sort().reverse();
  const chats = names.map((n) => ({ fname: n.slice(0, -5), title: null }));
  const loaded = new Map();
  for (const c of chats) {
    const convo = readJson(join(dir, c.fname + ".json"), null);
    if (convo?.mapping) { c.title = convo.title || c.fname; if (!only || c.fname.includes(only)) loaded.set(c.fname, convo); }
  }
  const sidebarAll = chats.filter((c) => c.title);
  const assetsRel = relative(join(base, "html"), assetsDir).split(sep).join("/");
  for (const [fname, convo] of loaded) {
    try {
      const fileMap = readJson(join(base, "files", fname, "_filemap.json"), {});
      const msgs = messagesOf(convo, fileMap);
      const md = toMarkdown(convo, msgs, project);
      const html = toHtml(convo, msgs, sidebarAll.map((c) => ({ ...c, active: c.fname === fname })), assetsRel);
      changed += writeIfChanged(join(base, "markdown", fname + ".md"), md) + writeIfChanged(join(base, "html", fname + ".html"), html) > 0;
      rendered++;
    } catch (e) { failed++; console.warn(`FAILED ${fname}: ${e.message}`); }
  }
}
console.log(`Rendered ${rendered} chats (${changed} changed, ${failed} failed) from ${jsonDirs.length} folders`);
