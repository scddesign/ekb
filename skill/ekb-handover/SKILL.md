---
name: ekb-handover
description: Write or pick up an EKB handoff in a project that uses EKB (a .ekb/project.json in the main checkout), so another Claude Code session can continue the work cold. Use when the user says "handover", "handoff", "hand this over", "wrap up", "so another session can continue", or before ending a long session with work or decisions still open; and to READ one when the user says "pick up the handoff" or "continue from the handoff". Keeps exactly one open handoff: it folds what is not done from every earlier one into the new one and archives the old ones. Invoke with /ekb-handover.
---

# EKB handover

The next session knows nothing: not this conversation, not your scratchpad. The handoff is the only bridge. Write
it for a capable engineer who has the repo and nothing else. In an EKB project it is an EKB `handoff` record and
its open items are `open_issue` records; no file. Every EKB tool takes `cwd`: your working folder.

The project keeps **one open handoff**. Each new handoff absorbs what is not done from every earlier one, and the
earlier ones are superseded and archived.

## 1. Gather facts (verify, don't recall)
- `git status --porcelain`, `git log --oneline -10`, the current branch, `git worktree list`, unpushed commits
  (`git log @{u}..` where an upstream exists).
- Background work you started (servers, agents, watchers): stop it, or name it in the handoff.
- Scratchpad files the next session needs: it cannot reach your scratchpad. Put the facts in the record.

## 2. Fold in the earlier handoffs
`ekb_list` category `handoff` with status `open`, then with status `in_progress`; `ekb_get` each one. From each,
take what is not done: its `outstanding`, `blockers` and `pending_validation` items and its linked `open_issue`
records. Check every item against the repo and those records:
- Finished: drop it, and resolve its `open_issue` (section 4).
- Not finished: carry it into the new handoff's lists, with the old ref in brackets after it.

## 3. Write the new handoff
Always a new record. `ekb_check` category `handoff` first; acknowledge the earlier handoffs it lists as candidates
(reason: folded into this one). Then `ekb_create` category `handoff`:
- title: the work and its state in one line; summary: one line.
- body, short labelled paragraphs: **Goal** (what the user asked for, in their words where possible, and the
  definition of done), **Evidence** (the actual results, such as test counts, that prove the done items),
  **Rules and traps** (non-obvious user constraints, hooks that blocked something and the workaround, commands not
  to use), **Live state to check** (worktrees, servers, other sessions' work: anything that may move).
- `ext`: `objective`, `done` (list), `outstanding` (list), `blockers` (list), `files` (paths, one line each on why
  they matter), `pending_validation` (list), `branch`, `commit`, `next_action` (the single first concrete action).

Facts over narrative; SHAs and paths over descriptions; never claim done without evidence; mark what you did not
verify as unverified. No secrets. A rule or trap with lasting value is also its own record (`lesson`,
`known_issue` or `decision`).

Then retire each earlier handoff: `ekb_update` with `transition_to` `superseded` and `superseded_by` the new ref,
then `ekb_archive` with reason `folded into <new ref>` (read the revision again between the two calls).
`ekb_link` the new handoff to each earlier one, type `supersedes`.

## 4. Update the open items
Each open item is an `open_issue` record.
- New item: `ekb_check` category `open_issue`, then `ekb_create` with the item as title, a one-line summary,
  `ext.decided_by` `owner` or `Claude`, `source` the handoff ref. Update an existing record instead of duplicating.
- Item being worked: move it as the work happens, one step per stage, never all at the end (`investigating` when
  you start looking, `confirmed` once proven, `in_progress` when the fix starts, `resolved` when it is in).
- Finished item: `ekb_update` with `ext.resolution`, one transition per call (`ekb_get` lists the legal next
  statuses), up to `resolved`; record the passing check with `ekb_record_verification`, then move it to `closed`,
  which archives it. A closed fix needs no owner review. Dropped by the user: `wont_fix`.
- `ekb_link` the new handoff to each of its open items, type `relates_to`.

Finish with `ekb_list` category `handoff`, status `open`: exactly one, the new one. Fix it if not.

## 5. Hand it back
Give the user the handoff ref and the line to paste into a new session:
`Pick up EKB handoff <ref> and continue from its next action.`

## Picking up a handoff (new session)
`ekb_get` the ref (or `ekb_list` category `handoff`, status `open`: there should be one). Move it to `in_progress`
while you work it and to `closed` when its work is done. Re-verify its live state against the real repo before
acting, then follow its next action; tell the user anything that no longer matches. When work finishes an open
item, close its `open_issue` the same session.
