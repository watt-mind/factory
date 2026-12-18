---
description: Audit unstructured agent-facing prose (AGENTS.md, CLAUDE.md, rules, skills, docs), propose code/lint/test replacements, and prune redundant text after approval
argument-hint: "[optional: path/glob, --apply, or --eval]"
model: sonnet
---

Audit agent-facing prose in scope using **`shared/skills/factory-prune-prose/SKILL.md`** (`audit-first` by default — read-only until you approve changes, unless `--apply` is passed).

1. **Inventory & classify:** List agent-facing files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, rules, skills, docs) with byte sizes, map generated/synced outputs back to `shared/` sources, and classify every claim (`restates code/types`, `mechanically enforceable`, `irreducible judgment call`).
2. **Propose (default) or Apply (`--apply`):** Present **Delete**, **Encode -> Delete** (with concrete type/lint/test sketches), and **Keep** lists and wait for approval; when approved, verify each new check fails on a real violation before deleting the replaced prose and re-emitting (`bun build/emit.mjs` + `update-pins`).
3. **Blinded ablation (`--eval`):** When surviving prose needs empirical justification, run the 3-arm blinded ablation (`A` full, `B` domain-only, `C` minimal root), audit raw transcripts for actual file opens, and prune what misses the pre-registered bar.
