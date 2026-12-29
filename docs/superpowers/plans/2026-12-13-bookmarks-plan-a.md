# Bookmarks Plan A Implementation Plan

> Executed inline (owner said "implement"). Steps use checkboxes.

**Goal:** Bookmarks runs = code pipeline + one cheap plan request, previewed before apply.
**Architecture:** Host does backup → names → dedupe → dead links → rules → plan (Haiku via OpenRouter, batches of 200) → validate → preview; `apply` message moves bookmarks. One journal; `undoChrome` unchanged.
**Tech Stack:** Node 22 ESM, built-in fetch, node:test, MV3 side panel. No new dependency.
**Spec:** docs/superpowers/specs/2026-12-13-bookmarks-plan-a-design.md

## Global Constraints
- ≤ 12 top-level folders, ≤ 2 levels, segment ≤ 60 chars; batches of 200 lines.
- Dead = 404, 410, ENOTFOUND only. 8 s timeout, concurrency 10.
- `PLAN_MODEL` default `anthropic/claude-haiku-5.5`; `RULES_FILE` default `<repo>/rules.txt` (gitignored, optional).
- Model sees `id | title | domain` of non-hidden, non-pinned, non-bar-child, non-ruled bookmarks only.

## Review Focus
- Undo after apply restores the exact tree (dedupe + dead + creates + moves) → pipeline test.
- A reply with prose around JSON, unknown ids, depth 3, `..` → validatePlan / requestPlan tests.
- Bookmarks-bar direct children and names matches never removed by dedupe/dead → dedupe test.
- Stop during the dead-link phase ends the run with `done` (no hang) → signal checked in checkAll test.
- Model HTTP error → run ends `failed`, steps 2–4 stay undoable → host path, manual check.

### Task 1: `host/deadlinks.mjs` — `classify({status}|{error}) → 'dead'|'alive'|'unsure'`, `checkAll(urls, {concurrency, timeoutMs, fetch, signal, onResult}) → Map<url, verdict>`. Test: test/deadlinks.test.mjs.
### Task 2: `host/plan.mjs` — `parseRules(text)`, `matchRule(rules, url)`, `validFolder(path)`, `buildLine(c)`, `requestPlan({candidates, targets, request, model, apiKey, fetch}) → raw {id: path}` (batches, folders carried), `validatePlan(raw, ids) → Map`. Test: test/plan.test.mjs.
### Task 3: `host/bookmarks.mjs` — `dedupe(run, emit)`, `deadCandidates(index, run)`, `removeIds(run, ids, tool, emit)`, `planCandidates(index, run)`, `pinnedTitles(index, run)`, `applyPlan(run, plan, emit)`. Tests in test/bookmarks.test.mjs incl. full pipeline + undo.
### Task 4: `host/organize.mjs` `organizeBookmarks(...) → pending`, `applyBookmarkPlan(pending, emit)`; drop bookmarks agent. `host/host.mjs` `apply`/`cancel`/stop-abort. Host test: `apply` with no plan → error.
### Task 5: panel plan box (Apply/Cancel), no Refine/Chat for Bookmarks; README, .gitignore `rules.txt`. make build/test/lint; live run in test Chrome.
