# Working on this repo

ChatGPT Exporter: a local Node.js tool that downloads a ChatGPT account's chats, projects, custom GPTs and files through ChatGPT's internal backend API (with the user's session token), and renders them to Markdown and HTML. See README.md for how it is run.

## Layout

- `server.js`: the downloader and its web UI backend (`public/index.html`). One file on purpose; it also still writes simple Markdown/HTML pages of its own.
- `tools/render.mjs`: the render step. Reads only local files (`json/`, `files/*/_filemap.json`, `project.json`, `gpts/`) and writes `markdown/`, `html/`, the index pages and project info. Never contacts ChatGPT.
- `tools/genui.mjs`: converts ChatGPT's card markup (`<card>`, `<row>`, `<badge>`, `{#each}`…) in answers to HTML and to Obsidian callouts.
- `tools/convert-filemaps.mjs`, `tools/pr-descriptions/`: helpers for the upstream pull requests.
- `bin/cli.js`: npx entry point. `export-chatgpt-console.js`: older browser-console exporter.

## Rules

- **No dependencies.** Only built-in Node.js modules (Node 18+, ES modules). The HTML pages load `marked` from `_assets/` (fallback: CDN).
- **Be gentle with ChatGPT.** Every request to ChatGPT goes through `apiGet` / `apiFetchBinary` (pacing, 429 retries, rests, stop on 401/403). Don't add request paths around them, don't lower the default pauses, and never send requests from tests.
- **Never fetch twice.** Anything downloaded is recorded right away (`_filemap.json` per chat, `_pending-files.json`, `_unavailable-files.json`), so a stop at any moment loses nothing and a restart repeats nothing. Keep that true for new kinds of files.
- **The official export and the user's archive are data, not scratch space.** Read the export, never write to it. Test on a copy.
- **No personal data in the repo** (chat content, names, paths of a real archive): the repo is public.
- New behaviour that changes what lands on disk goes in both places when it matters: the downloader (`extractFileReferences`, `downloadMissing`) for getting files, the renderer for showing them.

## Checking a change

- `node --check server.js` / `node --check tools/render.mjs`.
- Renderer: run it on a small copied archive (a few `json/` files with their `files/*/_filemap.json`, `project.json`, `gpts/*.json`) and look at the pages, e.g. with a headless browser screenshot.
- Downloader logic: test the pure parts (reference extraction, pacing) on saved JSON without network. Only the user runs real exports.
- New non-trivial logic (a parser, a branch that decides what to download) leaves one small check behind.

## Style

- Smallest change that fully solves the task; no options or abstractions nobody asked for.
- Comments say why, in one line. A known limit gets `// shortcut: <limit>, <when to upgrade>`.
- Log lines are fixed-width tags (`SAVED`, `FILEOK`, `GONE`, `RATE`, `PACE`…) followed by plain English, so `latest.log` reads as a story.
- User-facing text (UI, logs, page text) in plain English.
