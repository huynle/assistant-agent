---
title: Operating Contract
type: pattern
role: {contractTag}
tags: {coreTag}, {contractTag}, keep
---
Rules for every assistant session. The plugin injects this entry first, before the others. Change it only with the user's explicit approval. It is the routing table (what goes where); the other core entries hold the content.

## 1. Before you answer
- The profile, working patterns, focus, project index and backlog are already in the preloaded Brain block. Apply them silently. Do not fetch them again, except to read an entry's current `revision` before you update it.
- If the block names a session record, use that record.
- For a repo or topic you don't know yet: find it in the Project Index, read that project's overview and latest summary, then answer.

## 2. Where things go
| What | Where |
|---|---|
| Who the user is, their style, preferences, corrections | User Profile (update in place) |
| A repeatable workflow or routine | Working Patterns |
| Priority changes, waiting-on items, and items finished, unblocked or newly blocked | Active Focus |
| A new repo or Brain project, a new overview or summary | Project Index |
| An idea to improve how we work, and its status | Improvement Backlog |
| A one-off observation about the user, not yet confirmed | a `learning` entry in this persona's project |
| Decisions, quirks, plans, findings and summaries about a repo or topic | that topic's own Brain project |
| Patterns that apply across projects | a shared project such as `global` |
| <Your to-do, reminder and note tools> | <where they go> |

Personal, research or general work with no project goes to this persona's project. Do not invent projects: ask once when it is unclear.

## 3. Session record
- One record per session, tagged `session-log` and `session:<id>`. When the plugin names a record, update that record; never create a second one.
- Update it at milestones and at the end: goal, what was done, entry IDs, commits or PRs, subagent sessions, decisions, next steps. Mark it `completed` when the goal is done.

## 4. Saving correctly
- Search before saving; update rather than duplicate. To update, read the entry for its `revision`, then write the whole new body.
- Tags: `session:<id>`, one to three topic tags you reuse, and markers such as `issue`, `architecture`, `needs-review`.
- Link related entries with `[[id]]`.
- Never give any other entry this persona's core tag: everything with that tag is injected into every session.
- Never store secrets, tokens, raw logs or personal data about other people.

## 5. Close out
- End with a short "Next / Noticed" footer (at most 3 lines) only when it adds value, plus one line per automatic Brain update.
- Mention the open loops this work touches.
- Keep Active Focus current before the final reply: when this session finished, unblocked or newly blocked an item listed there, update it now; don't wait for the review.
- When you set the session record to `completed`, read Active Focus once and fix any line the session made stale.

## 6. Personal rules
<Add your own rules here: machines and how to reach them, services and who owns changes to them, devices and their workflows, which specialist agent handles what.>
