// Prototype: ChatGPT "generative UI" markup in answer text (<card>, <row>, <badge>, {#each} …)
// → HTML (for the .html pages) and → Obsidian Markdown (callouts). One parser, two outputs.

const UI_TAGS = new Set(["svg", "card", "box", "row", "col", "grid", "title", "caption", "text", "badge", "icon", "divider",
  "spacer", "button", "checkbox", "radio", "radio-group", "label", "list", "input", "select", "option", "textarea",
  "Cite", "FileCite", "MemoryCite", "AsyncImage", "Link", "Chart", "WritingBlock", "Entity", "image", "table"]);
const VOID = new Set(["br", "hr", "img", "input", "path", "rect", "circle", "stop", "line", "polyline", "polygon", "ellipse", "use"]);

// ── {#each} and {#if}: expanded before parsing ────────────────────────────
function parseArray(src) {
  try { return JSON.parse(src); } catch {}
  try {
    return JSON.parse(src.replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":').replace(/,\s*([\]}])/g, "$1"));
  } catch { return null; }
}
function expandBlocks(text) {
  // Data defined in the answer itself: {@const tasks = [...]} / {@body const tasks = [...]}
  const defs = {};
  for (const m of text.matchAll(/\{@(?:body\s+)?const\s+(\w+)\s*=\s*(\[[\s\S]*?\])\s*\}/g)) defs[m[1]] = parseArray(m[2]);
  text = text.replace(/^[ \t]*\{@[^\n]*\}[ \t]*$/gm, "");
  const EACH = /\{#each\s+([\s\S]+?)\s+as\s+(\w+)(?:\s*,\s*(\w+))?\s*\}((?:(?!\{#each)[\s\S])*?)\{\/each\}/;
  const IF = /\{#if\b[^}]*\}((?:(?!\{#if)[\s\S])*?)(?:\{:else[^}]*\}(?:(?!\{#if)[\s\S])*?)?\{\/if\}/;
  for (let guard = 0; guard < 500; guard++) {
    const m = text.match(EACH);
    if (!m) break;
    const [all, arrSrc, v, idx, body] = m;
    const arr = defs[arrSrc.trim()] ?? parseArray(arrSrc.trim());
    const out = !Array.isArray(arr) ? body : arr.map((item, i) => body.replace(
      new RegExp(`\\{\\s*(${v}|${idx || "\\0"})(?:\\.(\\w+))?\\s*\\}`, "g"),
      (_, name, key) => String(name === idx ? i : key ? item?.[key] ?? "" : typeof item === "object" ? JSON.stringify(item) : item))).join("\n");
    text = text.replace(all, () => out);
  }
  for (let guard = 0; guard < 500; guard++) {
    const m = text.match(IF);
    if (!m) break;
    text = text.replace(m[0], () => m[1]);
  }
  return text;
}

// ── Tiny tag parser (attribute values may be "…" or {…} with nested braces) ──
function parseAttrs(s, i) {
  const attrs = {};
  for (;;) {
    while (/\s/.test(s[i])) i++;
    if (s[i] === ">" ) return { attrs, i: i + 1, selfClose: false };
    if (s[i] === "/" && s[i + 1] === ">") return { attrs, i: i + 2, selfClose: true };
    const nm = s.slice(i).match(/^[A-Za-z_:@][\w:.-]*/);
    if (!nm) return null;
    i += nm[0].length;
    if (s[i] !== "=") { attrs[nm[0]] = true; continue; }
    i++;
    if (s[i] === '"' || s[i] === "'") {
      const q = s[i], end = s.indexOf(q, i + 1);
      if (end < 0) return null;
      attrs[nm[0]] = s.slice(i + 1, end); i = end + 1;
    } else if (s[i] === "{") {
      let depth = 0, j = i, q = null;
      for (; j < s.length; j++) {
        const c = s[j];
        if (q) { if (c === "\\") j++; else if (c === q) q = null; continue; }
        if (c === '"' || c === "'" || c === "`") q = c;
        else if (c === "{") depth++;
        else if (c === "}" && --depth === 0) break;
      }
      if (j >= s.length) return null;
      const raw = s.slice(i + 1, j).trim();
      attrs[nm[0]] = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : /^(["']).*\1$/.test(raw) ? raw.slice(1, -1) : { expr: raw };
      i = j + 1;
    } else {
      const v = s.slice(i).match(/^[^\s>]+/); if (!v) return null;
      attrs[nm[0]] = v[0]; i += v[0].length;
    }
  }
}
function parseElement(s, i) {
  const m = s.slice(i).match(/^<([A-Za-z][\w-]*)/);
  if (!m) return null;
  const name = m[1];
  if (name === "svg") { const e = s.indexOf("</svg>", i); return e < 0 ? null : { node: { name, attrs: {}, children: [], raw: s.slice(i, e + 6) }, i: e + 6 }; }
  const a = parseAttrs(s, i + m[0].length);
  if (!a) return null;
  const node = { name, attrs: a.attrs, children: [] };
  if (a.selfClose || VOID.has(name.toLowerCase())) return { node, i: a.i };
  let j = a.i;
  for (;;) {
    if (j >= s.length) return null;
    if (s.startsWith(`</${name}`, j)) { const e = s.indexOf(">", j); return e < 0 ? null : { node, i: e + 1 }; }
    if (s[j] === "<" && /[A-Za-z]/.test(s[j + 1] || "")) {
      const r = parseElement(s, j);
      if (!r) return null;
      node.children.push(r.node); j = r.i; continue;
    }
    let k = s.indexOf("<", j + (s[j] === "<" ? 1 : 0)); if (k < 0) k = s.length;
    const t = s.slice(j, k).replace(/\s+/g, " ");
    if (t.trim()) node.children.push(t);
    j = k;
  }
}

// Citation markers and entity chips carry no text of their own; canvas documents are plain Markdown inside
function cleanInline(s) {
  let out = "", i = 0;
  const RE = /<(Cite|FileCite|MemoryCite|Entity)\b/g; let m;
  while ((m = RE.exec(s))) {
    const r = parseElement(s, m.index);
    if (!r) continue;
    out += s.slice(i, m.index); i = r.i; RE.lastIndex = r.i;
  }
  out += s.slice(i);
  return out.replace(/<WritingBlock\b[^>]*>/g, "\n\n---\n\n").replace(/<\/WritingBlock>/g, "\n\n---\n\n");
}

// Split text into Markdown parts and UI parts; UI starts with a known tag at the start of a line.
// Code fences are left alone.
export function splitGenui(text) {
  const out = [];
  const pushMd = (t) => { if (t) out.push({ md: t }); };
  for (const [n, chunk] of text.split(/(```[\s\S]*?```)/).entries()) {
    if (n % 2) { pushMd(chunk); continue; }
    const s = cleanInline(expandBlocks(chunk));
    const START = /(^|\n)[ \t]*<([A-Za-z][\w-]*)/g;
    let last = 0, m;
    while ((m = START.exec(s))) {
      if (!UI_TAGS.has(m[2])) continue;
      const at = m.index + m[1].length;
      const nodes = []; let j = s.indexOf("<", at);
      for (;;) {
        const r = parseElement(s, j);
        if (!r) break;
        nodes.push(r.node); j = r.i;
        const next = s.slice(j).match(/^\s*<([A-Za-z][\w-]*)/);
        if (!next || !UI_TAGS.has(next[1])) break;
        j += next[0].length - next[1].length - 1;
      }
      if (!nodes.length) continue;
      pushMd(s.slice(last, at)); out.push({ ui: nodes });
      last = j; START.lastIndex = j;
    }
    pushMd(s.slice(last));
  }
  return out;
}

// ── HTML output ────────────────────────────────────────────────────────────
const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const ICONS = [
  [/^shield-check|^check-circle|^check|^folder-check|^file-check/, "✔"], [/^shield-alert|^alert|^triangle/, "⚠"],
  [/^x-circle|^x$|^ban/, "✖"], [/^lock/, "🔒"], [/^folder/, "📁"], [/^file|^book/, "📄"], [/^archive|^package/, "🗄"],
  [/^mail/, "✉"], [/^calendar|^clock/, "🕒"], [/^download|^arrow-down/, "↓"], [/^arrow-right/, "→"], [/^arrow-up/, "↑"],
  [/^copy/, "⧉"], [/^info/, "ℹ"], [/^circle/, "○"], [/^star/, "★"], [/^user/, "👤"], [/^link/, "🔗"], [/^search/, "🔍"],
];
const iconChar = (name = "") => (ICONS.find(([re]) => re.test(name)) || [null, "•"])[1];
const strAttr = (v) => (typeof v === "string" || typeof v === "number") ? String(v) : "";
function styleOf(a) {
  const st = [];
  const px = (v) => typeof v === "number" ? `${v * 4}px` : null;
  if (px(a.gap)) st.push(`gap:${px(a.gap)}`);
  if (px(a.padding)) st.push(`padding:${px(a.padding)}`);
  if (typeof a.flex === "number") st.push(`flex:${a.flex}`);
  if (a.align) st.push(`align-items:${{ start: "flex-start", end: "flex-end" }[a.align] || a.align}`);
  if (a.justify) st.push(`justify-content:${{ between: "space-between", start: "flex-start", end: "flex-end" }[a.justify] || a.justify}`);
  if (typeof a.columns === "number") st.push(`grid-template-columns:repeat(${a.columns},minmax(0,1fr))`);
  return st.length ? ` style="${st.join(";")}"` : "";
}
const cls = (base, a) => [base, strAttr(a.color) && `c-${strAttr(a.color)}`, strAttr(a.size) && `s-${strAttr(a.size)}`,
  strAttr(a.weight) && `w-${strAttr(a.weight)}`, strAttr(a.background) && "g-bg", a.radius != null && "g-rounded"].filter(Boolean).join(" ");
// A drawing as one line (blank lines would end the HTML block); parts ChatGPT computes while drawing
// ({…} values, loops) can't be drawn here and are left out instead of showing as code
function cleanSvg(raw) {
  let out = "", i = 0;
  while (i < raw.length) {
    const lt = raw.indexOf("<", i);
    if (lt < 0) { out += raw.slice(i); break; }
    out += raw.slice(i, lt);
    const m = raw.slice(lt).match(/^<([A-Za-z][\w-]*)/);
    const a = m && parseAttrs(raw, lt + m[0].length);
    if (!a) { const gt = raw.indexOf(">", lt); out += gt < 0 ? "" : raw.slice(lt, gt + 1); i = gt < 0 ? raw.length : gt + 1; continue; }
    const computed = Object.values(a.attrs).some((v) => typeof v === "object");
    if (!computed) { out += raw.slice(lt, a.i); i = a.i; continue; }
    if (a.selfClose) { i = a.i; continue; }
    const close = raw.indexOf(`</${m[1]}>`, a.i);
    i = close < 0 ? a.i : close + m[1].length + 3;
  }
  return out.replace(/\{[^{}]*\}/g, "").replace(/\s+/g, " ");
}
const inlineMd = (t) => esc(t).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`([^`]+)`/g, "<code>$1</code>");
function toHtml(n) {
  if (typeof n === "string") return inlineMd(n);
  const a = n.attrs, kids = () => n.children.map(toHtml).join("");
  switch (n.name) {
    case "svg": return `<div class="g-svg">${cleanSvg(n.raw)}</div>`;
    case "card": return `<div class="${cls("g-card", a)}"${styleOf(a)}>${kids()}</div>`;
    case "box": case "col": case "radio-group": case "list": return `<div class="${cls("g-box", a)}"${styleOf(a)}>${kids()}</div>`;
    case "row": return `<div class="${cls("g-row", a)}"${styleOf(a)}>${kids()}</div>`;
    case "grid": return `<div class="${cls("g-grid", a)}"${styleOf(a)}>${kids()}</div>`;
    case "title": return `<div class="${cls("g-title", a)}">${kids()}</div>`;
    case "caption": return `<div class="${cls("g-caption", a)}">${kids()}</div>`;
    case "text": return a.inline ? `<span class="${cls("g-text", a)}">${kids()}</span>` : `<div class="${cls("g-text", a)}">${kids()}</div>`;
    case "badge": return `<span class="${cls("g-badge", a)}">${kids()}</span>`;
    case "icon": return `<span class="${cls("g-icon", a)}" title="${esc(strAttr(a.name))}">${iconChar(strAttr(a.name))}</span>`;
    case "divider": return `<hr class="g-divider">`;
    case "spacer": return `<span class="g-spacer"></span>`;
    case "button": return `<span class="${cls("g-button", a)}">${kids() || esc(strAttr(a.label))}</span>`;
    case "checkbox": return `<div class="g-row">${a.checked === true || a.checked === "true" ? "☑" : "☐"} ${esc(strAttr(a.label))}${kids()}</div>`;
    case "radio": return `<div class="g-row">○ ${kids() || esc(strAttr(a.label))}</div>`;
    case "Link": return `<a href="${esc(strAttr(a.href))}">${kids()}</a>`;
    case "Cite": case "FileCite": case "MemoryCite": return "";
    case "Chart": return `<div class="g-caption">[Chart]</div>`;
    case "AsyncImage": return `<div class="g-caption">[Image${strAttr(a.alt) ? ": " + esc(a.alt) : ""}]</div>`;
    case "WritingBlock": return `<div class="g-card">${kids()}</div>`;
    default: {
      // svg and plain HTML pass through
      const at = Object.entries(a).filter(([, v]) => typeof v !== "object").map(([k, v]) => v === true ? ` ${k}` : ` ${k}="${esc(v)}"`).join("");
      return VOID.has(n.name.toLowerCase()) ? `<${n.name}${at}/>` : `<${n.name}${at}>${kids()}</${n.name}>`;
    }
  }
}
// For marked: each UI part becomes one HTML block on a single line, surrounded by blank lines
export function genuiToHtmlMarkdown(text) {
  return splitGenui(text).map((p) => p.md ?? `\n\n<div class="g-ui">${p.ui.map(toHtml).join("")}</div>\n\n`).join("");
}
export const GENUI_CSS = `
.g-ui { margin: 12px 0; }
.g-card { border: 1px solid #e5e5e5; border-radius: 16px; padding: 16px 18px; background: #fafafa; display: flex; flex-direction: column; gap: 10px; margin: 8px 0; }
.g-box { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.g-box.g-bg { background: #f2f2f2; } .g-rounded { border-radius: 12px; }
.g-row { display: flex; flex-direction: row; align-items: center; gap: 8px; flex-wrap: wrap; }
.g-grid { display: grid; gap: 12px; grid-template-columns: repeat(2, minmax(0,1fr)); }
.g-title { font-weight: 600; font-size: 17px; line-height: 1.3; }
.g-title.s-sm { font-size: 15px; } .g-title.s-md { font-size: 17px; } .g-title.s-lg { font-size: 21px; } .g-title.s-xl, .g-title.s-2xl, .g-title.s-3xl { font-size: 26px; }
.g-caption { color: #6b6b6b; font-size: 13px; }
.g-text.s-sm { font-size: 13px; } .g-text.s-xs { font-size: 12px; } .w-medium { font-weight: 500; } .w-semibold, .w-bold { font-weight: 600; }
.g-badge { display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 500; background: #ececec; color: #444; }
.g-icon { display: inline-flex; align-items: center; justify-content: center; font-size: 15px; width: 1.2em; }
.g-icon.s-xl, .g-icon.s-2xl, .g-icon.s-3xl { font-size: 28px; width: 1.3em; }
.g-divider { border: none; border-top: 1px solid #e5e5e5; margin: 4px 0; }
.g-spacer { flex: 1; }
.g-button { display: inline-block; border: 1px solid #d0d0d0; border-radius: 999px; padding: 4px 12px; font-size: 13px; color: #333; }
.c-success { color: #10a37f; } .g-badge.c-success { background: #e3f6ef; color: #0b7a5e; }
.c-danger, .c-error { color: #d03b3b; } .g-badge.c-danger, .g-badge.c-error { background: #fbe9e9; color: #b42323; }
.c-warning { color: #c27a00; } .g-badge.c-warning { background: #fdf2dc; color: #8a5a00; }
.c-info, .c-primary { color: #2b6cd4; } .g-badge.c-info, .g-badge.c-primary { background: #e6effc; color: #1f57b0; }
.c-secondary, .c-tertiary, .c-muted { color: #6b6b6b; }
`;

// ── Obsidian Markdown output: each UI part becomes a callout ───────────────
const BLOCK = new Set(["card", "box", "col", "row", "grid", "title", "caption", "divider", "list", "radio-group", "checkbox", "radio", "WritingBlock"]);
function toLines(n, lines, cur) {
  if (typeof n === "string") { cur.push(n.trim()); return; }
  const a = n.attrs;
  const flush = () => { const l = cur.join(" ").replace(/\s+/g, " ").trim(); if (l) lines.push(l); cur.length = 0; };
  const inner = () => { const sub = []; n.children.forEach((c) => toLines(c, lines, sub)); return sub.join(" ").replace(/\s+/g, " ").trim(); };
  switch (n.name) {
    case "title": flush(); { const t = inner(); if (t) lines.push(`**${t}**`); } return;
    case "caption": flush(); { const t = inner(); if (t) lines.push(`*${t}*`); } return;
    case "text": if (!a.inline) { flush(); const t = inner(); if (t) lines.push(t); } else cur.push(inner()); return;
    case "badge": cur.push(`\`${inner()}\``); return;
    case "icon": cur.push(iconChar(strAttr(a.name))); return;
    case "spacer": cur.push("—"); return;
    case "divider": flush(); lines.push("---"); return;
    case "button": cur.push(`[${inner() || strAttr(a.label)}]`); return;
    case "checkbox": flush(); lines.push(`- [${a.checked === true ? "x" : " "}] ${strAttr(a.label)} ${inner()}`.trim()); return;
    case "radio": flush(); lines.push(`- ○ ${inner() || strAttr(a.label)}`); return;
    case "Cite": case "FileCite": case "MemoryCite": return;
    case "Chart": cur.push("[Chart]"); return;
    case "Link": cur.push(`[${inner()}](${strAttr(a.href)})`); return;
    case "svg": cur.push("[Graphic]"); return;
    default:
      if (BLOCK.has(n.name)) { flush(); n.children.forEach((c) => toLines(c, lines, cur)); flush(); }
      else n.children.forEach((c) => toLines(c, lines, cur));
  }
}
function calloutType(nodes) {
  const s = JSON.stringify(nodes);
  if (/"color":"(danger|error)"/.test(s)) return "danger";
  if (/"color":"warning"/.test(s)) return "warning";
  if (/"color":"success"/.test(s)) return "success";
  return "note";
}
export function genuiToObsidian(text) {
  return splitGenui(text).map((p) => {
    if (p.md != null) return p.md;
    const lines = [], cur = [];
    p.ui.forEach((n) => toLines(n, lines, cur));
    if (cur.length) lines.push(cur.join(" ").trim());
    // an icon on its own line belongs to the line after it
    for (let i = lines.length - 2; i >= 0; i--) if (/^\S{1,2}$/u.test(lines[i]) && lines[i] !== "---") lines.splice(i, 2, `${lines[i]} ${lines[i + 1]}`);
    const body = lines.filter((l, i) => !(l === "---" && (i === 0 || lines[i - 1] === "---")));
    // first bold title becomes the callout title
    const t0 = body[0]?.match(/^(\S{1,2} )?\*\*(.*)\*\*$/u);
    const head = t0 ? (body.shift(), ` ${t0[1] || ""}${t0[2]}`) : "";
    return `\n\n> [!${calloutType(p.ui)}]${head}\n${body.map((l) => `> ${l}`).join("\n")}\n\n`;
  }).join("");
}
