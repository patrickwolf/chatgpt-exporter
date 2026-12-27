# Copy files from ChatGPT's official data export instead of downloading them

> Builds on #PR1 (bug fixes): export file names go through `safeFileName`. Please review the last commit; I'll rebase once #PR1 is merged.

## Why
On large accounts most of the export's time goes to file downloads, and that's what hits ChatGPT's rate limits. ChatGPT's own "Export data" (Settings → Data controls) already contains most uploaded files. In one real export, about 430 files came from there instead of the API.

The official export can't replace the API, though:
- its conversations lack tool and code messages, generated images and most message metadata (including project and GPT ids);
- so conversations still come from the API, and only files are taken from the export.

## What changes
- A new optional field in the page: "Official ChatGPT export folder", saved with the other preferences.
- The export stores files as `<fileId>.dat`, with original names in `conversation_asset_file_names.json`. At the start of `downloadFile`, the file is copied from there if it exists; otherwise it's downloaded as before. Because this is in `downloadFile`, it works for conversation files and project resources (and GPT files) with no other changes.
- Names from the export may contain folders and often lack an extension:
  - callers already keep only the last part (`safeFileName`), so a name can't write outside the folder;
  - the extension is guessed from the first bytes (PNG, JPEG, GIF, WebP, PDF, ZIP).
- The log and status show the folder used, how many files it has, and how many were copied.

## How I tested
- An offline run with a fake export folder containing 1 file whose name has folders and no extension. It's copied as `photo.png` with no request; the other file is downloaded.
- A real export using a real official export: about 430 files copied.
