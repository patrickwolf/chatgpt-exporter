# Stop the export when ChatGPT refuses the account

## Why
When the session expires or ChatGPT shows a bot check, every remaining request fails, and the export keeps sending them: on a large account, hundreds of refused requests in a row. That's pointless, and hammering an account that is being refused makes a real block more likely.

## What changes
- `debugFetch` checks each response. These stop the run:
  - a 401;
  - a 403 outside file downloads;
  - a 403 web page (`text/html`, a bot check).
- A JSON 403 on a single file download still only skips that file, as before.
- After a stop, no further request is sent: `debugFetch` throws at once.
- The run ends with a clear message ("ChatGPT refused the request (HTTP 401 on …), so the export stopped. Saved chats are kept. Log in to chatgpt.com again and paste a fresh session before restarting.").

## How I tested
An offline run against a fake API with 5 chats:
- a 401 on chat 3: 3 requests, then stop, with the message;
- a JSON 403 on one file: that file is skipped and the run completes;
- a 403 HTML page on a file: stop.

## Note for the resume PR
If the resume PR (`_filemap.json`) is merged too, a stopped run must not count as a failed try for the file being downloaded. That's one line in each file catch (`if (abortReason) throw e;`). I'll add it to whichever of the two is merged second.
