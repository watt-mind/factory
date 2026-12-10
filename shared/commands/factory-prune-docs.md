---
description: Audit docs/**/*.md for stale paths, closed plans, and overlapping docs; consolidate and repair cross-links after approval
argument-hint: "[optional: path/glob or --apply]"
model: sonnet
---

Audit repository documentation in scope using **`shared/skills/factory-prune-docs/SKILL.md`** (`audit-first` by default — read-only until you approve changes, unless `--apply` is passed).

1. **Inventory & cluster:** List `.md` files in scope (`docs/**/*.md` by default) with byte sizes, last-touched commits on `origin/<base>`, and inbound repo references, grouped by topic.
2. **Verify against ground truth:** Cross-check referenced file paths, symbols, commands, CI jobs, and ticket/PR states against `origin/<base>` and the tracker; flag overlaps, contradictions, and orphans.
3. **Propose (default) or Apply (`--apply`):** Present **Update**, **Merge / Consolidate**, **Delete / Archive**, and **Keep** lists with evidence and wait for approval; when approved, apply changes, repair all inbound cross-links across the repo, and report before/after counts.
