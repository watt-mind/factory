---
name: factory-prune-docs
description: "Audit repository documentation (docs/**/*.md, plans, runbooks, specs), verify referenced paths, commands, and tickets against origin/<base>, consolidate overlaps, remove or archive stale docs, and repair broken cross-links. Use for /factory-prune-docs."
---

# Prune Docs

Audit markdown documentation in scope, verify claims against the live codebase (`origin/<base>`) and issue tracker, consolidate overlapping docs, remove or archive stale ones, and repair broken cross-links.

**Audit-first default (read-only until approved):** Run **Steps 1–3** in read-only audit mode and **stop to show the user the exact proposal** before editing or deleting any files. Apply edits only when `--apply` is passed or the user explicitly approves.

Scope defaults to `docs/**/*.md` (excluding generated assets/images) or the directories/files the caller names. For always-on agent instructions (`AGENTS.md`, `CLAUDE.md`, rules, skills) and encoding rules into lints/tests, use `factory-prune-prose`.

## 1. Inventory and cluster

1. Check `origin/<base>` freshness first; read docs from `origin/<base>` when the local checkout is behind or dirty, and cite `origin/<base>@<sha>`.
2. List every `.md` file in scope with:
   - Byte size and line count
   - Last-touched date and commit (`git log -1 --format='%cs %h' origin/<base> -- <file>`)
   - Inbound references across the repo (`rg` across `AGENTS.md`, `README.md`, `docs/`, scripts, and CI workflows)
3. Cluster docs by subsystem or topic (runbooks, plans/specs, architecture, decisions) so overlapping or competing docs sit side by side.

## 2. Verify against ground truth

For each doc or cluster (use parallel read-only subagents for large `docs/` trees), verify:

1. **Paths, symbols, and commands:** Do referenced files, scripts, management commands, endpoints, and CI jobs still exist on `origin/<base>`?
2. **Ticket & PR state:** For referenced issues/PRs (`CLNT-*`, `GH-*`, `OPS-*`, etc.), are they merged/`Done`/`Canceled`? Completed one-off plans and spikes rarely need to stay live once shipped.
3. **Overlap & contradiction:** Flag multiple docs covering the same workflow or giving conflicting instructions (e.g., an old plan contradicting a current runbook).
4. **Orphan status:** Flag docs with zero inbound links and old last-modified dates.

## 3. Propose actions (audit gate)

Classify every doc in scope into one action:

- **Keep:** Accurate, actively referenced, and non-overlapping.
- **Update:** Active doc with specific stale paths, commands, or superseded sections (list exact edits).
- **Merge / Consolidate:** Overlapping docs → name the canonical target doc, what moves into it, which source files are deleted, and which inbound links will be updated.
- **Delete / Archive:** Completed plans, superseded specs, or dead spikes whose history belongs in git/Linear. Prefer **Delete** when git history suffices; use **Archive** only if the repo already maintains an archive directory.

**Audit gate:** Present the inventory summary (total files and bytes before/after), the proposed **Update**, **Merge / Consolidate**, **Delete / Archive**, and **Keep** lists with concrete evidence (missing paths, closed tickets, overlapping docs), and **stop to wait for approval** unless `--apply` was explicitly passed.

## 4. Apply and repair cross-links

When applying approved changes:

1. Perform approved updates, consolidations, and deletions/archives (inside a ticketed worktree).
2. Search the entire repo (`rg`) for every deleted, renamed, or merged filename and anchor; update or remove all broken inbound links across `AGENTS.md`, `README.md`, `docs/`, code comments, and scripts.
3. Run repo doc/link/guard checks and `git diff --check`, then report exact before/after file counts, byte totals, and repaired links.
