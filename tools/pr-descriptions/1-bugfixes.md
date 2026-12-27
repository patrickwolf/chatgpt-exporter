# Fix missing generated images and broken file names

## Why
Exporting a large account (about 1,400 chats) showed four bugs that lose content or stop chats from being saved:

1. **Generated images are missing.** Images made by DALL·E or GPT-4o image generation are stored in `tool`-role messages. Both renderers skip tool messages, so the images are downloaded but never appear in the HTML or Markdown.
2. **Titles with line breaks can't be saved on Windows.** Some titles contain `\n`. `sanitizeFilename` keeps it, so writing the file fails (ENOENT) and the chat isn't exported.
3. **PDF page previews fail to download.** Pointers like `sediment://<hash>#file_…#p_0.….jpg` are page previews of an uploaded PDF or document. They can't be downloaded (HTTP 422 "Invalid file_id"), so every one of them costs a request and logs a failure. The document itself is already saved as an attachment.
4. **File names with folders fail.** Some names returned for downloads look like `user-…/mnt/data/page-1.png` (code interpreter files). Writing them fails with ENOENT.

## What changes
- Tool messages with images are shown as an assistant message with the images; other tool output stays hidden as before.
- `sanitizeFilename` replaces control characters (newlines, tabs) with a space.
- `extractFileReferences` skips image pointers containing `#`.
- New `safeFileName()` keeps only the last part of a name and keeps the extension when shortening. It's used for conversation files and project resources.

## How I tested
- An offline run against a fake ChatGPT API with a real conversation (3 generated images, 1 uploaded photo), plus a title with a newline, a page-preview pointer and a path-style file name. All 4 images show in both HTML and Markdown, the preview is never requested, and the file is saved as `page-1.png`.
- A real export of about 1,400 chats on Windows with these fixes.
