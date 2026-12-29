# Intent

**Problem:** `~/Downloads`, Chrome bookmarks and the Chrome Reading List are messy. Sorting them by hand takes too long.

**Outcome:** A Chrome side panel. I pick a target (Files, Bookmarks, Reading List), pin what must stay, and click Organize. An OpenWorker Harness agent reorganizes the target. The panel lists every tool call live. A chat (or **Refine** on an already-organized target) adjusts the result. Every run, with its chat, can be undone.

**Users:** Me, in my own Chrome profile (unpacked extension), on my Mac.

**Constraints:**

- Agent runtime: `@openworkerai/harness-sdk` (exact pin), in a Node native-messaging host that Chrome starts. No open port.
- Model: `typesafe/jev-router` through OpenRouter (`MODEL_ID` overrides, e.g. `anthropic/claude-sonnet-5.5`). `OPENROUTER_API_KEY` (shared with jev) stays in the host process.
- Fully automatic (`approvals: never`). The safety net is scoped tools, pins, Trash, a backup and an undo journal per run.
- Pinned folders keep their contents. All folders are pinned by default.
- Files: unpinned folders are flattened, then sorted. At the end, no visible file stays at the root (leftovers go to `Other/`). Moves never overwrite. Duplicates (same sha256) go to the Trash. Nothing is unlinked except `.DS_Store`.
- The agent reads UTF-8 text files up to 64 KiB. For PDFs and binaries it gets name and metadata only.
- `names.txt` (shared with downloads-sorter, `NAMES_FILE`): matching file names, bookmark titles and Reading List titles never reach the model. Matching files go to `Names/<Folder>`.
- Bookmarks: code does dedup (normalized URL, pinned folders included), certain dead links (404/410 from public sites, domains that no longer exist, `-> !dead` rules) deleted; login-only links that answer 404 moved to `Other bookmarks/Dead links` for review and domain rules; one cheap model request (Haiku) proposes folders; the owner can change the plan in the chat and approves it before code applies it. The owner's `taxonomy.txt` defines the allowed folders; the model only picks from it. Direct children of the Bookmarks bar never move. A full backup is made before each run. Sync stays on.
- Cost: a Bookmarks run of ~2,000 bookmarks costs cents, not dollars.
- Reading List: remove duplicates (normalized URL). Read items move to bookmark categories.
- Files and bookmarks use separate categories.

**Non-goals:** Web Store release. Other browsers or profiles at once. PDF text extraction or OCR. A shared taxonomy across files and bookmarks. Scheduled runs.

**Success check:**

- `make test` passes.
- On a scratch folder: no unpinned subfolder from the old structure is left, no visible file stays at the root, pinned folders keep their files, and undo restores the tree.
- No names.txt match appears in any tool argument or result.
- In a test Chrome profile: a Bookmarks run and a Reading List run complete, and undo restores the exact tree (checked against the backup).

**Open questions:**

1. Category style and depth: set by the agent instructions in `host/organize.mjs` (still placeholders).
2. Undo older runs, not only the last one per target?
3. First real run on `~/Downloads` and the main Chrome profile: not done yet.
