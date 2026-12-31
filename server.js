#!/usr/bin/env node
/**
 * ChatGPT Conversation Exporter v2 — Node.js with local web UI.
 * Starts a local server, opens a browser with a nice UI,
 * user pastes their session JSON, and conversations are exported.
 *
 * Improvements over v1:
 *   • Resume:    skips conversations whose .json file already exists
 *   • Speed:     5 parallel downloads + 100ms delay (was sequential 500ms)
 *   • Projects:  exports ChatGPT project conversations to projects/{name}/
 *   • No deps:   only built-in Node.js modules
 */

import { createServer }                       from "node:http";
import { writeFileSync, mkdirSync, existsSync, readFileSync, appendFileSync, unlinkSync, readdirSync, openSync, readSync, closeSync, statSync } from "node:fs";
import { join, dirname, basename }             from "node:path";
import { homedir }                            from "node:os";
import { randomUUID }                         from "node:crypto";
import { Buffer }                             from "node:buffer";
import { execSync, spawn }                    from "node:child_process";
import { fileURLToPath }                      from "node:url";

const __dirname = (() => {
  try { return dirname(fileURLToPath(import.meta.url)); }
  catch { return dirname(process.argv[1] || "."); }
})();

// ── Debug logging ─────────────────────────────────────────────────────

const DEBUG      = process.argv.includes("--debug");
const DEBUG_LOG  = join(dirname(process.execPath), "debug.log");

function dbg(msg, data) {
  if (!DEBUG) return;
  const ts   = new Date().toISOString();
  const line = data !== undefined
    ? `[${ts}] ${msg} ${typeof data === "string" ? data : JSON.stringify(data, null, 2)}`
    : `[${ts}] ${msg}`;
  appendFileSync(DEBUG_LOG, line + "\n", "utf8");
  console.log("[DEBUG]", msg, data !== undefined ? data : "");
}

if (DEBUG) {
  // Write system info header
  const { version, platform, arch } = process;
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy ||
                process.env.HTTP_PROXY  || process.env.http_proxy  || "(none)";
  writeFileSync(DEBUG_LOG, [
    "=".repeat(60),
    `ChatGPT Exporter — Debug log started ${new Date().toISOString()}`,
    `Node.js : ${version}`,
    `Platform: ${platform} (${arch})`,
    `Proxy   : ${proxy}`,
    `CWD     : ${__dirname}`,
    "=".repeat(60),
    "",
  ].join("\n"), "utf8");
  console.log(`[DEBUG] Debug mode ON — logging to ${DEBUG_LOG}`);
}

// ── Debug-aware fetch wrappers ────────────────────────────────────────

// Emergency stop: set when ChatGPT refuses the account itself. Every request after that
// fails immediately, so nothing more is sent to ChatGPT in this run.
let abortReason = null;
let onAbort     = null; // optional callback: (reason) => void

// 401 anywhere, or 403 on anything that isn't a single file, or a 403 web page (bot check)
function checkAccountBlocked(url, resp) {
  if (resp.status !== 401 && resp.status !== 403) return;
  const isFile  = /\/files\/|\/estuary\/|\/interpreter\/download|oaiusercontent|\.blob\.core\./.test(url);
  const isPage  = (resp.headers.get("content-type") || "").includes("text/html");
  if (resp.status === 401 || !isFile || isPage) {
    const where = url.replace(/^https:\/\/chatgpt\.com\/(backend|public)-api\//, "").split("?")[0];
    abortReason = `HTTP ${resp.status}${isPage ? " (web page — likely a bot check)" : ""} on ${where}`;
    if (onAbort) try { onAbort(abortReason); } catch { /* ignore */ }
    throw new Error(`STOPPED: ${abortReason}`);
  }
}

let onOffline = null; // (message) => void
async function debugFetch(url, options = {}) {
  let offlineSince = 0, lastReport = 0;
  while (true) {
    if (abortReason) throw new Error(`STOPPED: ${abortReason}`);
    const t0 = Date.now();
    dbg(`FETCH → ${url}`);
    try {
      const resp = await fetch(url, options);
      dbg(`FETCH ← ${url}`, `HTTP ${resp.status} (${Date.now() - t0}ms)`);
      if (offlineSince && onOffline) onOffline(`Connection back after ${Math.round((Date.now() - offlineSince) / 60000)} min — continuing`);
      checkAccountBlocked(url, resp);
      return resp;
    } catch (e) {
      if (abortReason) throw e;
      dbg(`FETCH ✗ ${url}`, `ERROR: ${e.message} — cause: ${e.cause?.message ?? e.cause ?? "(none)"}`);
      // "fetch failed" = no answer at all (offline, DNS, connection lost): wait and retry the same
      // request, as long as it takes. Other errors (e.g. a bad URL) are thrown as before.
      if (e.message !== "fetch failed") throw e;
      const now = Date.now();
      if (!offlineSince) offlineSince = now;
      if (onOffline && now - lastReport >= 10 * 60000) {
        lastReport = now;
        const mins = Math.round((now - offlineSince) / 60000);
        onOffline(`No connection to ChatGPT (${e.cause?.code || e.cause?.message || "network error"})` +
          `${mins ? ` for ${mins} min` : ""} — retrying about every minute`);
      }
      await sleep(vary(45000, 75000));
    }
  }
}

const API_BASE      = "https://chatgpt.com/backend-api";
const API_BASE_PUB  = "https://chatgpt.com/public-api";
const PAGE_SIZE  = 100;
// ── Settings file (<output>/_config.json), re-read while the export runs ──
const CONFIG_NAME = "_config.json";
const CONFIG_DEFAULTS = {
  pauseBetweenRequestsSeconds: 3,  // wait after every request to ChatGPT ...
  pauseRandomExtraSeconds: 5,      // ... plus a random 0..N extra, so there is no fixed rhythm
  filePauseSeconds: 3,             // wait after downloading a file (one small request for its link) ...
  filePauseRandomExtraSeconds: 5,  // ... plus a random 0..N extra
  breakEveryMinutes: 10,           // a short break about every N minutes (8–12 for 10; 0 = none) ...
  breakSeconds: 60,                // ... lasting about this long (45–75 s for 60)
  restAfterRateLimits: 3,          // this many rate limits ... (0 = never rest)
  restWindowMinutes: 5,            // ... within this many minutes ...
  restMinutes: 30,                 // ... stop all requests for this long ...
  restRandomExtraMinutes: 10,      // ... plus a random 0..N extra minutes
  maxRetriesPerRequest: 8,         // rate-limit retries before a request gives up
  giveUpFileAfterRuns: 5,          // runs a failing file is retried before it is marked unavailable
};
const CONFIG_HELP = {
  _help: "Changes are picked up within a few seconds while the export runs; no restart needed.",
  pauseBetweenRequestsSeconds: "Minimum wait after every request to ChatGPT. Higher = gentler, slower.",
  pauseRandomExtraSeconds: "Random extra wait (0 to this many seconds) added to every pause, so requests have no fixed rhythm.",
  filePauseSeconds: "Minimum wait after downloading a file or image. Files copied from the official export never wait.",
  filePauseRandomExtraSeconds: "Random extra wait (0 to this many seconds) added to every file pause.",
  breakEveryMinutes: "Take a short break about every this many minutes (randomly 80–120%), like a person would. 0 = no breaks.",
  breakSeconds: "Length of each short break in seconds (randomly 75–125%).",
  restAfterRateLimits: "After this many rate limits within restWindowMinutes, rest. 0 = never rest.",
  restWindowMinutes: "Time window for counting rate limits.",
  restMinutes: "Minimum length of a rest. Changing it also shortens or extends a rest in progress.",
  restRandomExtraMinutes: "Random extra minutes (0 to this many) added to each rest.",
  maxRetriesPerRequest: "How often one request is retried after a rate limit before it gives up.",
  giveUpFileAfterRuns: "Runs a failing file is retried before it is recorded as unavailable.",
};
let configPath = null, config = { ...CONFIG_DEFAULTS }, configMtime = 0, configCheckedAt = 0;
let onConfigChange = null; // (message) => void

// Current settings; re-reads the file if it changed (checked at most every 3 s)
function cfg() {
  if (!configPath || Date.now() - configCheckedAt < 3000) return config;
  configCheckedAt = Date.now();
  try {
    const mtime = statSync(configPath).mtimeMs;
    if (mtime === configMtime) return config;
    configMtime = mtime;
    const raw  = JSON.parse(readFileSync(configPath, "utf8"));
    const next = { ...CONFIG_DEFAULTS };
    for (const k of Object.keys(CONFIG_DEFAULTS)) {
      const v = Number(raw[k]);
      if (raw[k] !== undefined && Number.isFinite(v) && v >= 0) next[k] = v;
    }
    const changes = Object.keys(next).filter((k) => next[k] !== config[k]).map((k) => `${k} ${config[k]} → ${next[k]}`);
    config = next;
    if (changes.length && onConfigChange) onConfigChange(`settings changed: ${changes.join(", ")}`);
  } catch (e) {
    if (onConfigChange) onConfigChange(`settings file not usable (${e.message}) — keeping current settings`);
  }
  return config;
}
// Pause after a request: the minimum plus a random extra, different every time,
// and about every breakEveryMinutes a short break on top
let nextBreakAt = 0;  // when the next short break is due (0 = not scheduled yet)
let onBreak     = null; // (breakMs) => void
const vary = (lo, hi) => lo + Math.random() * (hi - lo);
// Automatic pace: every rate limit makes all pauses 25% longer (up to 3x);
// after each hour without one they get 25% shorter again, back down to the settings file
let paceFactor = 1, paceChangedAt = 0;
let onPace = null; // (message) => void
const PACE_STEP = 1.25, PACE_MAX = 3, PACE_CALM_MS = 60 * 60000;
function slowDown(now = Date.now()) {
  const before = paceFactor;
  paceFactor = Math.min(PACE_MAX, paceFactor * PACE_STEP);
  paceChangedAt = now;
  if (paceFactor !== before && onPace) try { onPace(`Rate limit — pauses now ${paceFactor.toFixed(2)}x the settings`); } catch { /* ignore */ }
}
function speedUpIfCalm(now = Date.now()) {
  if (paceFactor === 1 || now - paceChangedAt < PACE_CALM_MS) return;
  paceFactor = paceFactor / PACE_STEP < 1.01 ? 1 : paceFactor / PACE_STEP;
  paceChangedAt = now;
  if (onPace) try { onPace(`An hour without rate limits — pauses now ${paceFactor.toFixed(2)}x the settings`); } catch { /* ignore */ }
}
const delayMs = (kind) => {
  const c = cfg();
  speedUpIfCalm();
  const [base, extra] = kind === "file" ? [c.filePauseSeconds, c.filePauseRandomExtraSeconds]
                                        : [c.pauseBetweenRequestsSeconds, c.pauseRandomExtraSeconds];
  let ms = (base + Math.random() * extra) * 1000 * paceFactor;
  if (c.breakEveryMinutes > 0) {
    const now = Date.now();
    if (nextBreakAt && now >= nextBreakAt) {
      const breakMs = c.breakSeconds * 1000 * vary(0.75, 1.25);
      ms += breakMs;
      nextBreakAt = 0;
      if (onBreak) try { onBreak(breakMs); } catch { /* ignore */ }
    }
    // shortcut: with several parallel downloads only the worker that hits the break pauses; fine at concurrency 1
    if (!nextBreakAt) nextBreakAt = now + ms + c.breakEveryMinutes * 60000 * vary(0.8, 1.2);
  }
  return Math.round(ms);
};

function initConfig(rootDir) {
  configPath = join(rootDir, CONFIG_NAME);
  if (!existsSync(configPath)) {
    writeFileSync(configPath, JSON.stringify({ ...CONFIG_DEFAULTS, ...Object.fromEntries(
      Object.entries(CONFIG_HELP).map(([k, v]) => [k === "_help" ? k : `_${k}`, v])) }, null, 2), "utf8");
  }
  configMtime = 0; configCheckedAt = 0;
  return cfg();
}
const HOST       = "127.0.0.1";
const PORT       = 8523;
const DEVICE_ID  = randomUUID();

const HEADERS = {
  "Content-Type":    "application/json",
  "User-Agent":      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept:            "application/json",
  "Accept-Language": "en-US,en;q=0.9",
  Referer:           "https://chatgpt.com/",
  Origin:            "https://chatgpt.com",
  "Oai-Device-Id":   DEVICE_ID,
  "Oai-Language":    "en-US",
  "Sec-Ch-Ua":       '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
  "Sec-Ch-Ua-Mobile":   "?0",
  "Sec-Ch-Ua-Platform": '"macOS"',
  "Sec-Fetch-Dest":     "empty",
  "Sec-Fetch-Mode":     "cors",
  "Sec-Fetch-Site":     "same-origin",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── API helpers ──────────────────────────────────────────────────────

const BACKOFF_BASE  = 5000; // 5s, 10s, 20s, 40s, 80s, 160s, 300s (capped)
const BACKOFF_CAP   = 300000; // 5 minutes max

// Global cooldown — shared across all parallel workers.
// When ONE request hits 429, ALL subsequent requests wait until cooldownUntil.
let cooldownUntil = 0;
let onCooldown    = null; // optional callback: (waitMs, attempt, longRest) => void

// ChatGPT allows a burst of requests, then throttles to ~1/min. Retrying every minute seems to
// keep it throttled; resting without any requests lets the budget refill. So after several
// rate limits in a short time, stop all requests for a long rest.
let rateLimitHits = [];

async function waitForCooldown() {
  // In steps, so a rest shortened via the settings file ends for every worker
  while (cooldownUntil > Date.now()) await sleep(Math.min(5000, cooldownUntil - Date.now()));
}

// What kind of request a URL is, for the rate-limit log
function requestType(url = "") {
  const path = url.replace(/^https:\/\/chatgpt\.com\/(backend|public)-api\//, "");
  if (/\/files\/|^files\/|\/estuary\/|\/interpreter\/download|oaiusercontent|\.blob\.core\./.test(url)) return { type: "file", path: path.split("?")[0] };
  if (path.startsWith("conversation/")) return { type: "conversation", path: path.split("?")[0] };
  if (path.startsWith("conversations")) return { type: "chat list", path: path.includes("is_archived=true") ? "conversations (archived)" : "conversations" };
  if (path.startsWith("gizmos/discovery") || /^gizmos\/g-(?!p-)/.test(path)) return { type: "GPT", path: path.split("?")[0] };
  if (path.startsWith("gizmos/")) return { type: "project", path: path.split("?")[0] };
  return { type: "other", path: path.split("?")[0] };
}

async function retryOn429(fn, url) {
  for (let attempt = 0; attempt <= cfg().maxRetriesPerRequest; attempt++) {
    await waitForCooldown(); // respect any active global cooldown
    const resp = await fn();
    if (resp.status !== 429) return resp;
    if (attempt >= cfg().maxRetriesPerRequest) return resp; // give up after all retries
    const retryAfter = resp.headers.get("retry-after");
    let waitMs = Math.min(
      retryAfter ? parseInt(retryAfter, 10) * 1000 : BACKOFF_BASE * Math.pow(2, attempt),
      BACKOFF_CAP
    );
    const now = Date.now();
    if (now < cooldownUntil) { await waitForCooldown(); continue; } // another worker already started a rest
    const c = cfg();
    rateLimitHits = rateLimitHits.filter((t) => now - t < c.restWindowMinutes * 60000);
    rateLimitHits.push(now);
    slowDown(now);
    const longRest = c.restAfterRateLimits > 0 && rateLimitHits.length >= c.restAfterRateLimits;
    const restExtraMin = Math.random() * c.restRandomExtraMinutes; // random part of this rest
    if (longRest) { waitMs = (c.restMinutes + restExtraMin) * 60000; rateLimitHits = []; attempt--; } // a rest doesn't use up a retry
    // Set global cooldown so other workers also pause
    cooldownUntil = Math.max(cooldownUntil, now + waitMs);
    dbg(`429 rate limited — global cooldown ${Math.round(waitMs / 1000)}s (retry ${attempt + 1}/${cfg().maxRetriesPerRequest})`);
    if (onCooldown) try { onCooldown(waitMs, attempt + 1, longRest, requestType(url)); } catch { /* ignore */ }
    if (longRest) {
      // Sleep in steps so a changed restMinutes in the settings file takes effect during the rest
      let restMin = cfg().restMinutes;
      const endOf = () => now + (restMin + Math.min(restExtraMin, cfg().restRandomExtraMinutes)) * 60000;
      while (Date.now() < endOf()) {
        await sleep(Math.max(0, Math.min(5000, endOf() - Date.now())));
        if (cfg().restMinutes !== restMin) {
          restMin = cfg().restMinutes;
          cooldownUntil = endOf();
          if (onCooldown) try { onCooldown(Math.max(0, cooldownUntil - Date.now()), attempt + 1, true, requestType(url)); } catch { /* ignore */ }
        }
      }
    } else {
      await sleep(waitMs);
    }
  }
}

async function apiGet(path, token) {
  const resp = await retryOn429(() => debugFetch(`${API_BASE}/${path}`, {
    headers: { ...HEADERS, Authorization: `Bearer ${token}` },
  }), `${API_BASE}/${path}`);
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`HTTP ${resp.status}: ${body.slice(0, 300)}`);
  }
  return resp.json();
}

async function apiFetchBinary(url, token) {
  const h = { ...HEADERS, Accept: "*/*" };
  if (token) h.Authorization = `Bearer ${token}`;
  const resp = await retryOn429(() => debugFetch(url, { headers: h }), url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const buffer = Buffer.from(await resp.arrayBuffer());
  const contentType = resp.headers.get("content-type") || "";
  return { buffer, contentType };
}

const MIME_TO_EXT = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif",
  "image/webp": ".webp", "image/svg+xml": ".svg", "application/pdf": ".pdf",
  "text/plain": ".txt", "text/html": ".html", "text/csv": ".csv",
  "application/json": ".json", "application/zip": ".zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
};

// ── Semaphore ────────────────────────────────────────────────────────

class Semaphore {
  constructor(n) { this.n = n; this.queue = []; }
  acquire() {
    if (this.n > 0) { this.n--; return Promise.resolve(); }
    return new Promise((r) => this.queue.push(r));
  }
  release() {
    if (this.queue.length > 0) { this.queue.shift()(); } else { this.n++; }
  }
}

// ── File utilities ───────────────────────────────────────────────────

function safeDate(ct) {
  if (!ct) return "";
  try {
    const d = typeof ct === "number" ? new Date(ct > 1e10 ? ct : ct * 1000) : new Date(ct);
    if (isNaN(d)) return "";
    return d.toISOString().slice(0, 10);
  } catch { return ""; }
}

function sanitizeFilename(name, maxLen = 80) {
  return name.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s{2,}/g, " ")   // newlines/tabs in titles
    .replace(/[<>:"/\\|?*]/g, "_").replace(/^[. ]+|[. ]+$/g, "").slice(0, maxLen) || "untitled";
}

// A name for a saved file: last path segment only (names can be "user-…/mnt/data/x.png"),
// unsafe characters replaced, and the extension kept when shortening
function safeFileName(name, maxLen = 120) {
  const last = String(name || "").split(/[\\/]/).filter(Boolean).pop() || "file";
  const clean = sanitizeFilename(last, 1000);
  if (clean.length <= maxLen) return clean;
  const dot = clean.lastIndexOf(".");
  const ext = dot > 0 && clean.length - dot <= 10 ? clean.slice(dot) : "";
  return clean.slice(0, maxLen - ext.length) + ext;
}

function stripCitations(str) {
  return str.replace(/\u3010[^\u3011]*\u3011/g, "");
}

function escapeHtml(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function deduplicateFilename(name, usedNames) {
  if (!usedNames.has(name)) { usedNames.add(name); return name; }
  const dot  = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext  = dot > 0 ? name.slice(dot)    : "";
  let i = 1;
  while (usedNames.has(`${base}_${i}${ext}`)) i++;
  const deduped = `${base}_${i}${ext}`;
  usedNames.add(deduped);
  return deduped;
}

// ── File reference extraction ────────────────────────────────────────

// Files ChatGPT saved to the user's Library are linked in answers as chatgpt.com/library?file_id=libfile_…;
// the official export's library_files.json maps those ids to normal file ids (set by openDump)
let libraryIndex = new Map(); // libfile id → { fileId, name, deleted }
const LIBRARY_LINK = /https:\/\/chatgpt\.com\/library\?file_id=(libfile_[0-9a-f]+)(?:&[^)\s]*)?/g;
// Markdown link target; <…> keeps spaces and brackets in folder names working
const mdUrl = (p) => /[\s()<>]/.test(p) ? `<${p}>` : p;
// Library links that are saved locally point to the local copy
function localLibraryLinks(text, fileMap) {
  return text.replace(LIBRARY_LINK, (url, lib) => {
    const p = fileMap[libraryIndex.get(lib)?.fileId];
    return p ? mdUrl(p) : url;
  });
}

// Files ChatGPT read from Google Drive / Gmail through a connector: fileId → link to the original,
// taken from the tool call just before the result (they stay where they are, no download)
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
// Where an attachment link points: the original in Drive/Gmail, else the local copy
const attachmentHref = (att, fileMap, links) => links.get(att.id) || fileMap[att.id];

function extractFileReferences(convo) {
  const refs = [];
  const links = connectorLinks(convo);
  const seen = new Set();
  const mapping = convo.mapping || {};
  for (const node of Object.values(mapping)) {
    const msg = node.message;
    if (!msg) continue;
    if (msg.content?.parts) {
      for (const part of msg.content.parts) {
        if (part?.content_type === "image_asset_pointer" && part.asset_pointer) {
          const match = part.asset_pointer.match(/^(?:file-service|sediment):\/\/(.+)$/);
          // "<hash>#file_…#p_0.….jpg" = page preview of an uploaded PDF/document: not downloadable,
          // and the document itself is saved as an attachment
          if (match && match[1].includes("#")) continue;
          if (match && !seen.has(match[1])) {
            seen.add(match[1]);
            refs.push({ fileId: match[1], filename: part.metadata?.dalle?.prompt ? "dalle_image.png" : "image.png", type: "image" });
          }
        }
      }
    }
    if (msg.metadata?.attachments) {
      for (const att of msg.metadata.attachments) {
        if (att.id && !seen.has(att.id) && !links.has(att.id)) {
          seen.add(att.id);
          refs.push({ fileId: att.id, filename: att.name || "attachment", type: "attachment" });
        }
      }
    }
    // Library files linked in the text (deleted ones and unknown ids can't be fetched: skipped)
    for (const part of msg.content?.parts || []) {
      if (typeof part !== "string") continue;
      // Files made by ChatGPT's code runs, linked as [name](sandbox:/mnt/data/…): one per path, newest message first
      if (msg.author?.role === "assistant") for (const [, path] of part.matchAll(SANDBOX_LINK)) {
        let ref = refs.find((x) => x.type === "sandbox" && x.fileId === path);
        if (!ref) refs.push(ref = { fileId: path, filename: sandboxName(path), type: "sandbox", messageIds: [] });
        if (!ref.messageIds.includes(msg.id)) ref.messageIds.unshift(msg.id);
      }
      for (const [, lib] of part.matchAll(LIBRARY_LINK)) {
        const f = libraryIndex.get(lib);
        if (f && !f.deleted && !seen.has(f.fileId)) {
          seen.add(f.fileId);
          refs.push({ fileId: f.fileId, filename: f.name, type: "library" });
        }
      }
    }
    if (msg.metadata?.citations) {
      for (const cit of msg.metadata.citations) {
        const fileId = cit.metadata?.file_id || cit.file_id;
        const title  = cit.metadata?.title    || cit.title   || "citation";
        if (fileId && !seen.has(fileId)) {
          seen.add(fileId);
          refs.push({ fileId, filename: title, type: "citation" });
        }
      }
    }
  }
  return refs;
}

const SANDBOX_LINK = /\]\((sandbox:\/(?:[^()\n]|\([^()\n]*\))+)\)/g;
const sandboxName = (path) => { const n = path.split("/").pop() || "file"; try { return decodeURIComponent(n); } catch { return n; } };
// A code-run file: ChatGPT gives a download link per message that made or showed it
async function downloadSandboxFile(ref, token, convId) {
  let lastError;
  for (const mid of ref.messageIds) {
    try {
      const meta = await apiGet(`conversation/${convId}/interpreter/download?message_id=${encodeURIComponent(mid)}&sandbox_path=${encodeURIComponent(ref.fileId.replace(/^sandbox:/, ""))}`, token);
      if (!meta.download_url) throw new Error(`No download_url: ${[meta.status, meta.error_code, meta.error_type, meta.error_message].filter(Boolean).join(" / ") || Object.keys(meta).join(",")}`);
      const { buffer } = await apiFetchBinary(meta.download_url, token);
      return { filename: meta.file_name || ref.filename, buffer };
    } catch (e) { lastError = e; if (/^HTTP (401|429)\b/.test(e.message)) throw e; }
  }
  throw lastError || new Error("No message to download it from");
}

async function downloadFile(fileId, token, fallbackName, debugLog, gizmoId) {
  // For project files: use download endpoint with gizmo_id query parameter
  if (gizmoId) {
    try {
      const meta = await apiGet(`files/${fileId}/download?gizmo_id=${encodeURIComponent(gizmoId)}`, token);
      const dlUrl = meta.download_url || meta.url || meta.file_url || meta.presigned_url || meta.signed_url;
      if (dlUrl) {
        const { buffer, contentType } = await apiFetchBinary(dlUrl, token);
        let filename = meta.file_name || meta.name || fallbackName || fileId;
        if (!filename.includes(".") && contentType) {
          const mime = contentType.split(";")[0].trim();
          const ext = MIME_TO_EXT[mime];
          if (ext) filename += ext;
        }
        return { filename, buffer };
      }
    } catch (e) {
      if (debugLog) debugLog(`files/${fileId}/download?gizmo_id failed: ${e.message}`);
    }
  }

  let meta = await apiGet(`files/download/${fileId}`, token);
  if (debugLog) debugLog(`files/download/${fileId}: ${JSON.stringify(meta)}`);
  let url = meta.download_url || meta.url || meta.file_url || meta.presigned_url || meta.signed_url;

  if (!url) {
    try {
      const meta2 = await apiGet(`files/${fileId}`, token);
      if (debugLog) debugLog(`files/${fileId}: ${JSON.stringify(meta2)}`);
      url = meta2.download_url || meta2.url || meta2.file_url || meta2.presigned_url || meta2.signed_url;
      if (url) meta = meta2;
    } catch { /* ignore fallback failure */ }
  }

  if (!url) {
    // ChatGPT sometimes answers 200 with an error body instead of a download URL
    const why = [meta.status, meta.error_code, meta.error_type, meta.error_message].filter(Boolean).join(" / ");
    throw new Error(`No download_url${why ? `: ${why}` : ` (keys: ${Object.keys(meta).join(",")})`}`);
  }
  const { buffer, contentType } = await apiFetchBinary(url, token);
  let filename = meta.file_name || meta.name || fallbackName || fileId;
  if (!filename.includes(".") && contentType) {
    const mime = contentType.split(";")[0].trim();
    const ext  = MIME_TO_EXT[mime];
    if (ext) filename += ext;
  }
  return { filename, buffer };
}

// Downloaded image paths in a tool message (where generated images live)
function toolImagePaths(msg, fileMap) {
  const paths = [];
  for (const part of msg.content?.parts || []) {
    if (part?.content_type !== "image_asset_pointer" || !part.asset_pointer) continue;
    const match = part.asset_pointer.match(/^(?:file-service|sediment):\/\/(.+)$/);
    if (match && fileMap[match[1]]) paths.push(fileMap[match[1]]);
  }
  return paths;
}

// Per-conversation fileId → relative path map, saved next to the downloaded files
const FILEMAP_NAME = "_filemap.json";
function readFileMap(dir) {
  try { return JSON.parse(readFileSync(join(dir, FILEMAP_NAME), "utf8")); } catch { return {}; }
}
// Image/attachment refs not yet on disk (citations excluded: they often can't be downloaded).
// A null entry in the map means "gave up after repeated failures" and counts as handled.
function missingFileRefs(convo, convFilesDirFull) {
  const map = readFileMap(convFilesDirFull);
  return extractFileReferences(convo).filter((r) =>
    r.type !== "citation" &&
    !(r.fileId in map && (map[r.fileId] === null || existsSync(join(convFilesDirFull, basename(map[r.fileId]))))));
}

// Timestamps come as epoch seconds (conversation) or ISO strings (list): normalise to ms
function timeMs(t) {
  if (typeof t === "number") return t > 1e10 ? t : t * 1000;
  if (typeof t === "string") return Date.parse(t) || 0;
  return 0;
}

// Guess a file extension from its first bytes (dump files are stored as .dat)
function sniffExt(buf) {
  const h = buf.subarray(0, 12).toString("latin1");
  if (h.startsWith("\x89PNG")) return ".png";
  if (buf[0] === 0xff && buf[1] === 0xd8) return ".jpg";
  if (h.startsWith("GIF8")) return ".gif";
  if (h.startsWith("RIFF") && h.slice(8, 12) === "WEBP") return ".webp";
  if (h.startsWith("%PDF")) return ".pdf";
  if (h.startsWith("PK")) return ".zip";
  return "";
}

// Official ChatGPT data export ("Export data" in settings): files are stored as <fileId>.dat,
// with original names in conversation_asset_file_names.json. Used to avoid API downloads.
function openDump(dumpDir) {
  if (!dumpDir || !existsSync(dumpDir)) return null;
  let names = {};
  try { names = JSON.parse(readFileSync(join(dumpDir, "conversation_asset_file_names.json"), "utf8")); } catch {}
  const dats = new Set(readdirSync(dumpDir).filter((f) => f.endsWith(".dat")));
  libraryIndex = new Map();
  try {
    for (const f of JSON.parse(readFileSync(join(dumpDir, "library_files.json"), "utf8"))) {
      const lib = JSON.stringify(f.id ?? "").match(/libfile_[0-9a-f]+/)?.[0];
      if (lib && f.file_id) libraryIndex.set(lib, { fileId: f.file_id, name: f.file_name || f.normalized_name || lib,
        deleted: f.deleted_at != null && f.deleted_at !== "None" });
    }
  } catch { /* older exports have no library list */ }
  return {
    dir: dumpDir,
    fileCount: dats.size,
    // → { filename, buffer } or null when the dump doesn't have this file
    get(fileId, fallbackName) {
      const dat = `${fileId}.dat`;
      if (!dats.has(dat)) return null;
      const buffer = readFileSync(join(dumpDir, dat));
      let filename = names[dat] || fallbackName || fileId;
      if (!/\.[a-z0-9]{2,5}$/i.test(filename)) filename += sniffExt(buffer);
      return { filename, buffer };
    },
    // One conversation from the export (no tool/code messages, but all visible text), or null
    conversation(id) {
      for (const f of readdirSync(dumpDir).filter((f) => /^conversations(-\d+)?\.json$/.test(f))) {
        try {
          const c = JSON.parse(readFileSync(join(dumpDir, f), "utf8")).find((c) => (c.id || c.conversation_id) === id);
          if (!c) continue;
          // The export only keeps each node's parent (children lists are empty): rebuild them
          const mapping = c.mapping || {};
          for (const n of Object.values(mapping)) n.children = [];
          for (const [nid, n] of Object.entries(mapping)) if (n.parent && mapping[n.parent]) mapping[n.parent].children.push(nid);
          return c;
        } catch { /* skip unreadable part */ }
      }
      return null;
    },
    // conversation id → title, for the completeness report
    conversations() {
      const out = new Map();
      for (const f of readdirSync(dumpDir).filter((f) => /^conversations(-\d+)?\.json$/.test(f))) {
        try { for (const c of JSON.parse(readFileSync(join(dumpDir, f), "utf8"))) out.set(c.id || c.conversation_id, c.title || "Untitled"); } catch {}
      }
      return out;
    },
  };
}

// ChatGPT says the file is gone or not allowed: retrying won't help
function isPermanentFileError(msg) {
  // "No download_url: error / file_not_found / …" = ChatGPT answered 200 but the file is deleted or expired
  // ace_pod_expired = the code run that made a sandbox file has ended: the file is gone
  return /^HTTP (403|404|410|422)\b|\/ (file_not_found|ace_pod_expired) \//.test(msg || "");
}

// Conversations with missing files, kept on disk across runs and processed first on restart
const PENDING_NAME     = "_pending-files.json";
// give up on a file after cfg().giveUpFileAfterRuns runs without success (settings file)
const UNAVAILABLE_NAME = "_unavailable-files.json"; // permanent record of files given up on
const LISTS_NAME       = "_lists.json";              // GPT/project/conversation lists, reused on restart
const LISTS_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;    // after this, ask ChatGPT for fresh lists

// ── Markdown converter ───────────────────────────────────────────────

function conversationToMarkdown(convo, fileMap = {}) {
  const title   = convo.title || "Untitled";
  const ct      = convo.create_time;
  const dateStr = ct
    ? new Date(ct * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC"
    : "";

  const lines   = [`# ${title}`, ""];
  const links   = connectorLinks(convo);
  if (dateStr) lines.push(`*${dateStr}*\n`);

  const mapping = convo.mapping || {};
  const rootId  = Object.keys(mapping).find((k) => mapping[k].parent == null);

  if (rootId) {
    const queue = [rootId];
    while (queue.length) {
      const nid  = queue.shift();
      const node = mapping[nid] || {};
      const msg  = node.message;
      if (msg?.content?.parts) {
        const role        = msg.author?.role || "unknown";
        const contentType = msg.content?.content_type || "text";
        if (role === "system") { queue.push(...(node.children || [])); continue; }
        if (role === "tool") {
          // Tool output is internal, except generated images (DALL·E / GPT-4o image gen)
          const imgs = toolImagePaths(msg, fileMap);
          if (imgs.length) lines.push(`## Assistant\n\n${imgs.map((p) => `![image](${mdUrl(p)})`).join("\n")}\n`);
          const atts = (msg.metadata?.attachments || []).filter((a) => a.id && attachmentHref(a, fileMap, links));
          if (atts.length) lines.push(`## Files used by a tool\n\n${atts.map((a) => `📎 [${a.name || "attachment"}](${mdUrl(attachmentHref(a, fileMap, links))})`).join("\n")}\n`);
          queue.push(...(node.children || []));
          continue;
        }
        if (role === "assistant" && contentType !== "text") { queue.push(...(node.children || [])); continue; }

        const textParts = [];
        for (const part of msg.content.parts) {
          if (typeof part === "string") {
            textParts.push(part);
          } else if (part?.content_type === "image_asset_pointer" && part.asset_pointer) {
            const match = part.asset_pointer.match(/^(?:file-service|sediment):\/\/(.+)$/);
            textParts.push(match && fileMap[match[1]] ? `![image](${mdUrl(fileMap[match[1]])})` : "[image]");
          } else {
            textParts.push(JSON.stringify(part));
          }
        }
        if (msg.metadata?.attachments) {
          for (const att of msg.metadata.attachments) {
            if (att.id && attachmentHref(att, fileMap, links)) {
              textParts.push(`\n📎 [${att.name || "attachment"}](${mdUrl(attachmentHref(att, fileMap, links))})`);
            }
          }
        }
        const text = localLibraryLinks(stripCitations(textParts.join("\n")), fileMap).trim();
        if (text) lines.push(`## ${role.charAt(0).toUpperCase() + role.slice(1)}\n\n${text}\n`);
      }
      queue.push(...(node.children || []));
    }
  }
  return lines.join("\n");
}

// ── HTML converter ───────────────────────────────────────────────────

function conversationToHtml(convo, fileMap = {}, allConversations = [], currentFname = "") {
  const title   = escapeHtml(convo.title || "Untitled");
  const ct      = convo.create_time;
  const dateStr = ct
    ? new Date(ct * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC"
    : "";

  const messages = [];
  const mapping  = convo.mapping || {};
  const links    = connectorLinks(convo);
  const rootId   = Object.keys(mapping).find((k) => mapping[k].parent == null);

  if (rootId) {
    const queue = [rootId];
    while (queue.length) {
      const nid  = queue.shift();
      const node = mapping[nid] || {};
      const msg  = node.message;
      if (msg?.content?.parts) {
        const role        = msg.author?.role || "unknown";
        const contentType = msg.content?.content_type || "text";
        if (role === "system") { queue.push(...(node.children || [])); continue; }

        const isInternal = role === "tool" ||
          (role === "assistant" && contentType !== "text") ||
          (role === "user" && contentType === "user_editable_context");

        const textParts  = [];
        const imageParts = [];
        for (const part of msg.content.parts) {
          if (typeof part === "string") {
            textParts.push(part);
          } else if (part?.content_type === "image_asset_pointer" && part.asset_pointer) {
            const match = part.asset_pointer.match(/^(?:file-service|sediment):\/\/(.+)$/);
            if (match && fileMap[match[1]]) imageParts.push(fileMap[match[1]]);
          }
        }
        const attachments = [];
        if (msg.metadata?.attachments) {
          for (const att of msg.metadata.attachments) {
            if (att.id && attachmentHref(att, fileMap, links)) {
              attachments.push({ name: att.name || "attachment", path: attachmentHref(att, fileMap, links) });
            }
          }
        }
        const text = localLibraryLinks(stripCitations(textParts.join("\n")), fileMap).trim();
        if (role === "tool" && imageParts.length) {
          // Generated images: show them as a visible assistant message, not hidden as tool output
          messages.push({ role: "assistant", text: "", images: imageParts, attachments: [], isInternal: false, contentType });
          if (text) messages.push({ role, text, images: [], attachments: [], isInternal, contentType });
        } else if (text || imageParts.length || attachments.length) {
          messages.push({ role, text, images: imageParts, attachments, isInternal, contentType });
        }
      }
      queue.push(...(node.children || []));
    }
  }

  const LOGO = `<svg viewBox="0 0 41 41" fill="none" xmlns="http://www.w3.org/2000/svg" width="24" height="24"><path d="M37.532 16.87a9.963 9.963 0 0 0-.856-8.184 10.078 10.078 0 0 0-10.855-4.835A9.964 9.964 0 0 0 18.306.5a10.079 10.079 0 0 0-9.614 6.977 9.967 9.967 0 0 0-6.664 4.834 10.08 10.08 0 0 0 1.24 11.817 9.965 9.965 0 0 0 .856 8.185 10.079 10.079 0 0 0 10.855 4.835 9.965 9.965 0 0 0 7.516 3.35 10.078 10.078 0 0 0 9.617-6.981 9.967 9.967 0 0 0 6.663-4.834 10.079 10.079 0 0 0-1.243-11.813ZM22.498 37.886a7.474 7.474 0 0 1-4.799-1.735c.061-.033.168-.091.237-.134l7.964-4.6a1.294 1.294 0 0 0 .655-1.134V19.054l3.366 1.944a.12.12 0 0 1 .066.092v9.299a7.505 7.505 0 0 1-7.49 7.496ZM6.392 31.006a7.471 7.471 0 0 1-.894-5.023c.06.036.162.099.237.141l7.964 4.6a1.297 1.297 0 0 0 1.308 0l9.724-5.614v3.888a.12.12 0 0 1-.048.103l-8.051 4.649a7.504 7.504 0 0 1-10.24-2.744ZM4.297 13.62A7.469 7.469 0 0 1 8.2 10.333c0 .068-.004.19-.004.274v9.201a1.294 1.294 0 0 0 .654 1.132l9.723 5.614-3.366 1.944a.12.12 0 0 1-.114.012L7.044 23.86a7.504 7.504 0 0 1-2.747-10.24Zm27.658 6.437-9.724-5.615 3.367-1.943a.121.121 0 0 1 .114-.012l8.048 4.648a7.498 7.498 0 0 1-1.158 13.528V21.36a1.293 1.293 0 0 0-.647-1.132v-.17Zm3.35-5.043c-.059-.037-.162-.099-.236-.141l-7.965-4.6a1.298 1.298 0 0 0-1.308 0l-9.723 5.614v-3.888a.12.12 0 0 1 .048-.103l8.05-4.645a7.497 7.497 0 0 1 11.135 7.763Zm-21.063 6.929-3.367-1.944a.12.12 0 0 1-.065-.092v-9.299a7.497 7.497 0 0 1 12.293-5.756 6.94 6.94 0 0 0-.236.134l-7.965 4.6a1.294 1.294 0 0 0-.654 1.132l-.006 11.225Zm1.829-3.943 4.33-2.501 4.332 2.5v5l-4.331 2.5-4.331-2.5V18Z" fill="currentColor"/></svg>`;

  const INTERNAL_LABELS = {
    multimodal_text: "File context", code: "Code", execution_output: "Output",
    computer_output: "Output", tether_browsing_display: "Web browsing",
    system_error: "Error", text: "Tool output",
  };

  const attachmentsHtml = (atts) => atts.length ? `<div class="attachments">${atts.map((a) =>
    `<a class="attachment" href="${escapeHtml(a.path)}" target="_blank"><span class="att-icon">📎</span><span class="att-name">${escapeHtml(a.name)}</span></a>`
  ).join("")}</div>` : "";
  const messagesHtml = messages.map((m) => {
    if (m.isInternal) {
      const label = INTERNAL_LABELS[m.contentType] || "Internal context";
      const b64   = Buffer.from(m.text, "utf8").toString("base64");
      return `<details class="thinking"><summary>${label}</summary><div class="thinking-content md-content" dir="auto" data-md="${b64}"></div></details>${attachmentsHtml(m.attachments)}`;
    }
    const roleClass = m.role === "user" ? "user" : "assistant";
    let content = "";
    if (m.role === "user") {
      content = `<div class="bubble" dir="auto">${escapeHtml(m.text).replace(/\n/g, "<br>")}</div>`;
    } else {
      const b64 = Buffer.from(m.text, "utf8").toString("base64");
      content = `<div class="avatar">${LOGO}</div><div class="content"><div class="md-content" dir="auto" data-md="${b64}"></div></div>`;
    }
    if (m.images.length) {
      content += `<div class="images">${m.images.map((s) =>
        `<a href="${escapeHtml(s)}" target="_blank"><img src="${escapeHtml(s)}" alt="image" loading="lazy"></a>`
      ).join("")}</div>`;
    }
    content += attachmentsHtml(m.attachments);
    return `<div class="message ${roleClass}">${content}</div>`;
  }).join("\n");

  const sidebarItems = allConversations.map((c) => {
    const cls  = c.fname === currentFname ? "sidebar-item active" : "sidebar-item";
    const href = encodeURIComponent(c.fname) + ".html";
    return `<a class="${cls}" href="${href}" title="${escapeHtml(c.title)}">${escapeHtml(c.title)}</a>`;
  }).join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/highlightjs/cdn-release/build/styles/github-dark.min.css">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #fff; color: #0d0d0d; line-height: 1.65; font-size: 16px; display: flex; height: 100vh; }
  .sidebar { width: 260px; min-width: 260px; height: 100vh; background: #f9f9f9; border-right: 1px solid #e5e5e5; overflow-y: auto; padding: 16px 0; flex-shrink: 0; position: sticky; top: 0; }
  .sidebar-header { padding: 8px 16px 16px; font-size: 14px; font-weight: 600; color: #6b6b6b; border-bottom: 1px solid #e5e5e5; margin-bottom: 8px; }
  .sidebar-item { display: block; padding: 8px 16px; font-size: 13px; color: #0d0d0d; text-decoration: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; border-radius: 8px; margin: 2px 8px; }
  .sidebar-item:hover { background: #ececec; }
  .sidebar-item.active { background: #e5e5e5; font-weight: 600; }
  .main { flex: 1; overflow-y: auto; }
  .header { max-width: 768px; margin: 0 auto; padding: 32px 24px 16px; border-bottom: 1px solid #e5e5e5; }
  .header h1 { font-size: 22px; font-weight: 600; }
  .header .date { font-size: 13px; color: #6b6b6b; margin-top: 4px; }
  .chat { max-width: 768px; margin: 0 auto; padding: 24px; }
  .message { margin-bottom: 24px; }
  .message.user { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
  .message.user .bubble { background: #f4f4f4; border-radius: 18px; padding: 10px 16px; max-width: 85%; white-space: pre-wrap; word-break: break-word; }
  .message.assistant { display: flex; gap: 12px; align-items: flex-start; }
  .message.assistant .avatar { width: 28px; height: 28px; border-radius: 50%; background: #00a67e; color: #fff; display: flex; align-items: center; justify-content: center; flex-shrink: 0; margin-top: 2px; }
  .message.assistant .content { flex: 1; min-width: 0; }
  .message.assistant .content h1, .message.assistant .content h2, .message.assistant .content h3 { margin: 16px 0 8px; font-weight: 600; }
  .message.assistant .content h1 { font-size: 20px; } .message.assistant .content h2 { font-size: 18px; } .message.assistant .content h3 { font-size: 16px; }
  .message.assistant .content p { margin: 8px 0; }
  .message.assistant .content ul, .message.assistant .content ol { margin: 8px 0; padding-left: 24px; }
  .message.assistant .content li { margin: 4px 0; }
  .message.assistant .content a { color: #1a7f64; }
  .message.assistant .content code { background: #f0f0f0; border-radius: 4px; padding: 2px 5px; font-family: monospace; font-size: 14px; }
  .message.assistant .content pre { margin: 12px 0; border-radius: 8px; overflow: hidden; }
  .message.assistant .content pre code { display: block; background: #0d0d0d; color: #f8f8f2; padding: 16px; overflow-x: auto; font-size: 13px; line-height: 1.5; }
  .code-block { position: relative; }
  .code-block .copy-btn { position: absolute; top: 8px; right: 8px; background: #333; border: none; color: #999; cursor: pointer; font-size: 12px; padding: 4px 10px; border-radius: 4px; opacity: 0; transition: opacity 0.2s; }
  .code-block:hover .copy-btn { opacity: 1; }
  .images img { max-width: 100%; border-radius: 8px; margin: 4px 0; display: block; }
  .message.user .images img { max-width: 300px; }
  .attachments { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 8px; }
  .attachment { display: inline-flex; align-items: center; gap: 8px; background: #f4f4f4; border: 1px solid #e5e5e5; border-radius: 8px; padding: 8px 12px; text-decoration: none; color: #0d0d0d; font-size: 14px; }
  .att-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 200px; }
  .thinking { margin-bottom: 24px; border-left: 3px solid #d4d4d4; padding-left: 16px; font-size: 14px; }
  .thinking summary { color: #8e8e8e; font-style: italic; cursor: pointer; padding: 4px 0; }
  .thinking-content { color: #6b6b6b; padding: 8px 0; font-style: italic; }
</style>
</head>
<body>
<nav class="sidebar"><div class="sidebar-header">Conversations</div>${sidebarItems}</nav>
<div class="main">
  <div class="header"><h1>${title}</h1>${dateStr ? `<div class="date">${dateStr}</div>` : ""}</div>
  <div class="chat">${messagesHtml}</div>
</div>
<script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"><\/script>
<script src="https://cdn.jsdelivr.net/gh/highlightjs/cdn-release/build/highlight.min.js"><\/script>
<script>
if (window !== window.top) { document.querySelector('.sidebar')?.remove(); }
document.addEventListener('DOMContentLoaded', () => {
  const renderer = new marked.Renderer();
  renderer.code = function({ text, lang }) {
    const hl = lang && hljs.getLanguage(lang) ? hljs.highlight(text, { language: lang }).value : hljs.highlightAuto(text).value;
    return '<div class="code-block"><button class="copy-btn" onclick="navigator.clipboard.writeText(this.nextElementSibling.querySelector(\\'code\\').textContent);this.textContent=\\'Copied!\\';setTimeout(()=>this.textContent=\\'Copy\\',1500)">Copy</button><pre><code class="hljs">' + hl + '</code></pre></div>';
  };
  marked.use({ renderer, breaks: true });
  document.querySelectorAll('.md-content').forEach(el => {
    try { el.innerHTML = marked.parse(decodeURIComponent(escape(atob(el.dataset.md)))); } catch(e) {}
  });
  const active = document.querySelector('.sidebar-item.active');
  if (active) active.scrollIntoView({ block: 'center', behavior: 'instant' });
});
<\/script>
</body>
</html>`;
}

// ── ZIP builder ──────────────────────────────────────────────────────

function crc32(buf) {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(files) {
  const entries = [];
  let offset = 0;
  for (const file of files) {
    const pathBuf = Buffer.from(file.path, "utf8");
    const data    = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, "utf8");
    const crc     = crc32(data);
    const header  = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(pathBuf.length, 26);
    entries.push({ header, pathBuf, data, crc, offset });
    offset += 30 + pathBuf.length + data.length;
  }
  const cdParts = [];
  for (const e of entries) {
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
    cd.writeUInt32LE(e.crc, 16); cd.writeUInt32LE(e.data.length, 20); cd.writeUInt32LE(e.data.length, 24);
    cd.writeUInt16LE(e.pathBuf.length, 28); cd.writeUInt32LE(e.offset, 42);
    cdParts.push(cd, e.pathBuf);
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd  = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  const parts = [];
  for (const e of entries) parts.push(e.header, e.pathBuf, e.data);
  parts.push(cdBuf, eocd);
  return Buffer.concat(parts);
}

// ── Project markdown converter ───────────────────────────────────────

function projectToMarkdown(proj) {
  const name         = proj.display?.name        || proj.name        || proj.title || "Untitled Project";
  const description  = proj.display?.description || proj.description || "";
  const instructions = proj.instructions || proj.system_prompt || "";
  const createdRaw   = proj.created_at;
  let created = "";
  if (createdRaw) {
    try {
      const d = typeof createdRaw === "number"
        ? new Date(createdRaw > 1e10 ? createdRaw : createdRaw * 1000)
        : new Date(createdRaw);
      created = isNaN(d) ? "" : d.toISOString().slice(0, 10);
    } catch { /* ignore */ }
  }
  let md = `# ${name}\n\n`;
  if (description)  md += `**Description:** ${description}\n\n`;
  if (created)      md += `**Created:** ${created}\n\n`;
  if (instructions) md += `## Instructions\n\n${instructions}\n\n`;
  return md;
}

// "GPTs used" section for a project: which custom GPTs answered in its saved chats.
// Each assistant message records the GPT that wrote it in metadata.gizmo_id.
function gptUsageSection(jsonDir, gptNames) {
  const usage = new Map(); // gizmoId → Map(fname → { title, answers })
  let files = [];
  try { files = readdirSync(jsonDir).filter((f) => f.endsWith(".json")); } catch { /* none saved yet */ }
  if (!files.length) return `## GPTs used\n\nNo chats of this project are saved yet.\n\n`;
  for (const f of files) {
    let convo;
    try { convo = JSON.parse(readFileSync(join(jsonDir, f), "utf8")); } catch { continue; }
    for (const node of Object.values(convo.mapping || {})) {
      const msg = node.message;
      const gid = msg?.metadata?.gizmo_id;
      if (!gid || gid.startsWith("g-p-") || msg.author?.role !== "assistant") continue;
      if (!usage.has(gid)) usage.set(gid, new Map());
      const chats = usage.get(gid);
      const key = f.slice(0, -5);
      if (!chats.has(key)) chats.set(key, { title: convo.title || "Untitled", answers: 0 });
      chats.get(key).answers++;
    }
  }
  let md = `## GPTs used\n\n`;
  if (!usage.size) return md + `No custom GPT answered in the ${files.length} saved chat(s) of this project.\n\n`;
  const total = (chats) => [...chats.values()].reduce((n, c) => n + c.answers, 0);
  for (const [gid, chats] of [...usage].sort((a, b) => b[1].size - a[1].size || total(b[1]) - total(a[1]))) {
    const name = gptNames.get(gid);
    md += `### ${name || gid}${name ? "" : " *(not one of your GPTs)*"}\n\n`;
    md += `${chats.size} chat(s), ${total(chats)} answer(s) · \`${gid}\`\n\n`;
    for (const [fname, c] of [...chats].sort((a, b) => b[1].answers - a[1].answers)) {
      md += `- [${c.title.replace(/[\[\]]/g, "")}](html/${encodeURIComponent(fname)}.html) — ${c.answers} answer(s)\n`;
    }
    md += "\n";
  }
  return md;
}

// ── GPT markdown converter ────────────────────────────────────────────

function gptToMarkdown(gizmo, files = []) {
  const display  = gizmo.display || {};
  const name     = display.name        || gizmo.name || "Untitled GPT";
  const desc     = display.description || "";
  const starters = display.prompt_starters || [];
  const tools    = gizmo.tools || [];
  const createdRaw = gizmo.created_at;
  let created = "";
  if (createdRaw) {
    try {
      const d = typeof createdRaw === "number"
        ? new Date(createdRaw > 1e10 ? createdRaw : createdRaw * 1000)
        : new Date(createdRaw);
      created = isNaN(d) ? "" : d.toISOString().slice(0, 10);
    } catch { /* ignore */ }
  }
  const visibility = gizmo.visibility || display.visibility || "";

  let md = `# ${name}\n\n`;
  if (desc)       md += `**Description:** ${desc}\n\n`;
  if (created)    md += `**Created:** ${created}\n\n`;
  if (visibility) md += `**Visibility:** ${visibility}\n\n`;

  if (gizmo.instructions) {
    md += `## Instructions\n\n${gizmo.instructions}\n\n`;
  }

  if (starters.length) {
    md += `## Conversation Starters\n\n`;
    for (const s of starters) md += `- ${s}\n`;
    md += "\n";
  }

  if (tools.length) {
    md += `## Tools\n\n`;
    for (const t of tools) md += `- ${t.type || t.name || JSON.stringify(t)}\n`;
    md += "\n";
  }

  if (files.length) {
    md += `## Knowledge files\n\n`;
    for (const f of files) md += f.path ? `- [${f.name}](${f.path})\n` : `- ${f.name} *(not available)*\n`;
    md += "\n";
  }

  return md;
}

// ── Export index (root index.html) ───────────────────────────────────

function extractHtmlTitle(htmlPath) {
  try {
    const fd  = openSync(htmlPath, "r");
    const buf = Buffer.alloc(256);
    const n   = readSync(fd, buf, 0, 256, 0);
    closeSync(fd);
    const m = buf.subarray(0, n).toString("utf8").match(/<title>([^<]*)<\/title>/);
    return m ? m[1] : basename(htmlPath, ".html");
  } catch { return basename(htmlPath, ".html"); }
}

function generateExportIndex(rootDir, allProjects) {
  const htmlDir    = join(rootDir, "html");
  const rootConvos = existsSync(htmlDir)
    ? readdirSync(htmlDir).filter((f) => f.endsWith(".html")).sort().reverse()
        .map((f) => ({ fname: f, title: extractHtmlTitle(join(htmlDir, f)) }))
    : [];

  const projects = (allProjects || []).map((proj) => {
    const safe        = sanitizeFilename(proj.name);
    const projDir     = join(rootDir, "projects", safe);
    const projHtmlDir = join(projDir, "html");
    const convos      = existsSync(projHtmlDir)
      ? readdirSync(projHtmlDir).filter((f) => f.endsWith(".html")).sort().reverse()
          .map((f) => ({ fname: f, title: extractHtmlTitle(join(projHtmlDir, f)) }))
      : [];
    const resDir    = join(projDir, "resources");
    const resources = existsSync(resDir)
      ? readdirSync(resDir).filter((f) => !f.startsWith(".")).sort()
      : [];
    const hasInfo   = existsSync(join(projDir, "project-info.md"));
    return { name: proj.name, safe, convos, resources, hasInfo };
  });

  writeFileSync(join(rootDir, "index.html"), buildExportIndexHtml(rootConvos, projects), "utf8");
}

function buildExportIndexHtml(rootConvos, projects) {
  const LOGO = `<svg viewBox="0 0 41 41" fill="none" xmlns="http://www.w3.org/2000/svg" width="20" height="20"><path d="M37.532 16.87a9.963 9.963 0 0 0-.856-8.184 10.078 10.078 0 0 0-10.855-4.835A9.964 9.964 0 0 0 18.306.5a10.079 10.079 0 0 0-9.614 6.977 9.967 9.967 0 0 0-6.664 4.834 10.08 10.08 0 0 0 1.24 11.817 9.965 9.965 0 0 0 .856 8.185 10.079 10.079 0 0 0 10.855 4.835 9.965 9.965 0 0 0 7.516 3.35 10.078 10.078 0 0 0 9.617-6.981 9.967 9.967 0 0 0 6.663-4.834 10.079 10.079 0 0 0-1.243-11.813ZM22.498 37.886a7.474 7.474 0 0 1-4.799-1.735c.061-.033.168-.091.237-.134l7.964-4.6a1.294 1.294 0 0 0 .655-1.134V19.054l3.366 1.944a.12.12 0 0 1 .066.092v9.299a7.505 7.505 0 0 1-7.49 7.496ZM6.392 31.006a7.471 7.471 0 0 1-.894-5.023c.06.036.162.099.237.141l7.964 4.6a1.297 1.297 0 0 0 1.308 0l9.724-5.614v3.888a.12.12 0 0 1-.048.103l-8.051 4.649a7.504 7.504 0 0 1-10.24-2.744ZM4.297 13.62A7.469 7.469 0 0 1 8.2 10.333c0 .068-.004.19-.004.274v9.201a1.294 1.294 0 0 0 .654 1.132l9.723 5.614-3.366 1.944a.12.12 0 0 1-.114.012L7.044 23.86a7.504 7.504 0 0 1-2.747-10.24Zm27.658 6.437-9.724-5.615 3.367-1.943a.121.121 0 0 1 .114-.012l8.048 4.648a7.498 7.498 0 0 1-1.158 13.528V21.36a1.293 1.293 0 0 0-.647-1.132v-.17Zm3.35-5.043c-.059-.037-.162-.099-.236-.141l-7.965-4.6a1.298 1.298 0 0 0-1.308 0l-9.723 5.614v-3.888a.12.12 0 0 1 .048-.103l8.05-4.645a7.497 7.497 0 0 1 11.135 7.763Zm-21.063 6.929-3.367-1.944a.12.12 0 0 1-.065-.092v-9.299a7.497 7.497 0 0 1 12.293-5.756 6.94 6.94 0 0 0-.236.134l-7.965 4.6a1.294 1.294 0 0 0-.654 1.132l-.006 11.225Zm1.829-3.943 4.33-2.501 4.332 2.5v5l-4.331 2.5-4.331-2.5V18Z" fill="currentColor"/></svg>`;

  const projectsHtml = projects.length ? `
    <div class="nav-section">
      <div class="nav-section-hdr">Projects</div>
      ${projects.map((p) => `
      <div class="nav-project">
        <button class="nav-proj-btn" onclick="toggleProj(this)">
          <svg class="folder-svg" viewBox="0 0 24 24" fill="currentColor" width="16" height="16"><path d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2z"/></svg>
          <span>${escapeHtml(p.name)}</span>
          <span class="chevron">▸</span>
        </button>
        <div class="nav-proj-items hidden">
          ${p.hasInfo ? `<a class="nav-item nav-meta" href="projects/${encodeURIComponent(p.safe)}/project-info.md" onclick="loadText(this,event)">📋 Project info</a>` : ""}
          ${p.resources.length ? `<div class="nav-sub-hdr">Resources</div>
          ${p.resources.map((r) => `<a class="nav-item nav-resource" href="projects/${encodeURIComponent(p.safe)}/resources/${encodeURIComponent(r)}" target="_blank">📎 ${escapeHtml(r)}</a>`).join("\n          ")}` : ""}
          ${p.convos.length ? `<div class="nav-sub-hdr">Conversations</div>` : ""}
          ${p.convos.map((c) => `<a class="nav-item" href="projects/${encodeURIComponent(p.safe)}/html/${encodeURIComponent(c.fname)}" onclick="loadFrame(this,event)">${escapeHtml(c.title)}</a>`).join("\n          ")}
        </div>
      </div>`).join("\n")}
    </div>` : "";

  const convosHtml = rootConvos.length ? `
    <div class="nav-section">
      <div class="nav-section-hdr">Recent chats</div>
      ${rootConvos.map((c) => `<a class="nav-item" href="html/${encodeURIComponent(c.fname)}" onclick="loadFrame(this,event)">${escapeHtml(c.title)}</a>`).join("\n      ")}
    </div>` : "";

  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ChatGPT Export</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0d0d0d;color:#ececec;display:flex;height:100vh;overflow:hidden}
.sidebar{width:260px;min-width:260px;height:100vh;background:#171717;display:flex;flex-direction:column;flex-shrink:0;border-right:1px solid #2a2a2a}
.sidebar-top{padding:12px 12px 10px;display:flex;align-items:center;gap:10px;border-bottom:1px solid #2a2a2a}
.sidebar-title{font-size:15px;font-weight:600}
.search-box{padding:8px 10px 4px}
.search-box input{width:100%;padding:7px 10px;background:#202020;border:1px solid #3a3a3a;border-radius:8px;color:#ececec;font-size:13px;outline:none}
.search-box input:focus{border-color:#555}
.search-box input::placeholder{color:#6b6b6b}
.sidebar-scroll{flex:1;overflow-y:auto;padding:4px 0 16px}
.sidebar-scroll::-webkit-scrollbar{width:4px}
.sidebar-scroll::-webkit-scrollbar-thumb{background:#3a3a3a;border-radius:2px}
.nav-section{padding:8px 0 4px}
.nav-section-hdr{font-size:12px;color:#8e8e8e;padding:6px 14px 4px;font-weight:500;letter-spacing:.02em}
.nav-project{margin:0}
.nav-proj-btn{display:flex;align-items:center;gap:8px;width:100%;padding:7px 10px 7px 14px;background:none;border:none;color:#adadad;font-size:14px;cursor:pointer;text-align:left;border-radius:8px;margin:1px 4px;width:calc(100% - 8px)}
.nav-proj-btn:hover{background:#2a2a2a;color:#ececec}
.folder-svg{flex-shrink:0;color:#8e8e8e}
.nav-proj-btn span:nth-child(2){flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.chevron{font-size:11px;color:#6b6b6b;transition:transform .15s;flex-shrink:0}
.chevron.open{transform:rotate(90deg)}
.nav-proj-items{padding-left:16px}
.nav-sub-hdr{font-size:10px;color:#6b6b6b;padding:6px 14px 2px;text-transform:uppercase;letter-spacing:.04em;font-weight:600}
.nav-resource{font-size:12px;color:#8e8e8e}
.nav-meta{font-size:12px;color:#8e8e8e;font-style:italic}
.nav-item{display:block;padding:5px 10px 5px 14px;font-size:13px;color:#adadad;text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;border-radius:6px;margin:1px 4px}
.nav-item:hover{background:#2a2a2a;color:#ececec}
.nav-item.active{background:#2a2a2a;color:#ececec;font-weight:500}
.hidden{display:none}
.content{flex:1;height:100vh;border:none;background:#fff}
.placeholder{flex:1;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:12px;color:#4a4a4a;font-size:14px}
</style></head>
<body>
<nav class="sidebar">
  <div class="sidebar-top">${LOGO}<span class="sidebar-title">ChatGPT Export</span></div>
  <div class="search-box"><input id="search" type="text" placeholder="Search conversations..." oninput="filterNav(this.value)"></div>
  <div class="sidebar-scroll" id="sidebar-scroll">
    ${projectsHtml}
    ${convosHtml}
  </div>
</nav>
<div id="placeholder" class="placeholder">
  ${LOGO.replace('width="20" height="20"', 'width="48" height="48" style="color:#3a3a3a"')}
  <span>Select a conversation</span>
</div>
<iframe id="frame" class="content" style="display:none"></iframe>
<script>
function toggleProj(btn){
  const items=btn.nextElementSibling;
  const ch=btn.querySelector('.chevron');
  items.classList.toggle('hidden');
  ch.classList.toggle('open');
}
function filterNav(q){
  const term=q.toLowerCase().trim();
  document.querySelectorAll('.nav-item').forEach(a=>{
    a.style.display=!term||a.textContent.toLowerCase().includes(term)?'':'none';
  });
  document.querySelectorAll('.nav-sub-hdr').forEach(h=>{
    const next=[];let s=h.nextElementSibling;
    while(s&&s.classList.contains('nav-item')){next.push(s);s=s.nextElementSibling;}
    h.style.display=next.some(a=>a.style.display!=='none')?'':'none';
  });
  document.querySelectorAll('.nav-project').forEach(p=>{
    const items=p.querySelector('.nav-proj-items');
    const btn=p.querySelector('.nav-proj-btn');
    const name=btn.querySelector('span:nth-child(2)').textContent.toLowerCase();
    const visKids=[...items.querySelectorAll('.nav-item')].some(a=>a.style.display!=='none');
    const nameMatch=term&&name.includes(term);
    p.style.display=!term||visKids||nameMatch?'':'none';
    if(term&&(visKids||nameMatch)){items.classList.remove('hidden');btn.querySelector('.chevron').classList.add('open');}
    else if(!term){items.classList.add('hidden');btn.querySelector('.chevron').classList.remove('open');}
  });
  document.querySelectorAll('.nav-section').forEach(s=>{
    const vis=[...s.querySelectorAll('.nav-item,.nav-project')].some(e=>e.style.display!=='none');
    s.style.display=vis?'':'none';
  });
}
function loadFrame(el,evt){
  evt&&evt.preventDefault();
  document.querySelectorAll('.nav-item').forEach(a=>a.classList.remove('active'));
  el.classList.add('active');
  document.getElementById('placeholder').style.display='none';
  const f=document.getElementById('frame');
  f.style.display='block';
  f.src=el.getAttribute('href');
  location.hash=encodeURIComponent(el.getAttribute('href'));
}
function loadText(el,evt){
  evt&&evt.preventDefault();
  document.querySelectorAll('.nav-item').forEach(a=>a.classList.remove('active'));
  el.classList.add('active');
  document.getElementById('placeholder').style.display='none';
  const f=document.getElementById('frame');
  f.style.display='block';
  fetch(el.getAttribute('href')).then(r=>r.text()).then(txt=>{
    const html='<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#1a1a1a;color:#e0e0e0;padding:32px 48px;max-width:800px;line-height:1.6}h1,h2,h3{color:#fff;margin:1.2em 0 .4em}h1{font-size:22px;border-bottom:1px solid #333;padding-bottom:8px}h2{font-size:18px}pre{background:#111;padding:12px;border-radius:6px;overflow-x:auto;font-size:13px}code{background:#222;padding:2px 5px;border-radius:3px;font-size:13px}ul,ol{padding-left:24px}li{margin:4px 0}blockquote{border-left:3px solid #444;padding-left:16px;color:#aaa;margin:12px 0}</style></head><body><pre style="white-space:pre-wrap">'+txt.replace(/</g,"&lt;")+'</pre></body></html>';
    f.srcdoc=html;
  });
  location.hash=encodeURIComponent(el.getAttribute('href'));
}
// Auto-expand project containing the active conversation (via hash)
function expandParentProject(link){
  const items=link.closest('.nav-proj-items');
  if(items){items.classList.remove('hidden');const ch=items.previousElementSibling?.querySelector('.chevron');if(ch)ch.classList.add('open');}
}
// Hash navigation
if(location.hash){
  const p=decodeURIComponent(location.hash.slice(1));
  const link=document.querySelector('.nav-item[href="'+p.replace(/"/g,'\\"')+'"]');
  if(link){expandParentProject(link);loadFrame(link);}
}
<\/script>
</body></html>`;
}

// ── Export logic ─────────────────────────────────────────────────────

async function runExport(token, outputDir, concurrency, createZip, keepAwake, exportOptions, sendEvent) {
  // Prevent macOS sleep during export
  // Kill any orphaned caffeinate from a previous run before starting a new one
  if (global._caffeinate) { try { global._caffeinate.kill(); } catch {} global._caffeinate = null; }
  let caffeinate = null;
  if (keepAwake) {
    try {
      if (process.platform === "darwin") {
        caffeinate = spawn("caffeinate", ["-dims"], { stdio: "ignore" });
      } else if (process.platform === "win32") {
        // Prevent sleep via SetThreadExecutionState (ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED)
        caffeinate = spawn("powershell", ["-NoProfile", "-Command",
          "$t=Add-Type -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint s);' -Name KA -PassThru; while($true){$t::SetThreadExecutionState(0x80000003);Start-Sleep 59}"],
          { stdio: "ignore", windowsHide: true });
      } else if (process.platform === "linux") {
        caffeinate = spawn("systemd-inhibit", ["--what=sleep:idle", "--who=chatgpt-exporter", "--why=Export running", "sleep", "86400"], { stdio: "ignore" });
      }
      if (caffeinate) global._caffeinate = caffeinate;
    } catch { /* ignore — keep-awake is optional */ }
  }
  try {
    const CONCURRENCY = Math.max(1, Math.min(10, concurrency || 5));
    const fmts        = { json: true, markdown: true, html: true, ...(exportOptions?.formats || {}) };
    const doGpts      = exportOptions?.gpts          !== false;
    const doProjs     = exportOptions?.projects      !== false;
    const doConvs     = exportOptions?.conversations !== false;
    const dateFromMs  = exportOptions?.dateFrom ? Date.parse(exportOptions.dateFrom)                         : 0;
    const dateToMs    = exportOptions?.dateTo   ? Date.parse(exportOptions.dateTo + "T23:59:59.999Z") : Infinity;
    const rootDir     = outputDir.startsWith("~")
      ? join(homedir(), outputDir.slice(1))
      : outputDir;
    const zipPath     = rootDir + ".zip";

    // ── Logging setup ─────────────────────────────────────────────────
    mkdirSync(rootDir, { recursive: true });
    const logsDir = join(rootDir, "logs");
    mkdirSync(logsDir, { recursive: true });
    const logTs   = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const logPath = join(logsDir, `export-${logTs}.log`);
    // Per-run log, plus logs/latest.log with the same content for the current run
    const latestLogPath = join(logsDir, "latest.log");
    writeFileSync(latestLogPath, "", "utf8");
    const log = (msg) => {
      const line = `[${new Date().toISOString()}] ${msg}\n`;
      appendFileSync(logPath, line, "utf8");
      try { appendFileSync(latestLogPath, line, "utf8"); } catch { /* non-fatal */ }
    };
    const kb = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

    log(`Export started — output: ${rootDir} — concurrency: ${CONCURRENCY}`);
    onConfigChange = (m) => { log(`CONFIG   ${m}`); try { sendEvent("status", m.charAt(0).toUpperCase() + m.slice(1)); } catch {} };
    nextBreakAt = 0;
    onOffline = (m) => { log(`OFFLINE  ${m}`); try { sendEvent("status", m); } catch { /* ignore */ } };
    onPace = (m) => { log(`PACE     ${m}`); try { sendEvent("status", m); } catch { /* ignore */ } };
    onBreak = (ms) => {
      const m = `Short break — ${Math.round(ms / 1000)}s`;
      log(`BREAK    ${m}`);
      try { sendEvent("status", m); } catch { /* ignore */ }
    };
    {
      const c = initConfig(rootDir);
      const line = `pause ${c.pauseBetweenRequestsSeconds}–${c.pauseBetweenRequestsSeconds + c.pauseRandomExtraSeconds}s · ` +
        `files ${c.filePauseSeconds}–${c.filePauseSeconds + c.filePauseRandomExtraSeconds}s · ` +
        (c.breakEveryMinutes > 0 ? `break ~${c.breakSeconds}s every ~${c.breakEveryMinutes} min · ` : "") +
        `rest ${c.restMinutes}–${c.restMinutes + c.restRandomExtraMinutes} min after ${c.restAfterRateLimits} rate limits in ${c.restWindowMinutes} min · ` +
        `${c.maxRetriesPerRequest} retries · give up files after ${c.giveUpFileAfterRuns} runs`;
      log(`CONFIG   ${join(rootDir, CONFIG_NAME)}: ${line}`);
      sendEvent("status", `Settings (${CONFIG_NAME} in the output folder, changes apply while running): ${line}`);
    }

    const _send = sendEvent;
    sendEvent = (type, data) => {
      _send(type, data);
      if      (type === "status")   log(`STATUS   ${data}`);
      else if (type === "progress") { const d = JSON.parse(data); log(`PROGRESS ${d.current}/${d.total} — ${d.title}`); }
      else if (type === "done")     { const d = JSON.parse(data); log(`DONE     ${d.succeeded} new · ${d.skipped} resumed · ${d.failed} failed · output: ${d.output}`); }
      else if (type === "error_msg") log(`ERROR    ${data}`);
    };

    // Emergency stop on 401/403 for the account: log it and tell the page
    abortReason = null;
    onAbort = (reason) => {
      log(`STOPPED  ${reason} — ChatGPT refused the account; no more requests in this run`);
      try { _send("status", `Stopped: ChatGPT refused the request (${reason}). Nothing more is sent. Check ChatGPT in your browser before restarting.`); } catch { /* ignore */ }
    };

    // Surface rate-limit cooldowns in the UI and main log (not just debug.log)
    onCooldown = (waitMs, attempt, longRest, req) => {
      const secs = Math.round(waitMs / 1000);
      const until = new Date(Date.now() + waitMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const msg  = longRest
        ? `Rate limit reached — resting ${Math.round(waitMs / 60000)} min until ${until} so ChatGPT's limit can reset`
        : `Rate limited by ChatGPT — pausing ${secs}s (retry ${attempt}/${cfg().maxRetriesPerRequest})`;
      const what = req ? ` [${req.type}: ${req.path}]` : "";
      log(`RATE     ${msg}${what}`);
      try { _send("status", msg); } catch { /* ignore */ }
    };

    const zipFiles = [];
    // Add or replace a ZIP entry (a retry rewrites files already added)
    const zipPut = (path, data) => {
      const i = zipFiles.findIndex((f) => f.path === path);
      if (i >= 0) zipFiles[i] = { path, data }; else zipFiles.push({ path, data });
    };
    // Conversations whose file downloads failed, retried once at the end of the run
    const retryQueue = [];
    // Same list on disk: { convId: { title, runs } }
    const pendingPath = join(rootDir, PENDING_NAME);
    let pending = {};
    try { pending = JSON.parse(readFileSync(pendingPath, "utf8")); } catch { /* none yet */ }
    const savePending = () => writeFileSync(pendingPath, JSON.stringify(pending, null, 2), "utf8");
    // Official data export, if given: files are copied from there instead of downloaded
    const dump = openDump(exportOptions?.dumpDir?.trim());
    let fromDump = 0, unavailableNow = 0;
    if (exportOptions?.dumpDir?.trim()) {
      log(dump ? `DUMP     using ${dump.dir} (${dump.fileCount} files)` : `DUMP     folder not found: ${exportOptions.dumpDir}`);
      if (dump) sendEvent("status", `Using official export: ${dump.dir} (${dump.fileCount} files) — matching files are copied, not downloaded`);
      if (!dump) sendEvent("status", `Official export folder not found: ${exportOptions.dumpDir} — downloading everything`);
    }
    // Files given up on: [{ convId, title, fileId, filename, type, error, runs, gaveUpAt, conversationFile }]
    const unavailablePath = join(rootDir, UNAVAILABLE_NAME);
    const recordUnavailable = (entries) => {
      let list = [];
      try { list = JSON.parse(readFileSync(unavailablePath, "utf8")); } catch { /* none yet */ }
      const known = new Set(list.map((e) => e.fileId));
      list.push(...entries.filter((e) => !known.has(e.fileId)));
      writeFileSync(unavailablePath, JSON.stringify(list, null, 2), "utf8");
    };

    // ── Saved lists: a restart reuses them instead of asking ChatGPT again ──
    // Kept until a run finishes completely; the next run after that re-checks ChatGPT
    // for new and changed chats. "Re-check ChatGPT" in the page forces a refresh.
    const listsPath = join(rootDir, LISTS_NAME);
    let lists = null;
    try { lists = JSON.parse(readFileSync(listsPath, "utf8")); } catch { /* none yet */ }
    if (lists && (exportOptions?.refreshLists || Date.now() - timeMs(lists.savedAt) > LISTS_MAX_AGE_MS)) {
      log(`LISTS    ${exportOptions?.refreshLists ? "refresh requested" : "saved lists are too old"} — asking ChatGPT again`);
      lists = null;
    }
    const reuse = !!lists;
    if (!lists) lists = { savedAt: new Date().toISOString() };
    const saveLists = (patch) => {
      Object.assign(lists, patch);
      writeFileSync(listsPath, JSON.stringify(lists), "utf8");
    };
    if (reuse) {
      log(`LISTS    reusing lists saved ${lists.savedAt} — no list requests to ChatGPT`);
      sendEvent("status", `Resuming with lists saved ${new Date(lists.savedAt).toLocaleString()} — nothing is fetched twice`);
    }

    // Files of a project or custom GPT ("knowledge" files). Already saved files are skipped;
    // failures go on the retry list, files that are gone into the unavailable record.
    // Returns [{ name, saved }] where saved is the file name in dir, or null.
    const saveGizmoFiles = async ({ files, gizmoId, kind, name, dir, zipDir, status }) => {
      const result = [];
      if (!files.length) return result;
      mkdirSync(dir, { recursive: true });
      const resMap = readFileMap(dir); // fileId → saved name (null = gave up)
      const saveResMap = () => writeFileSync(join(dir, FILEMAP_NAME), JSON.stringify(resMap, null, 2), "utf8");
      for (let fi = 0; fi < files.length; fi++) {
        const f = files[fi];
        const rawId    = f.file_id || f.id || "";
        const fileId   = rawId.startsWith("file") ? rawId : `file-${rawId}`;
        const fileName = f.name || f.filename || rawId;
        const pKey     = `proj:${fileId}`;
        if (fileId in resMap && (resMap[fileId] === null || existsSync(join(dir, resMap[fileId])))) {
          if (createZip && resMap[fileId]) zipPut(`${zipDir}/${resMap[fileId]}`, readFileSync(join(dir, resMap[fileId])));
          result.push({ name: fileName, saved: resMap[fileId] });
          continue;
        }
        sendEvent("status", status(fi + 1, files.length, fileName));
        let local = null;
        try {
          local = dump?.get(fileId, fileName);
          if (local) fromDump++;
          const { buffer, filename: dlName } = local || await downloadFile(fileId, token, fileName, null, gizmoId);
          const safe = safeFileName(dlName || fileName);
          writeFileSync(join(dir, safe), buffer);
          zipPut(`${zipDir}/${safe}`, buffer);
          resMap[fileId] = safe; saveResMap();
          if (pKey in pending) { delete pending[pKey]; savePending(); }
          log(`FILEOK   ${kind.toLowerCase()} "${name}" ${safe} (${kb(buffer.length)}) — ${local ? "copied from official export" : "downloaded"} [${fileId}]`);
          result.push({ name: fileName, saved: safe });
          if (!local) await sleep(delayMs("file"));
        } catch (e) {
          if (abortReason) throw e;
          if (!local) await sleep(delayMs("file")); // a failed request counts against the limit too
          log(`FILEFAIL ${kind.toLowerCase()} "${name}" ${fileName} (${fileId}): ${e.message}`);
          const runs = isPermanentFileError(e.message) ? cfg().giveUpFileAfterRuns : (pending[pKey]?.runs || 0) + 1;
          if (runs >= cfg().giveUpFileAfterRuns) {
            recordUnavailable([{ convId: null, title: `${kind}: ${name}`, fileId, filename: fileName, type: `${kind.toLowerCase()}-file`,
              error: e.message, runs, gaveUpAt: new Date().toISOString(), conversationFile: null }]);
            resMap[fileId] = null; saveResMap();
            delete pending[pKey];
            log(`GAVEUP   ${kind.toLowerCase()} "${name}" file ${fileName}: ${e.message} — recorded in ${UNAVAILABLE_NAME}`);
          } else {
            pending[pKey] = { title: `${kind}: ${name} — ${fileName}`, runs };
          }
          savePending();
          result.push({ name: fileName, saved: null });
        }
      }
      return result;
    };

    // Save one GPT's knowledge files and its .md (uses only saved data, no list requests)
    const gptsDir = join(rootDir, "gpts");
    const writeGpt = async ({ id, name, fname, files, full }) => {
      const saved = await saveGizmoFiles({
        files, gizmoId: id, kind: "GPT", name, dir: join(gptsDir, fname), zipDir: `gpts/${fname}`,
        status: (i, n, f) => `GPT "${name}" — downloading knowledge file ${i}/${n}: ${f}`,
      });
      const mdStr = gptToMarkdown(full, saved.map((x) => ({ ...x, path: x.saved && `${encodeURIComponent(fname)}/${encodeURIComponent(x.saved)}` })));
      writeFileSync(join(gptsDir, `${fname}.md`), mdStr, "utf8");
      zipPut(`gpts/${fname}.md`, mdStr);
      log(`GPT      "${name}" saved — ${files.length} knowledge file(s), ${saved.filter((x) => x.saved).length} on disk`);
    };

    // ── Export GPTs ──────────────────────────────────────────────────
    let gptCount = 0;
    if (doGpts && reuse && lists.gptsDone) {
      gptCount = lists.gptCount || 0;
      log(`GPT      already exported in this round (${gptCount}) — skipped`);
      // Retry knowledge files that failed earlier, from the saved GPT data
      for (const rec of lists.gptRecords || []) {
        const hasPending = rec.files.some((f) => {
          const raw = f.file_id || f.id || ""; return `proj:${raw.startsWith("file") ? raw : `file-${raw}`}` in pending;
        });
        if (hasPending) { try { await writeGpt(rec); } catch (e) { log(`GPT      "${rec.name}" retry failed: ${e.message}`); } }
      }
    } else if (doGpts) {
      const gptRecords = [];
      try {
        sendEvent("status", "Fetching your GPTs...");
        mkdirSync(gptsDir, { recursive: true });
        let cursor = null;
        while (true) {
          const qs   = `limit=20${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`;
          const data = await retryOn429(() => debugFetch(`${API_BASE_PUB}/gizmos/discovery/mine?${qs}`, {
            headers: { ...HEADERS, Authorization: `Bearer ${token}` },
          }), `${API_BASE_PUB}/gizmos/discovery/mine?${qs}`).then(async (r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r.json();
          });
          const items = data.list?.items || data.items || data.gizmos || (Array.isArray(data) ? data : []);
          if (!items.length) break;
          for (const item of items) {
            const gizmo  = item.resource?.gizmo || item.gizmo || item;
            const id     = gizmo.id || "";
            const name   = gizmo.display?.name || gizmo.name || id;
            const safe   = sanitizeFilename(name);
            const fname  = `${safe}_${id.slice(0, 8)}`;
            // Full details incl. knowledge files (the list only has a summary)
            let detail = null;
            try { detail = await apiGet(`gizmos/${id}`, token); await sleep(delayMs()); }
            catch (e) { log(`GPT      "${name}" details failed: ${e.message}`); }
            const full  = detail?.gizmo ? { ...gizmo, ...detail.gizmo } : gizmo;
            const files = detail?.files || item.resource?.files || item.files || gizmo.files || [];
            const jsonStr = JSON.stringify(detail || item, null, 2);
            writeFileSync(join(gptsDir, `${fname}.json`), jsonStr, "utf8");
            zipPut(`gpts/${fname}.json`, jsonStr);
            const rec = { id, name, fname, files, full };
            gptRecords.push(rec);
            await writeGpt(rec);
            gptCount++;
          }
          cursor = data.list?.cursor || data.cursor || data.next_cursor || null;
          if (!cursor) break;
          await sleep(delayMs());
        }
        sendEvent("status", `Exported ${gptCount} GPT(s).`);
        log(`GPT export done — ${gptCount} GPT(s)`);
        saveLists({ gptsDone: true, gptCount, gptRecords });
      } catch (e) {
        log(`GPT export skipped: ${e.message}`);
      }
    }

    // ── Fetch projects ────────────────────────────────────────────────
    const allProjects = [];
    const cachedProjects = reuse && Array.isArray(lists.projects);
    if (doProjs && cachedProjects) {
      allProjects.push(...lists.projects);
      log(`LISTS    ${allProjects.length} project(s) from saved list`);
    } else if (doProjs) {
      try {
        sendEvent("status", "Fetching projects...");
        let cursor = null;
        while (true) {
          const qs   = `owned_only=true&conversations_per_gizmo=0&limit=20${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`;
          const data = await retryOn429(() => debugFetch(`${API_BASE}/gizmos/snorlax/sidebar?${qs}`, {
            headers: { ...HEADERS, Authorization: `Bearer ${token}` },
          }), `${API_BASE}/gizmos/snorlax/sidebar?${qs}`).then(async (r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r.json();
          });
          const items = data.list?.items || data.items || [];
          if (!items.length) break;
          for (const item of items) {
            const wrapper = item.resource?.gizmo || item.gizmo || item;
            const gizmo   = wrapper.gizmo || wrapper;
            const gizmoId = gizmo.id || "";
            if (!gizmoId.startsWith("g-p-")) continue;
            const name  = gizmo.display?.name || gizmo.name || gizmoId;
            const files = wrapper.files || [];
            allProjects.push({ gizmoId, name, gizmo, files });
            sendEvent("status", `Found project: ${name}`);
          }
          cursor = data.list?.cursor || data.cursor || null;
          if (!cursor) break;
          await sleep(delayMs());
        }
      } catch (e) {
        log(`Projects fetch skipped: ${e.message}`);
      }
    }

    if (doProjs && !cachedProjects) saveLists({ projects: allProjects });

    // ── Map project conversation IDs → projectName ───────────────────
    // Done before the main conversation fetch so projectName is assigned
    // in a single pass (O(1) map lookup instead of O(n) find).
    const projectConvMap   = new Map(); // convId → projectName
    const projectConvExtra = [];        // convs only in project lists, not in main endpoint
    const cachedProjConvs = reuse && lists.projectConvMap;
    if (doProjs && doConvs && cachedProjConvs) {
      for (const [id, name] of Object.entries(lists.projectConvMap)) projectConvMap.set(id, name);
      projectConvExtra.push(...(lists.projectConvExtra || []));
    } else if (doProjs && doConvs && allProjects.length) {
      const seen = new Set();
      for (const proj of allProjects) {
        const projName = proj.name;
        sendEvent("status", `Fetching conversations for: ${projName}...`);
        let cur = null;
        while (true) {
          try {
            const qs   = `limit=50${cur ? "&cursor=" + encodeURIComponent(cur) : ""}`;
            const data = await apiGet(`gizmos/${proj.gizmoId}/conversations?${qs}`, token);
            const items = data.items || data.conversations || [];
            if (!items.length) break;
            for (const c of items) {
              projectConvMap.set(c.id, projName);
              if (!seen.has(c.id)) { seen.add(c.id); projectConvExtra.push({ ...c, projectName: projName }); }
            }
            cur = data.cursor || data.next_cursor || null;
            if (!cur) break;
            await sleep(delayMs());
          } catch { break; }
        }
      }
    }

    if (doProjs && doConvs && !cachedProjConvs && allProjects.length) {
      saveLists({ projectConvMap: Object.fromEntries(projectConvMap), projectConvExtra });
    }

    // ── Export project metadata + resources ──────────────────────────
    if (doProjs) {
      try {
        for (let pi = 0; pi < allProjects.length; pi++) {
          const proj = allProjects[pi];
          const projName = proj.name;
          const projSafe = sanitizeFilename(projName);
          const projDir  = join(rootDir, "projects", projSafe);
          mkdirSync(projDir, { recursive: true });

          sendEvent("status", `Exporting project ${pi + 1}/${allProjects.length}: ${projName}`);

          const infoMd = projectToMarkdown(proj.gizmo);
          writeFileSync(join(projDir, "project-info.md"), infoMd, "utf8");
          zipFiles.push({ path: `projects/${projSafe}/project-info.md`, data: infoMd });
          // Raw project data (instructions, settings, file list), so project-info.md can be re-rendered later
          const projJson = JSON.stringify(proj, null, 2);
          writeFileSync(join(projDir, "project.json"), projJson, "utf8");
          zipPut(`projects/${projSafe}/project.json`, projJson);

          try {
            await saveGizmoFiles({
              files: proj.files || [], gizmoId: proj.gizmoId, kind: "Project", name: projName,
              dir: join(projDir, "resources"), zipDir: `projects/${projSafe}/resources`,
              status: (i, n, f) => `Project ${pi + 1}/${allProjects.length} "${projName}" — downloading file ${i}/${n}: ${f}`,
            });
          } catch (e) { log(`PROJECT  "${projName}" files failed: ${e.message}`); }

          log(`PROJECT  "${projName}" exported`);
        }
        if (allProjects.length) sendEvent("status", `Exported ${allProjects.length} project(s).`);
      } catch (e) {
        log(`Projects export skipped: ${e.message}`);
      }
    }

    // ── Result accumulators ──────────────────────────────────────────
    let total             = 0;
    let newCount          = 0;
    let skipped           = 0;
    const failed          = [];
    let totalFiles        = 0;
    let failedFiles       = 0;
    const failedFileDetails = [];

    let listedConversations = []; // for the completeness report
    if (doConvs) {
      // ── Fetch all conversations ────────────────────────────────────
      let allConversations = [];
      if (reuse && Array.isArray(lists.conversations)) {
        allConversations = lists.conversations;
        log(`LISTS    ${allConversations.length} conversation(s) from saved list`);
      } else {
      sendEvent("status", "Fetching conversation list...");

      let offset = 0;
      while (true) {
        const data  = await apiGet(`conversations?offset=${offset}&limit=${PAGE_SIZE}`, token);
        const items = data.items || [];
        if (!items.length) break;
        // Assign projectName in one pass using the pre-built map
        allConversations.push(...items.map((c) => ({ ...c, projectName: projectConvMap.get(c.id) || null })));
        const fetchTotal = data.total || 0;
        sendEvent("status", `Fetching conversation list... ${allConversations.length}/${fetchTotal}`);
        offset += PAGE_SIZE;
        if (offset >= fetchTotal) break;
        await sleep(delayMs());
      }

      // Archived conversations are not in the normal list
      try {
        const known = new Set(allConversations.map((c) => c.id));
        let aOffset = 0, archivedCount = 0;
        while (true) {
          const data  = await apiGet(`conversations?offset=${aOffset}&limit=${PAGE_SIZE}&is_archived=true`, token);
          const items = data.items || [];
          if (!items.length) break;
          for (const c of items) {
            if (known.has(c.id)) continue;
            known.add(c.id); archivedCount++;
            allConversations.push({ ...c, projectName: projectConvMap.get(c.id) || null });
          }
          aOffset += PAGE_SIZE;
          if (aOffset >= (data.total || 0)) break;
          await sleep(delayMs());
        }
        log(`ARCHIVED ${archivedCount} archived conversation(s) added`);
        if (archivedCount) sendEvent("status", `Found ${archivedCount} archived conversation(s).`);
      } catch (e) { log(`ARCHIVED list failed: ${e.message}`); }

      saveLists({ conversations: allConversations });
      } // end fetch conversation list

      // Add any project conversations not present in the main endpoint
      if (projectConvExtra.length) {
        const mainIds = new Set(allConversations.map((c) => c.id));
        for (const c of projectConvExtra) {
          if (!mainIds.has(c.id)) allConversations.push(c);
        }
      }

      // ── Date filter ────────────────────────────────────────────────
      if (dateFromMs > 0 || dateToMs < Infinity) {
        const before = allConversations.length;
        allConversations = allConversations.filter((c) => {
          const ct = c.create_time;
          const ms = typeof ct === "number" ? (ct > 1e10 ? ct : ct * 1000) : Date.parse(ct || 0);
          return ms >= dateFromMs && ms <= dateToMs;
        });
        log(`Date filter [${exportOptions?.dateFrom || "*"} → ${exportOptions?.dateTo || "*"}]: ${before} → ${allConversations.length}`);
        sendEvent("status", `Date filter: ${allConversations.length} conversations in range.`);
      }

      // Conversations with missing files from earlier runs go first
      const pendingIds = Object.keys(pending).filter((k) => !k.startsWith("proj:"));
      if (pendingIds.length) {
        const isPending = (c) => c.id in pending;
        allConversations = [...allConversations.filter(isPending), ...allConversations.filter((c) => !isPending(c))];
        log(`PENDING  ${pendingIds.length} conversation(s) with missing files from earlier runs — processing first`);
        sendEvent("status", `Retrying ${pendingIds.length} conversation(s) with missing files first...`);
      }

      total = allConversations.length;
      listedConversations = allConversations;

      if (total > 0) {
        sendEvent("status", `Found ${total} conversations. Starting download...`);

        const jsonDir  = join(rootDir, "json");
        const mdDir    = join(rootDir, "markdown");
        const htmlDir  = join(rootDir, "html");
        const filesDir = join(rootDir, "files");
        mkdirSync(jsonDir,  { recursive: true });
        if (fmts.markdown) mkdirSync(mdDir,    { recursive: true });
        if (fmts.html)     mkdirSync(htmlDir,  { recursive: true });
        mkdirSync(filesDir, { recursive: true });

        // Pre-compute conversation list per group so HTML sidebar is correct
        // even when generating HTML inline during download.
        const convosByGroup = {};
        for (const item of allConversations) {
          const key = item.projectName
            ? `projects/${sanitizeFilename(item.projectName)}`
            : "__root__";
          if (!convosByGroup[key]) convosByGroup[key] = [];
          const datePfxItem = safeDate(item.create_time) ? safeDate(item.create_time) + "_" : "";
          const s = sanitizeFilename(item.title || "Untitled");
          convosByGroup[key].push({ fname: `${datePfxItem}${s}_${item.id.slice(0, 8)}`, title: item.title || "Untitled" });
        }

        const startTime = Date.now();
        const sem = new Semaphore(CONCURRENCY);

        const tasks = allConversations.map((item) => async () => {
          await sem.acquire();
          try {
            if (abortReason) return; // stopped: don't touch anything else
            const { id: cid, title: rawTitle, projectName } = item;
            const title    = rawTitle || "Untitled";
            const safe     = sanitizeFilename(title);
            const d        = safeDate(item.create_time);
            const datePfx  = d ? d + "_" : "";
            const fname    = `${datePfx}${safe}_${cid.slice(0, 8)}`;
            const oldFname = `${safe}_${cid.slice(0, 8)}`; // pre-date format (backward compat)

            const baseDirParts = projectName ? ["projects", sanitizeFilename(projectName)] : [];
            const convJsonDir  = baseDirParts.length ? join(rootDir, ...baseDirParts, "json")     : jsonDir;
            const convMdDir    = baseDirParts.length ? join(rootDir, ...baseDirParts, "markdown") : mdDir;
            const convHtmlDir  = baseDirParts.length ? join(rootDir, ...baseDirParts, "html")     : htmlDir;
            const convFilesDir = baseDirParts.length ? join(rootDir, ...baseDirParts, "files")    : filesDir;
            const zipPrefix    = baseDirParts.length ? baseDirParts.join("/") + "/" : "";

            const jsonPath    = join(convJsonDir, `${fname}.json`);
            const oldJsonPath = join(convJsonDir, `${oldFname}.json`);

            // Helper: regenerate HTML if missing (uses existing JSON, no API call)
            const ensureHtml = (convo, fName) => {
              if (!fmts.html) return;
              const htmlPath = join(convHtmlDir, `${fName}.html`);
              if (!existsSync(htmlPath)) {
                try {
                  const groupKey = baseDirParts.length ? baseDirParts.join("/") : "__root__";
                  mkdirSync(convHtmlDir, { recursive: true });
                  writeFileSync(htmlPath, conversationToHtml(convo, {}, convosByGroup[groupKey] || [], fName), "utf8");
                } catch { /* non-fatal */ }
              }
            };

            // Resume: new-format file exists (and all its images/attachments are on disk)
            let needsFiles = false, changed = false;
            if (existsSync(jsonPath)) {
              try {
                const saved = JSON.parse(readFileSync(jsonPath, "utf8"));
                // Conversation got new messages since it was saved: fetch it again
                changed = timeMs(item.update_time) - timeMs(saved.update_time) > 1000;
                // Saved from the official export because ChatGPT failed: try for the full version again
                if (saved._savedFromOfficialExport) { changed = true; log(`FALLBACK "${title}" — trying ChatGPT again for the full version`); }
                if (changed) log(`UPDATED  "${title}" — changed since last export, fetching again`);
                else needsFiles = missingFileRefs(saved, join(convFilesDir, fname)).length > 0;
              } catch (e) {
                // Unreadable saved file (e.g. left empty by a failed write): fetch the chat again
                changed = true;
                log(`BROKEN   "${title}" — saved file unreadable (${e.message}), fetching again`);
              }
              if (needsFiles) log(`MISSING  "${title}" — downloading missing files (using saved JSON)`);
            }
            if (existsSync(jsonPath) && !needsFiles && !changed) {
              if (cid in pending) { delete pending[cid]; savePending(); }
              log(`SKIP     "${title}" — already complete`);
              ensureHtml(JSON.parse(readFileSync(jsonPath, "utf8")), fname);
              skipped++;
              const done = newCount + skipped + failed.length;
              if (skipped % 25 === 0 || done === total) {
                const elapsed = (Date.now() - startTime) / 1000 / 60;
                const rate    = elapsed > 0 ? Math.round(done / elapsed) : 0;
                sendEvent("progress", JSON.stringify({
                  current: done, total, title,
                  stats: `${newCount} new · ${skipped} resumed · ${failed.length} failed · ${rate}/min`,
                }));
              }
              return;
            }

            // Resume: old-format file exists — migrate to date-prefixed name, delete old files
            if (existsSync(oldJsonPath)) {
              try {
                const jsonStr = readFileSync(oldJsonPath, "utf8");
                const convo   = JSON.parse(jsonStr);
                mkdirSync(convJsonDir, { recursive: true });
                writeFileSync(jsonPath, jsonStr, "utf8");
                if (fmts.markdown) {
                  mkdirSync(convMdDir, { recursive: true });
                  writeFileSync(join(convMdDir, `${fname}.md`), conversationToMarkdown(convo, {}), "utf8");
                }
                ensureHtml(convo, fname);
                // Remove old-format files (json, md, html) to avoid duplicates
                try { unlinkSync(oldJsonPath); } catch {}
                try { unlinkSync(join(convMdDir,    `${oldFname}.md`));   } catch {}
                try { unlinkSync(join(convHtmlDir,  `${oldFname}.html`)); } catch {}
              } catch { /* non-fatal — fall through to fresh download */ }
              skipped++;
              const done1 = newCount + skipped + failed.length;
              if (skipped % 25 === 0 || done1 === total) {
                const el1 = (Date.now() - startTime) / 1000 / 60;
                const r1  = el1 > 0 ? Math.round(done1 / el1) : 0;
                sendEvent("progress", JSON.stringify({
                  current: done1, total, title,
                  stats: `${newCount} new · ${skipped} resumed · ${failed.length} failed · ${r1}/min`,
                }));
              }
              return;
            }

            // Resume: conversation was saved in root but now belongs to a project — migrate
            if (projectName) {
              const srcNew = join(jsonDir, `${fname}.json`);
              const srcOld = join(jsonDir, `${oldFname}.json`);
              const src    = existsSync(srcNew) ? srcNew : existsSync(srcOld) ? srcOld : null;
              if (src) {
                try {
                  const jsonStr  = readFileSync(src, "utf8");
                  const convo    = JSON.parse(jsonStr);
                  const srcFname = src === srcNew ? fname : oldFname;
                  mkdirSync(convJsonDir, { recursive: true });
                  writeFileSync(jsonPath, jsonStr, "utf8");
                  if (fmts.markdown) {
                    mkdirSync(convMdDir, { recursive: true });
                    writeFileSync(join(convMdDir, `${fname}.md`), conversationToMarkdown(convo, {}), "utf8");
                  }
                  ensureHtml(convo, fname);
                  // Remove from root folder
                  try { unlinkSync(src); } catch {}
                  try { unlinkSync(join(mdDir,   `${srcFname}.md`));   } catch {}
                  try { unlinkSync(join(htmlDir, `${srcFname}.html`)); } catch {}
                  log(`MIGRATE  "${title}" root → projects/${sanitizeFilename(projectName)}/`);
                } catch { /* non-fatal */ }
                skipped++;
                const done2 = newCount + skipped + failed.length;
                if (skipped % 25 === 0 || done2 === total) {
                  const el2 = (Date.now() - startTime) / 1000 / 60;
                  const r2  = el2 > 0 ? Math.round(done2 / el2) : 0;
                  sendEvent("progress", JSON.stringify({
                    current: done2, total, title,
                    stats: `${newCount} new · ${skipped} resumed · ${failed.length} failed · ${r2}/min`,
                  }));
                }
                return;
              }
            }

            // Only files are missing: reuse the saved JSON instead of fetching the conversation again
            let convo;
            if (needsFiles) convo = JSON.parse(readFileSync(jsonPath, "utf8"));
            else try { convo = await apiGet(`conversation/${cid}`, token); }
            catch (e) {
              // ChatGPT keeps failing on some very large chats (HTTP 500 "Request timeout"):
              // save the official export's version, and try for the full one on the next run
              const local = /^HTTP 5\d\d\b/.test(e.message) && dump?.conversation(cid);
              if (!local) throw e;
              convo = { ...local, conversation_id: cid, _savedFromOfficialExport: `ChatGPT failed (${e.message.slice(0, 80)}); official export version, without tool and code messages` };
              log(`FALLBACK "${title}" — ${e.message.slice(0, 80)}: saved from the official export instead`);
            }
            const jsonStr = JSON.stringify(convo, null, 2);

            // Download attached files
            const fileRefs  = extractFileReferences(convo);
            const convFilesDirFull = join(convFilesDir, fname);
            // Reuse files from an earlier run, so a resume only downloads what's missing
            const fileMap   = {};
            const usedNames = new Set();
            for (const [id, p] of Object.entries(readFileMap(convFilesDirFull))) {
              if (p === null) fileMap[id] = null; // gave up earlier
              else if (existsSync(join(convFilesDirFull, basename(p)))) { fileMap[id] = p; usedNames.add(basename(p)); }
            }
            const stillMissing = () => fileRefs.filter((r) => r.type !== "citation" && !(r.fileId in fileMap));

            // Download files not on disk yet; returns how many were fetched now
            const lastError = {}; // fileId → last download error, for the unavailable record
            const fileStats = { fromExport: 0, downloaded: 0 };
            const projectGizmoId = projectName ? allProjects.find((pr) => pr.name === projectName)?.gizmoId : null;
            const downloadMissing = async (isRetry) => {
              let got = 0;
              mkdirSync(convFilesDirFull, { recursive: true });
              for (const ref of fileRefs) {
                if (ref.fileId in fileMap) continue;
                if (!isRetry) totalFiles++;
                let local = null;
                try {
                  local = dump?.get(ref.fileId, ref.filename);
                  if (local) fromDump++;
                  let got1 = local;
                  if (!got1 && ref.type === "sandbox") got1 = await downloadSandboxFile(ref, token, cid);
                  if (!got1) {
                    try { got1 = await downloadFile(ref.fileId, token, ref.filename); }
                    catch (e) {
                      if (abortReason) throw e;
                      // Files in project chats are sometimes only reachable through the project
                      if (!(projectGizmoId && /^HTTP 403\b/.test(e.message))) throw e;
                      got1 = await downloadFile(ref.fileId, token, ref.filename, null, projectGizmoId);
                    }
                  }
                  const { filename: dlName, buffer } = got1;
                  const actualName = deduplicateFilename(safeFileName(dlName || ref.filename), usedNames);
                  fileStats[local ? "fromExport" : "downloaded"]++;
                  log(`FILEOK   "${title}" ${actualName} (${ref.type}, ${kb(buffer.length)}) — ${local ? "copied from official export" : "downloaded"} [${ref.fileId}]`);
                  writeFileSync(join(convFilesDirFull, actualName), buffer);
                  zipPut(`${zipPrefix}files/${fname}/${actualName}`, buffer);
                  fileMap[ref.fileId] = `../files/${fname}/${actualName}`;
                  // Record each file right away, so a stop mid-conversation doesn't re-download it
                  writeFileSync(join(convFilesDirFull, FILEMAP_NAME), JSON.stringify(fileMap, null, 2), "utf8");
                  got++;
                  if (isRetry) { failedFiles--; log(`RETRYOK  "${title}" ${ref.filename} (${ref.fileId})`); }
                  if (!local) await sleep(delayMs("file")); // only pause after real API calls
                } catch (e) {
                  if (abortReason) throw e;
                  if (!local) await sleep(delayMs("file")); // a failed request counts against the limit too
                  lastError[ref.fileId] = e.message;
                  if (isPermanentFileError(e.message)) {
                    // Gone on ChatGPT (e.g. expired code-interpreter output): record once, never retry
                    if (isRetry) failedFiles--;
                    unavailableNow++;
                    recordUnavailable([{ convId: cid, title, fileId: ref.fileId, filename: ref.filename, type: ref.type,
                      error: e.message, runs: 1, gaveUpAt: new Date().toISOString(),
                      conversationFile: jsonPath.slice(rootDir.length + 1) }]);
                    fileMap[ref.fileId] = null;
                    log(`GONE     "${title}" ${ref.filename} (${ref.fileId}): ${e.message} — recorded in ${UNAVAILABLE_NAME}`);
                    continue;
                  }
                  if (!isRetry) {
                    failedFiles++;
                    log(`FILEFAIL "${title}" ${ref.filename} (${ref.fileId}): ${e.message}`);
                  } else {
                    failedFileDetails.push(`"${title}": ${ref.filename} (${ref.fileId}): ${e.message}`);
                    log(`RETRYFAIL "${title}" ${ref.filename} (${ref.fileId}): ${e.message}`);
                  }
                }
              }
              writeFileSync(join(convFilesDirFull, FILEMAP_NAME), JSON.stringify(fileMap, null, 2), "utf8");
              return got;
            };

            // Write Markdown + HTML (again after a successful retry, so new images show up)
            const writeOutputs = () => {
              if (fmts.markdown) {
                const mdStr = conversationToMarkdown(convo, fileMap);
                mkdirSync(convMdDir, { recursive: true });
                writeFileSync(join(convMdDir, `${fname}.md`), mdStr, "utf8");
                zipPut(`${zipPrefix}markdown/${fname}.md`, mdStr);
              }
              if (fmts.html) {
                try {
                  const groupKey = baseDirParts.length ? baseDirParts.join("/") : "__root__";
                  mkdirSync(convHtmlDir, { recursive: true });
                  const htmlStr = conversationToHtml(convo, fileMap, convosByGroup[groupKey] || [], fname);
                  writeFileSync(join(convHtmlDir, `${fname}.html`), htmlStr, "utf8");
                  zipPut(`${zipPrefix}html/${fname}.html`, htmlStr);
                } catch { /* non-fatal */ }
              }
            };

            if (fileRefs.some((r) => !(r.fileId in fileMap))) await downloadMissing(false);
            if (stillMissing().length) {
              // One more try at the end of this run; stays on disk until it succeeds
              pending[cid] = { title, runs: pending[cid]?.runs || 0 };
              savePending();
              const giveUp = (runs) => {
                const now = new Date().toISOString();
                recordUnavailable(stillMissing().map((r) => ({
                  convId: cid, title, fileId: r.fileId, filename: r.filename, type: r.type,
                  error: lastError[r.fileId] || "unknown", runs, gaveUpAt: now,
                  conversationFile: jsonPath.slice(rootDir.length + 1),
                })));
                for (const r of stillMissing()) fileMap[r.fileId] = null;
                writeFileSync(join(convFilesDirFull, FILEMAP_NAME), JSON.stringify(fileMap, null, 2), "utf8");
              };
              retryQueue.push({ cid, title, downloadMissing, writeOutputs, stillMissing, giveUp });
            } else if (cid in pending) {
              delete pending[cid];
              savePending();
              log(`RESOLVED "${title}" — all files downloaded`);
            }

            // Write JSON (always — resume key + raw data)
            mkdirSync(convJsonDir, { recursive: true });
            writeFileSync(jsonPath, jsonStr, "utf8");
            if (fmts.json) zipPut(`${zipPrefix}json/${fname}.json`, jsonStr);

            writeOutputs();
            {
              const missing = stillMissing().length;
              const why = changed ? "updated on ChatGPT" : needsFiles ? "files were missing" : "new";
              log(`SAVED    "${title}" (${why}) → ${jsonPath.slice(rootDir.length + 1)} — ` +
                `${fileRefs.filter((r) => r.type !== "citation").length} file(s): ${fileStats.fromExport} from export, ` +
                `${fileStats.downloaded} downloaded, ${missing} missing${projectName ? ` · project "${projectName}"` : ""}`);
            }

            newCount++;
            const done    = newCount + skipped + failed.length;
            const elapsed = (Date.now() - startTime) / 1000 / 60;
            const rate    = elapsed > 0 ? Math.round(done / elapsed) : 0;
            sendEvent("progress", JSON.stringify({
              current: done, total, title,
              stats: `${newCount} new · ${skipped} resumed · ${failed.length} failed · ${rate}/min`,
            }));

            await sleep(delayMs()); // rate-limit only after an actual API call

          } catch (e) {
            if (abortReason) return; // not this conversation's fault; it stays as it was
            failed.push(item.title || "Untitled");
            console.error(`[error] "${item.title}": ${e.message}`);
            log(`FAILED   "${item.title}": ${e.message}`);
          } finally {
            sem.release(); // no sleep here — skipped items must not be delayed
          }
        });

        await Promise.all(tasks.map((t) => t()));
      } // end if (total > 0)
    } // end if (doConvs)

    // ── Retry failed file downloads (rate limits have usually eased by now) ──
    if (retryQueue.length && !abortReason) {
      log(`RETRY    ${retryQueue.length} conversation(s) with failed files`);
      for (let k = 0; k < retryQueue.length; k++) {
        const item = retryQueue[k];
        sendEvent("status", `Retrying failed files ${k + 1}/${retryQueue.length}: ${item.title}`);
        try {
          if (await item.downloadMissing(true)) item.writeOutputs();
        } catch (e) { log(`RETRYFAIL "${item.title}": ${e.message}`); }
        if (!item.stillMissing().length) {
          delete pending[item.cid];
        } else {
          const runs = (pending[item.cid]?.runs || 0) + 1;
          if (runs >= cfg().giveUpFileAfterRuns) {
            item.giveUp(runs);
            delete pending[item.cid];
            log(`GAVEUP   "${item.title}" — ${runs} runs without success, file(s) marked unavailable`);
          } else {
            pending[item.cid] = { title: item.title, runs };
          }
        }
        savePending();
      }
    }

    // ── Build ZIP (optional) ─────────────────────────────────────────
    if (createZip) {
      sendEvent("status", "Creating ZIP archive...");
      const zipBuf = buildZip(zipFiles);
      writeFileSync(zipPath, zipBuf);
    }

    // ── Completeness report: is every conversation and file accounted for? ──
    if (doConvs) {
      try {
        // Same location rules as the conversation loop above
        const jsonPathOf = (item) => {
          const d     = safeDate(item.create_time);
          const fname = `${d ? d + "_" : ""}${sanitizeFilename(item.title || "Untitled")}_${item.id.slice(0, 8)}`;
          const base  = item.projectName ? join(rootDir, "projects", sanitizeFilename(item.projectName)) : rootDir;
          return join(base, "json", `${fname}.json`);
        };
        const missingJson = listedConversations
          .filter((c) => !existsSync(jsonPathOf(c)))
          .map((c) => ({ id: c.id, title: c.title || "Untitled" }));
        let unavailable = [];
        try { unavailable = JSON.parse(readFileSync(unavailablePath, "utf8")); } catch {}
        const pendingKeys = Object.keys(pending);
        const listedIds   = new Set(listedConversations.map((c) => c.id));
        const inDumpOnly  = dump
          ? [...dump.conversations()].filter(([id]) => !listedIds.has(id)).map(([id, title]) => ({ id, title }))
          : null;
        const report = {
          generatedAt: new Date().toISOString(),
          // Chats only in the official export are deleted on ChatGPT: listed for information, not exported
          complete: !missingJson.length && !pendingKeys.length,
          conversationsListed: listedConversations.length,
          conversationsSaved: listedConversations.length - missingJson.length,
          conversationsMissing: missingJson,
          conversationsWithMissingFiles: pendingKeys.filter((k) => !k.startsWith("proj:")).map((k) => ({ id: k, ...pending[k] })),
          projectAndGptFilesMissing: pendingKeys.filter((k) => k.startsWith("proj:")).map((k) => ({ fileId: k.slice(5), ...pending[k] })),
          filesUnavailable: unavailable.length,
          filesCopiedFromDumpThisRun: fromDump,
          deletedChatsInOfficialExport: inDumpOnly,
        };
        writeFileSync(join(rootDir, "_report.json"), JSON.stringify(report, null, 2), "utf8");
        const summary = `Report: ${report.conversationsSaved}/${report.conversationsListed} conversations saved · ` +
          `${report.conversationsWithMissingFiles.length + report.projectAndGptFilesMissing.length} with missing files (retried next run) · ` +
          `${report.filesUnavailable} files unavailable` +
          (inDumpOnly?.length ? ` · ${inDumpOnly.length} deleted chats ignored` : "") +
          (report.complete ? " — COMPLETE" : " — see _report.json");
        log(`REPORT   ${summary}`);
        if (report.complete) {
          // Everything is saved: the next run asks ChatGPT for new and changed chats again
          try { unlinkSync(listsPath); log("LISTS    run complete — lists cleared, next run re-checks ChatGPT"); } catch {}
        }
        sendEvent("status", summary);
      } catch (e) { log(`REPORT   failed: ${e.message}`); }
    }

    // ── project-info.md: add which custom GPTs were used in each project ──
    if (doProjs && allProjects.length) {
      try {
        const gptNames = new Map();
        try {
          for (const f of readdirSync(gptsDir).filter((f) => f.endsWith(".json"))) {
            try {
              const d = JSON.parse(readFileSync(join(gptsDir, f), "utf8"));
              const g = d.gizmo || d.resource?.gizmo || d;
              if (g?.id) gptNames.set(g.id, g.display?.name || g.name || g.id);
            } catch { /* skip */ }
          }
        } catch { /* no GPTs exported */ }
        for (const proj of allProjects) {
          const projDir = join(rootDir, "projects", sanitizeFilename(proj.name));
          const infoMd  = projectToMarkdown(proj.gizmo) + gptUsageSection(join(projDir, "json"), gptNames);
          mkdirSync(projDir, { recursive: true });
          writeFileSync(join(projDir, "project-info.md"), infoMd, "utf8");
          zipPut(`projects/${sanitizeFilename(proj.name)}/project-info.md`, infoMd);
        }
        log(`GPTUSE   "GPTs used" written to project-info.md of ${allProjects.length} project(s)`);
      } catch (e) { log(`GPTUSE   failed: ${e.message}`); }
    }

    // ── Generate root index.html (always — acts as re-index on resume) ─
    if (fmts.html) {
      try {
        sendEvent("status", "Generating index.html...");
        generateExportIndex(rootDir, allProjects);
        log("INDEX    index.html written");
      } catch (e) { log(`INDEX    failed: ${e.message}`); }
    }

    if (abortReason) {
      sendEvent("error_msg", `Export stopped: ChatGPT refused the request (${abortReason}). ` +
        `Everything saved so far is kept. Check that ChatGPT works normally in your browser; ` +
        `if it does, paste a fresh session JSON and restart. If not, wait a day.`);
      return;
    }

    const projectCount = doProjs ? allProjects.length : 0;
    sendEvent("done", JSON.stringify({
      total,
      succeeded: newCount,
      skipped,
      failed: failed.length,
      failedTitles: failed,
      output: rootDir,
      zip: createZip ? zipPath : null,
      totalFiles,
      failedFiles,
      failedFileDetails,
      projects: projectCount,
      gpts: gptCount,
    }));

  } catch (e) {
    sendEvent("error_msg", `Export failed: ${e.message}`);
  } finally {
    if (caffeinate) { try { caffeinate.kill(); } catch { /* ignore */ } global._caffeinate = null; }
    onCooldown = null;     // reset cooldown hook for next run
    onConfigChange = null;
    onBreak = null;
    onPace = null;
    onOffline = null;
    onAbort = null;
    rateLimitHits = [];
    cooldownUntil = 0;
  }
}

// ── HTTP server ──────────────────────────────────────────────────────

const exportJobs = new Map(); // exportId → { events: [], done: false }

const server = createServer((req, res) => {
  // Serve UI
  if (req.method === "GET" && (req.url === "/" || req.url === "")) {
    const candidates = [
      join(__dirname, "public", "index.html"),
      join(dirname(process.execPath), "public", "index.html"),
      join(process.cwd(), "public", "index.html"),
    ];
    let html = null;
    for (const p of candidates) {
      try { html = readFileSync(p, "utf8"); break; } catch {}
    }
    if (html) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    } else {
      res.writeHead(500);
      res.end("Could not find public/index.html — place the 'public' folder next to the exe.");
    }

  // Start export
  } else if (req.method === "POST" && req.url === "/start-export") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let token, outputDir, concurrency, createZip, keepAwake, exportOptions;
      try {
        const parsed = JSON.parse(body);
        token         = parsed.token;
        outputDir     = parsed.outputDir   || join(homedir(), "Desktop", "chatgpt-export");
        concurrency   = parsed.concurrency || 5;
        createZip     = parsed.createZip   ?? false;
        keepAwake     = parsed.keepAwake   ?? true;
        exportOptions = parsed.exportOptions || {};
      } catch {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "Invalid JSON body" }));
        return;
      }
      if (!token) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "No token provided" }));
        return;
      }

      const exportId = randomUUID().slice(0, 8);
      exportJobs.set(exportId, { events: [], done: false });

      const sendEvent = (type, data) => {
        const job = exportJobs.get(exportId);
        if (job) job.events.push({ type, data: String(data).replace(/\n/g, "\\n") });
        // Terminal output
        if (type === "progress") {
          const d = JSON.parse(data);
          const pct = String(Math.round((d.current / d.total) * 100)).padStart(3);
          process.stdout.write(`\r[${pct}%] ${d.current}/${d.total}  ${(d.title || "").slice(0, 50).padEnd(50)}`);
        } else if (type === "status") {
          process.stdout.write(`\r\x1b[2K${data}\n`);
        } else if (type === "done") {
          const d = JSON.parse(data);
          process.stdout.write(`\r\x1b[2K`);
          console.log(`\n✓ Done — ${d.succeeded} new · ${d.skipped} resumed · ${d.failed} failed`);
          console.log(`  Saved to: ${d.output}\n`);
        } else if (type === "error_msg") {
          console.error(`\n✗ ${data}\n`);
        }
      };

      runExport(token, outputDir, concurrency, createZip, keepAwake, exportOptions, sendEvent).finally(() => {
        const job = exportJobs.get(exportId);
        if (job) job.done = true;
      });

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ exportId }));
    });

  // SSE progress stream
  } else if (req.method === "GET" && req.url.startsWith("/progress/")) {
    const exportId = req.url.split("/progress/")[1];
    const job      = exportJobs.get(exportId);
    if (!job) { res.writeHead(404); res.end(); return; }

    res.writeHead(200, {
      "Content-Type":  "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection":    "keep-alive",
    });

    let sent = 0;
    const interval = setInterval(() => {
      while (sent < job.events.length) {
        const evt = job.events[sent++];
        res.write(`event: ${evt.type}\ndata: ${evt.data}\n\n`);
      }
      if (job.done && sent >= job.events.length) {
        clearInterval(interval);
        exportJobs.delete(exportId);
        res.end();
      }
    }, 200);

    req.on("close", () => { clearInterval(interval); if (!res.writableEnded) res.end(); });

  // Platform config (default dir + platform name)
  } else if (req.method === "GET" && req.url === "/config") {
    const defaultDir = join(homedir(), "Desktop", "chatgpt-export");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ defaultDir, platform: process.platform }));

  // Debug log viewer
  } else if (req.method === "GET" && req.url === "/debug-log") {
    if (!DEBUG) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ enabled: false, message: "Start server with --debug to enable debug logging." }));
      return;
    }
    try {
      const content = existsSync(DEBUG_LOG) ? readFileSync(DEBUG_LOG, "utf8") : "(empty)";
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(content);
    } catch {
      res.writeHead(500);
      res.end("Could not read debug log.");
    }

  // Directory listing for in-browser folder picker
  } else if (req.method === "GET" && req.url.startsWith("/list-dir")) {
    try {
      const qs     = new URL(req.url, `http://${HOST}`).searchParams;
      const reqPath = qs.get("path") || homedir();
      const sep    = process.platform === "win32" ? "\\" : "/";
      const parent = reqPath.split(sep).slice(0, -1).join(sep) || sep;
      const entries = readdirSync(reqPath, { withFileTypes: true });
      const dirs = entries
        .filter(e => e.isDirectory() && !e.name.startsWith("."))
        .map(e => ({ name: e.name, path: join(reqPath, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));
      // On Windows, list drives if at root
      let drives = [];
      if (process.platform === "win32" && (reqPath === "" || reqPath.match(/^[A-Z]:\\?$/i))) {
        for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
          const d = `${letter}:\\`;
          try { readdirSync(d); drives.push({ name: d, path: d }); } catch {}
        }
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ path: reqPath, parent, dirs, drives }));
    } catch (e) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ path: homedir(), parent: homedir(), dirs: [], drives: [], error: e.message }));
    }

  // Create directory
  } else if (req.method === "POST" && req.url === "/create-dir") {
    let body = "";
    req.on("data", c => (body += c));
    req.on("end", () => {
      try {
        const { path } = JSON.parse(body);
        if (!path) throw new Error("No path provided");
        mkdirSync(path, { recursive: true });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, path }));
      } catch (e) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });

  } else {
    res.writeHead(404);
    res.end();
  }
});

// ── Start ────────────────────────────────────────────────────────────

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.error(`\nPort ${PORT} is already in use — server is probably already running.`);
    console.error(`Open http://${HOST}:${PORT} in your browser.\n`);
    process.exit(0);
  }
});

export function startServer() {
  const url = `http://${HOST}:${PORT}`;
  server.listen(PORT, HOST, () => {
    console.log(`\nChatGPT Exporter v2 running at ${url}`);
    console.log("Press Ctrl+C to stop.\n");
    try {
      if (process.platform === "win32") {
        // explorer.exe is more reliable than `start` in RDP/service contexts.
        // Note: explorer always exits with code 1 even on success — that's normal.
        spawn("explorer.exe", [url], { detached: true, stdio: "ignore" }).unref();
      } else if (process.platform === "darwin") {
        spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
      } else {
        spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
      }
    } catch {}
  });

  // Ensure caffeinate is killed on server exit
  process.on("SIGINT",  () => { if (global._caffeinate) try { global._caffeinate.kill(); } catch {} process.exit(0); });
  process.on("SIGTERM", () => { if (global._caffeinate) try { global._caffeinate.kill(); } catch {} process.exit(0); });
}

// Auto-start when run directly (node server.js or npm start)
startServer();
