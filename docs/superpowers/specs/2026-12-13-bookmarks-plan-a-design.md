# Bookmarks: code pipeline + one plan request (Plan A)

## Why
A Bookmarks run with the agent loop cost dollars and did not finish: about 90 `list_folder`
calls, each one resending the whole conversation (Sonnet hit HTTP 402 at $1.65 left;
jev-router failed twice with `invalid_response`). The owner wants simpler bookmarks
(less nesting, no duplicates, no dead links) for cents per run.

## Goals
- Simplify the whole bookmark tree in one run ("everything at once").
- Remove duplicates everywhere, pinned folders included.
- Delete dead links directly.
- Cost about $0.01–0.02 per run for ~2,000 bookmarks.
- The owner sees the plan before any bookmark moves.

## Non-goals
- Changing the Files flow (agent + chat stay).
- Per-bookmark Jev decisions; a local model.
- Recovering titles of dead pages (archive.org etc.).

## Anti-goals (a failure even if it works)
- The model moves or deletes anything itself.
- A names.txt match, or a full URL, reaches the model.
- A run that cannot be undone.

## Approaches considered
| | Approach | Trade-off |
|---|---|---|
| **A (picked)** | Code does backup, names, dedup, dead links, domain rules, apply. One model request returns a JSON plan | Cheapest (~1–2¢), plan preview; new flow, ~half a day |
| B | Jev decisions, one Choice per bookmark | Fixed folder list up front, cannot simplify structure, alpha API with unknown price |
| C | Keep the agent, Haiku + `list_tree` tool | Smallest change, still pays the loop (~$0.10), Haiku weaker at tool loops |

Picked A: cheapest, and the model only proposes; code decides what is valid.

## Decided by the owner
- Plan A. Everything at once. Duplicates removed even in pinned folders. Dead links deleted directly.
- Pins, the Bookmarks-bar rule and names.txt privacy stay.

## Design

### Pipeline (one Bookmarks run)
1. **Backup** — `getTree` + `rlQuery` → `state/backups/bookmarks-<ts>.json` (as now).
2. **Names** — `placeBookmarkNames` (as now). Those bookmarks are `hidden` from then on.
3. **Dedup** — group all bookmarks by `normalizeUrl`. Keep one per group: prefer a copy in a pinned
   folder, then the oldest (`dateAdded`). Delete the others (`bm.remove`, journaled). Hidden and
   Bookmarks-bar direct children are never deleted; if the bar copy exists it is the kept one.
4. **Dead links** — for each remaining http(s) bookmark: `fetch` GET, redirects followed, body not
   read, 8 s timeout, 10 at a time. Dead = 404, 410, or DNS failure (`ENOTFOUND`). Everything else
   (2xx/3xx/401/403/429/5xx/timeout/TLS error) = keep. Non-http URLs are skipped. Dead → `bm.remove`,
   journaled. Bar direct children and hidden bookmarks are never deleted.
5. **Rules** — `rules.txt` (path `RULES_FILE`, default repo root, gitignored, optional). Line format:
   `github.com, *.atlassian.net -> Dev/Tools`. `*.x` matches x and its subdomains. First match wins.
   Matching bookmarks get that folder in the plan without the model.
6. **Plan** — the candidates are bookmarks that are not hidden, not in a pinned folder, not a bar
   direct child, and not matched by a rule. Lines `id | title | domain` (domain only, never the path
   or query). One OpenRouter `chat/completions` request per batch of 200 lines, model
   `PLAN_MODEL` (default `anthropic/claude-haiku-5.5`). The prompt lists the allowed existing targets
   (pinned folders and rule folders) and the folders already proposed by earlier batches, the limits
   (≤ 12 top-level folders, ≤ 2 levels), the owner's Request text, and asks for JSON only:
   `{"<id>": "Top/Sub", ...}`.
7. **Validate** — drop unknown ids, paths deeper than 2, empty segments, `..`, segments > 60 chars.
   Ids missing from the reply stay where they are. New top-level folders go under Other bookmarks.
8. **Preview** — host keeps the plan in memory and sends `{type:'plan', summary}`: per folder the
   count and up to 5 sample titles, plus the counts from steps 3–4. Panel shows it with Apply / Cancel.
9. **Apply** — create missing folders (`bm.create`), move in batches (`bm.move`), all journaled in
   the same journal. Then remove folders left empty that are not pinned, not roots, not bar direct
   children. Send `done`.

Cancel or panel close after step 8: steps 2–4 stay done; Undo reverses them.

### Messages (host ⇄ panel)
- `start {target:'bookmarks', pinned, request}` → phases/rows → `plan {summary}` or `done {failed}`.
- `apply` → rows → `done`. `cancel` → `done {status:'cancelled'}`.
- Undo unchanged (`undoChrome` replays the run's journal).

### Panel
- Bookmarks target: Organize only (no Refine, no Chat). A plan box with Apply / Cancel.
- Dead-link phase shows a progress row every 100 checks and one row per deletion.

### Privacy and safety
- To the model: titles + domains of non-hidden candidates only.
- To websites: one GET to each bookmarked http(s) URL (from the owner's Mac).
- Key stays in the host. Backup + one journal per run, as now.

### Code layout
- `host/deadlinks.mjs` — `classify(status | error) → 'dead'|'alive'|'unsure'`, `checkAll(urls, {concurrency, timeoutMs, fetch})`.
- `host/plan.mjs` — `parseRules`, `matchRule`, `buildLines`, `requestPlan(lines, ctx, {fetch})`, `validatePlan`.
- `host/bookmarks.mjs` — add `dedupe(run)`, `applyPlan(run, plan)`; reuse `normalizeUrl`, `indexTree`, `hidden`, `undoChrome`.
- `host/organize.mjs` — `organizeBookmarks` pipeline replaces the bookmarks agent; `startHarness` no longer creates `bookmarks-organizer`.
- `host/host.mjs` — `apply` / `cancel` messages, pending plan per host.
- `extension/sidepanel.*` — plan box.

### Tests (first, no network)
- `classify`: 404/410/ENOTFOUND dead; 403/429/500/timeout unsure; 200/301 alive.
- `checkAll` with a fake `fetch`: concurrency cap, timeout → unsure.
- `parseRules` / `matchRule`: wildcard, first match wins, bad lines refused.
- `validatePlan`: unknown id, depth 3, `..`, missing ids.
- `dedupe` on fake Chrome: keeps pinned copy, never deletes bar children or hidden.
- Full pipeline on fake Chrome with fake fetch + fake model → apply → `undoChrome` restores the exact tree.

## Changes after the first real run (2026-12-13)
- 221 of ~2,000 links looked dead, mostly login-only pages (private GitHub, SharePoint, Google Docs,
  Atlassian) and intranet domains unknown off the VPN. Owner's decision: **move** suspected dead
  links to `Other bookmarks/Dead links` for review; never delete them.
- The plan was empty because all folders live in the Bookmarks bar. Now only bar *direct children*
  stay; contents of unpinned bar folders are planned, and plan paths reuse bar folders by title
  (owner's decision); new top-level folders still go to Other bookmarks.

- Second check of the 219 (DNS + browser User-Agent + login-site list): 108 certainly dead,
  11 bot walls (alive), 100 unsure. Owner's rule: **delete what is certainly dead; move only
  login-only links to Dead links for review.** Owner marked old-employer intranets/workspaces dead
  via `rules.txt` (`-> !dead`). Dead links are re-checked every run.

## Calls I made (check these)
1. Reading List keeps its current agent (lists are small); it can move to this flow later.
2. Bookmarks lose Chat and Refine; the Request text goes into the plan prompt instead.
3. Pinned folders are offered to the model as targets ("you may add to them", as now).
4. Dedup keeps the pinned copy, else the oldest.
5. New folders go under Other bookmarks; the Bookmarks bar keeps its direct children.
6. Batches of 200 lines (500 overran the output limit); complete "id": "path" pairs parsed from the reply text (not provider JSON mode, which not every model supports).

## Left to the builder
Prompt wording, summary layout, exact progress cadence, fetch User-Agent (generic).
