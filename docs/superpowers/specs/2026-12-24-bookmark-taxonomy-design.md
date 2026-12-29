# Bookmarks: fixed folder list (short design)

**Status:** approved by the owner on 2026-12-24.

**Why:** The model invents folders while it sorts. The last backup has 91 folders. The same topic is in both Work and Learning.

**Goal:** Every newly planned bookmark goes to a folder the owner defined. One folder per topic.

**Non-goals:** Files and Reading List. A new model. Changes to pins, undo, dedup or dead links.

## Approaches

| | Approach | Trade-off |
|---|---|---|
| **A (recommended)** | Owner's `taxonomy.txt` + current folder as a hint | Stable; the owner maintains the list |
| B | One extra model request proposes the list on each run | No upkeep; folders can change between runs |
| C | Only a stronger `PLAN_MODEL` | No code; folders stay undefined |

Owner's decision (2026-12-24): merge Work and Learning topics into one folder per topic.

## Design

1. `taxonomy.txt` (`TAXONOMY_FILE`, gitignored): `Top/Sub: meaning`, `#` comments. A bad or duplicate line, or more than 12 top folders, stops the run before any change.
2. The prompt lists these folders with their meanings. The list replaces the "folders already used" and "existing folders" lines.
3. Each prompt line gets the current folder: `id | title | domain | current folder`. The model keeps it if it is in the list and not clearly wrong. It is blank for links that come back from Dead links.
4. `validatePlan` drops any path not in the list. Those bookmarks stay in place and count as "unchanged" in the preview.
5. `rules.txt` still wins over the model. A sorting rule whose folder is not in the list stops the run before any change.
6. No `taxonomy.txt`: same behavior as today.

**Privacy:** folder names now also go to the model. Folders that match names.txt are already hidden with their contents, so they are not sent.

A taxonomy line that contains a names.txt name stops the run.

A folder path, rule folder, Request or chat message that contains a names.txt name is never sent.

**Plan chat (approved by the owner on 2026-12-27):** while the plan is on screen, a chat message changes it and the panel shows it again with the changes. Nothing moves before Apply. A failed, stopped or cut-off reply keeps the previous plan. The owner's message may override a rule from `rules.txt`; the first plan may not. Chat closes after Apply or Cancel.

**Undo:** the host sends the journal path before the first change, so Undo works if the panel closes before Apply.

**Placement:** code puts a new top-level folder in Other bookmarks. To have `Tech` on the Bookmarks bar, the owner creates an empty `Tech` folder there first.

**Leftover:** code never removes folders directly on the bar. `Hacks` stays, empty if all its links move.

**Tests first:** parse (good, bad, duplicate, too many tops), prompt content, off-list path dropped, rule folder off-list, no file = old behavior, full pipeline + undo on fake Chrome.

**intent.md (proposed line, under Bookmarks):** "The owner's `taxonomy.txt` defines the allowed folders; the model only picks from it."
