# Resume downloads only the files that are still missing

> Builds on #PR1 (bug fixes). Please review the commits after it; I'll rebase once #PR1 is merged.

## Why
Resume skips a conversation as soon as its `.json` exists. A file that failed (rate limit, network, a temporary error) is never tried again, short of deleting the chat and fetching it again. On large accounts that means hundreds of missing images and attachments, with no way to tell which.

## What changes
Each files folder (per conversation, and project resources) keeps a small `_filemap.json`:
- `fileId → "name.png"` for a saved file;
- `fileId → { error, tries, gone }` for a failed one.

On a resume:
- A saved conversation with missing files gets only those files downloaded, from its saved JSON. There's no new conversation request, and its Markdown/HTML are rewritten with the new files.
- A failed file is tried again on the next run, up to 3 runs.
  - Gone for good only when ChatGPT says so: 404, 410, 422, or a 403 with ChatGPT's JSON answer.
  - A 429 doesn't count as a try.
  - A 403 web page (Cloudflare) or a bare 403 from an expired download link doesn't mark the file as gone.
- A saved file deleted on disk is downloaded again.
- Project resources already saved aren't downloaded again on every run.

Also:
- HTML regenerated on resume now keeps the images. It used to pass an empty file map.
- `npm test` runs `node server.js --selftest`: plain asserts on the give-up rules, using only built-in Node features.

Chats saved before this change (no `_filemap.json`) are left as they are, so existing exports don't re-download everything. Deleting a chat's `.json` exports it again.

## How I tested
- `npm test`. I also put back each old give-up bug in a copy of the code to check that the test catches it.
- An offline run over 4 runs against a fake API:
  - run 1: 1 good image, 1 failing once (500), 1 gone (404), 1 project file;
  - run 2: only the failed image is requested;
  - run 3: nothing is requested;
  - run 4: only an image deleted on disk is requested.
- The same design is used in a real export of about 1,400 chats: interrupted and restarted many times, nothing fetched twice.
