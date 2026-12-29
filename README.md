# chrome-organizer

A Chrome side panel that organizes a local folder, your bookmarks or your Reading List.
An [OpenWorker Harness](https://www.npmjs.com/package/@openworkerai/harness-sdk) agent does the sorting.
The panel lists every tool call live. Every run can be undone.

Why and scope: see [intent.md](intent.md).

## How it works

```
side panel (extension/)  ──native messaging──►  Node host (host/)  ──►  harness  ──►  OpenRouter
  UI + chrome.bookmarks /      4-byte len + JSON      agents, tools,        (Rust)       typesafe/jev-router
  chrome.readingList ops  ◄──────────────────────     undo journals
```

- Chrome starts the host when the panel opens and stops it when the panel closes. There is no open port.
- Files are changed by the host. Bookmarks and the Reading List are changed by the panel, on request from the host.
- Each run writes `state/undo/<target>-<ts>.jsonl`. Bookmark and Reading List runs also write a full backup to `state/backups/`.

## Setup (macOS, Chrome 120+, Node 22+)

1. `make build`
2. Put `OPENROUTER_API_KEY=...` in `.env`. Both `.env` and `../downloads-sorter/.env` are read; the first one to set a variable wins.
3. Create a names file with at least one person name per line, and set its path in `.env`: `NAMES_FILE=/path/to/names.txt`. Files and bookmarks with these names never reach the model. The app does not run without this file.
4. `make install-host`. This writes the launcher in `~/Library/Application Support/chrome-organizer/` and the native-messaging manifest for Chrome.
5. Open `chrome://extensions`, turn on Developer mode, click **Load unpacked**, pick `extension/`.
6. Click the extension icon. The side panel opens and shows "Connected".

## Use

1. Pick a target: Files, Bookmarks or Reading List.
2. Files: type a folder inside your home folder, click **Load folders**.
3. Uncheck the folders the agent may restructure. Checked (pinned) folders keep their contents.
4. Optional: add a request ("group by project").
5. Click **Organize**. Keep the panel open until it finishes.
6. Refine in the **Chat** box ("merge Photos into Media"). Each message is one more agent turn on the same session.
7. Already organized? Type a request and click **Refine** instead: no flattening, the agent changes only what you ask.
8. Not happy? Click **Undo conversation**. It reverses the run and every chat turn after it.

Start with a small test folder, not your real `~/Downloads`.

### Bookmarks (no agent loop)

Organize on Bookmarks runs plain code plus one cheap model request:

1. Backup, then names.txt matches go to `Other bookmarks/Names/`.
2. Duplicates (same normalized URL) are removed everywhere. The Bookmarks-bar copy, else the pinned copy, else the oldest stays.
3. Dead links are deleted only when certain: 404 or 410 from a public site, a domain that no longer exists, or a `-> !dead` rule. Login-only sites (GitHub, SharePoint, Atlassian, Google…) that answer 401/403/404, and links that end on a sign-in page, move to `Other bookmarks/Dead links` for you to check. Bot walls (403), 5xx and timeouts stay. Links in Dead links are checked again on every run; the ones that work again go back into the plan.
4. `rules.txt` sorts known domains, for example `github.com, *.atlassian.net -> Dev/Tools`. `old-job.com -> !dead` marks a domain as dead for you.
5. The rest goes to `PLAN_MODEL` as `id | title | domain` lines (200 per request). With `taxonomy.txt` (`Tech/Python: Python language and tooling`, one folder per line), the current folder is sent too, and only listed folders are accepted. Without that file, the model proposes at most 12 top-level folders, 2 levels deep.
6. The panel shows the plan. To change it, type in **Chat** ("put Spark links in Tech/Data Engineering"): the plan updates and is shown again. Nothing more moves until you click **Apply**; then Chat closes. Chat can also change bookmarks that a rule sorted. Each message sends all planned bookmarks again (title, domain, current and planned folder), so it costs about as much as the first plan. A request or message with a `names.txt` name is refused. Undo reverses the whole run, steps 1–3 included.

Folders directly on the Bookmarks bar stay, and the plan may reuse them by name; their contents are re-sorted unless pinned. Pinned folders keep their contents. A run costs about 1–2 cents for 2,000 bookmarks with Haiku, chat messages not included.

## Settings (environment)

| Variable | Default | Use |
|---|---|---|
| `OPENROUTER_API_KEY` | none | required |
| `MODEL_ID` | `typesafe/jev-router` | agent model (Files, Reading List), any OpenRouter model with tool calling |
| `PLAN_MODEL` | `anthropic/claude-haiku-5.5` | Bookmarks plan model |
| `RULES_FILE` | `rules.txt` | domain rules for Bookmarks (optional, gitignored) |
| `TAXONOMY_FILE` | `taxonomy.txt` | allowed Bookmarks folders and their meanings (optional, gitignored) |
| `NAMES_FILE` | `../downloads-sorter/names.txt` | private names: matches never reach the model |
| `STATE_DIR` | `state/` | for tests: a second host needs its own state dir |
| `TRASH_DIR` | `~/.Trash` | CLI only |

## CLI (files only, no Chrome)

```
node --env-file=.env host/cli.mjs <folder> [--pin A,B] [--request "text"]
node host/cli.mjs --undo state/undo/files-<ts>.jsonl
```

## Develop

```
make test    # node:test, no network, fake Chrome
make lint
```

Logs: `state/host.log` and `~/Library/Logs/chrome-organizer-host.log`.

## Limits

- Undo covers the last conversation per target only. The chat ends on Undo, a new run, or when the panel closes.
- One panel at a time (the harness locks `state/`).
- Pins apply to top-level folders only.
- PDFs and binaries: the agent sees name and metadata, not content.

## License

[MIT](LICENSE)
