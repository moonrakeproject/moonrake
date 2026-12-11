---
name: issue
description: Draft and create a Linear issue in the Moonrake workspace from the user's description. Use when the user wants to write, refine, or create an issue with the right title, labels, project, milestone, priority, and dependencies.
---

# Linear Issue

Draft a Linear issue in team **Moonrake (`MOO`)** based on the user's description: $ARGUMENTS

1. Infer the **type label** (`Feature`, `Bug`, `Improvement`, `Docs`, `Testing`), **Area label** (`Auth`, `Operator`, `Backend`, `Web`, `SDK & CLI`, `Plugins`), **project**, **milestone**, **priority** (`1` Urgent, `2` High, `3` Medium, `4` Low), and any **`blockedBy`** issue IDs. Don't ask unless ambiguous.
2. Write the body in **Simplified Technical English (STE)**: short active sentences (under 20 words), one term per concept, zero filler. Explain what needs to happen and why. Reference code files directly instead of pasting schemas or contracts. No templates, no "Acceptance Criteria" headers, no checkbox lists.
3. Use a short, clean imperative **title** (e.g., `Add Plugin CRD and admission policies`). Do not use conventional commit prefixes in Linear titles; labels carry the type and area, and Linear generates git branch names from the title.
4. Set `state` to `Todo` when the issue has no open blockers, or `Backlog` when blocked.
5. Show the user the draft (title, body, labels, project, milestone, status, priority, blockers) and ask for feedback. Iterate until they approve.
6. When the user approves, create the issue using the `linear` MCP server's `save_issue` tool with `team: "Moonrake"` and `assignee: "me"`.
7. Confirm with the Linear issue ID and URL.

Keep the writing concise and technical. No fluff.
