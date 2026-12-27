# Export custom GPTs in full, with their knowledge files

## Why
The GPT list (`gizmos/discovery/mine`) only returns a summary. The exported `.md` therefore has no instructions in many cases and never has the GPT's knowledge files, which are often the most valuable part of a GPT and can't be re-created.

Also, inside a project you can't tell which custom GPTs were used. ChatGPT does record it: every assistant message carries the GPT that wrote it in `metadata.gizmo_id`.

## What changes
**Commit 1: knowledge files**
- For each GPT, its details are fetched (`gizmos/{id}`) and saved as `gpts/<name>.json`.
- Its knowledge files are downloaded into `gpts/<name>/`, using the same `files/{id}/download?gizmo_id=` path as project files.
- The `.md` gets a "Knowledge files" section with links.
- The `.json` is written once all files are saved and marks the GPT as done, so a resume skips it. A GPT with a failed file is tried again on the next run. If one GPT fails, it's logged and the others continue.

**Commit 2: GPTs used per project** (independent, can be dropped)
- At the end of a run, each project's `project-info.md` gets a "GPTs used" section: per GPT, the project's chats it answered in, linked, with the number of answers. GPTs that aren't the user's own are shown by id.

## How I tested
- An offline run against a fake API with 3 GPTs: one with 2 knowledge files, one of which fails once; one whose details return 404; one without files. Over 3 runs:
  - run 1: the broken GPT doesn't stop the others;
  - run 2: the failed file is fetched again;
  - run 3: no GPT requests except the broken one.
- A file name containing `../../` stays inside the GPT's folder.
- "GPTs used" lists the right chat and answer count.
- A real export of 18 GPTs: all knowledge files saved.
