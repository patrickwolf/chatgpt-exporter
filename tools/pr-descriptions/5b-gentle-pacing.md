# Add a choosable, randomised pause between requests

## Why
ChatGPT allows a burst of requests (in my tests, roughly 1,000 in 20 minutes) and then only a few per minute. On large accounts the export then spends most of its time in 429 backoffs, retries pile up, and fast, evenly spaced requests look like a machine.

During a real export of about 1,400 chats:
- long rests after repeated 429s helped less each time (the windows after each rest got shorter);
- what worked was a slow, random pace: with 1 parallel download and about 1 minute between requests, the export ran for hours without a single rate limit.

## What changes
- A new "Pause between requests" option in the page:
  - 0.1 s, the default, which is the current behaviour;
  - about 3 s, about 20 s, or about 1 min.
- Every pause varies randomly between half and one and a half times the setting, so requests have no fixed rhythm.
- The value is validated on the server (0–600 s; anything else falls back to the default), and the chosen pause is written to the log.

## How I tested
An offline run that measures the gaps between requests:
- default: 0.07–0.17 s;
- 1 s: 0.63–1.17 s;
- an invalid value: falls back to the default.
