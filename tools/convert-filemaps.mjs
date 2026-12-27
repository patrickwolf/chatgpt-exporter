// Converts an archive made with the reliable-archive branch to the _filemap.json format of the
// upstream PRs (dogfood branch). Dry run by default; --apply writes, keeping each old map as
// _filemap.json.bak. Usage: node tools/convert-filemaps.mjs <archive folder> [--apply]
import { readdirSync, readFileSync, writeFileSync, copyFileSync, existsSync, statSync } from "node:fs";
import { join, basename } from "node:path";

const [root, flag] = process.argv.slice(2);
const apply = flag === "--apply";
if (!root || !existsSync(root)) { console.error("usage: node tools/convert-filemaps.mjs <archive folder> [--apply]"); process.exit(1); }

const maps = [];
const walk = (dir) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && e.name !== "logs") walk(join(dir, e.name));
    else if (e.name === "_filemap.json") maps.push(dir);
  }
};
walk(root);

let changed = 0, paths = 0, gaveUp = 0, missingOnDisk = 0;
for (const dir of maps) {
  const map = JSON.parse(readFileSync(join(dir, "_filemap.json"), "utf8"));
  const out = {};
  for (const [id, v] of Object.entries(map)) {
    if (v === null) { out[id] = { error: "given up by an earlier version", tries: 3, gone: true }; gaveUp++; }
    else if (typeof v === "string") {
      const name = basename(v.replace(/\\/g, "/")); // "../files/<chat>/x.png" → "x.png"
      if (name !== v) paths++;
      if (!existsSync(join(dir, name))) missingOnDisk++; // the new version downloads these again
      out[id] = name;
    } else out[id] = v; // already new format
  }
  if (JSON.stringify(out) !== JSON.stringify(map)) {
    changed++;
    if (apply) {
      copyFileSync(join(dir, "_filemap.json"), join(dir, "_filemap.json.bak"));
      writeFileSync(join(dir, "_filemap.json"), JSON.stringify(out, null, 2), "utf8");
    }
  }
}

// Chats with files but no map are not re-checked by the new version (see PR 3)
let noMap = 0;
for (const filesDir of [join(root, "files"), ...(existsSync(join(root, "projects")) ? readdirSync(join(root, "projects")).map((p) => join(root, "projects", p, "files")) : [])]) {
  if (!existsSync(filesDir)) continue;
  for (const d of readdirSync(filesDir)) if (statSync(join(filesDir, d)).isDirectory() && !existsSync(join(filesDir, d, "_filemap.json"))) noMap++;
}

console.log(`${maps.length} file maps found, ${changed} to convert (${paths} paths → names, ${gaveUp} given-up entries)`);
console.log(`${missingOnDisk} entries point to files not on disk (will be downloaded again)`);
console.log(`${noMap} chat file folders have no map (not re-checked by the new version)`);
console.log(apply ? "Converted. Old maps kept as _filemap.json.bak." : "Dry run: nothing written. Add --apply to convert.");
