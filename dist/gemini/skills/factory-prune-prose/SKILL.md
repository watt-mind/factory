---
name: factory-prune-prose
description: "Audit unstructured agent-facing prose (AGENTS.md, CLAUDE.md, rules, skills, docs), propose replacing enforceable rules with code/types/lints/tests, and prune remaining text by blinded ablation after approval. Use for /factory-prune-prose."
---

# Prune Prose

Audit unstructured agent-facing text in scope, propose replacing enforceable rules with executable code, types, lints, or tests, and keep only prose that earns its context cost.

**Audit-first default (read-only until approved):** By default, run **Steps 1–2** in read-only audit mode and **stop to show the user the exact proposal** before editing any files. Apply edits only when `--apply` is passed or the user explicitly approves the proposal.

Scope defaults to the repository root (or `shared/` when auditing Factory itself), or to the directories and files the caller names.

## 1. Inventory and classify

1. List every unstructured agent-facing file in scope: `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.claude/rules/**`, `.cursor/rules/**`, `.agents/skills/**`, `shared/**`, and architecture or spec docs.
2. **Source-of-truth mapping:** In Factory or emitted repos, never propose direct edits to generated/synced outputs (`dist/**`, `plugins/core/**`, or the emitted `<!-- FACTORY:FLOOR:BEGIN -->` block in `AGENTS.md`). Map those findings back to their editable source (`shared/floor.md`, `shared/skills/**`, `shared/commands/**`).
3. Record each file's byte size and total bytes before edits.
4. Classify each **individual claim** (not just whole files) into one of three buckets:
   - **Restates code/types:** duplicates types, `package.json` scripts, or rules an existing linter or compiler check already enforces.
   - **Mechanically enforceable:** could be enforced by a type, typed API, lint rule (whose error message names the replacement), or structural/unit test.
   - **Irreducible judgment call:** operational, risk, policy, or domain judgment that checks cannot catch.

## 2. Propose (audit-first) — then enforce and delete

Apply `../principle-encode-lessons-in-structure/SKILL.md` before proposing any ablation:

1. **Delete candidates:** claims that restate code, types, scripts, or existing lints.
2. **Encode -> then delete candidates:** mechanically enforceable claims paired with the concrete type, lint, or test that replaces them. Never propose deleting prose beside a check without writing and verifying the check first.
3. **Keep (protected):** operational, runtime, and security guardrails (`Never auto-merge`, `branch-guard`, `Owned Paths`, `Blocked` rules) — never delete them based on a speculative sketch; they stay until real enforcing code exists and passes verification.
4. **Keep root files thin:** shrink always-on root files (`AGENTS.md`, `CLAUDE.md`) to the concise survivors that checks cannot catch; move task-specific judgment into on-demand skills or path-scoped rules.

**Audit gate:** Present the inventory table (file, current bytes, proposed bytes), claim-by-claim **Delete**, **Encode -> Delete**, and **Keep** lists, and exact target source files. **Stop and wait for approval** unless `--apply` was explicitly passed.

When applying approved changes:

- Implement each approved type, lint, or test first and verify it fails on a real violation.
- Delete the replaced prose at its source (never leave duplicate prose beside the check).
- If `shared/` changed, run `bun build/emit.mjs` and `bun event-runtime/cli.mjs update-pins`, then report exact before/after byte counts.

If zero prose survives Step 2, or if reviewing a single short file whose only survivors are concise unencodable operational/policy guardrails, stop here without running an ablation eval.

## 3. Run a blinded ablation eval on surviving prose (`--eval` or when requested)

When surviving prose still needs justification, run a blinded 3-arm ablation (following `evals/` blinding hygiene — never leak `eval`, `judge`, `rubric`, `score`, `candidate`, or `arena` into candidate-visible paths or prompts, and never ask candidates to self-report which skills they used):

1. Pick 1–2 representative real repository tasks with an objective rubric and automated probe tests.
2. Pre-register the prune rule before running any arm (for example: _drop the larger text set unless its median beats the smaller set by ≥ 2 points with zero probe regressions_).
3. Run 3 fresh isolated replicates per condition on clean commits differing only in the text under test:
   - **Condition A:** Full current instructions and skills.
   - **Condition B:** Domain-only instructions.
   - **Condition C:** Minimal root instructions only (zero skills, zero extra docs).
4. Audit every run's raw transcript for **actual file opens** vs. unread system-prompt bloat, and flag any cross-condition leak (reading git history, sibling branches, or other runs).
5. Grade blinded diffs and built artifacts only (strip branch names, commit SHAs, and agent notes), scoring with automated probe tests plus a cross-vendor judge (`reviewer != author`, counterbalancing A/B order across two passes to cancel position bias).

## 4. Report, prune by the rule, and encode failures

1. Report the A/B/C scorecard with medians, replicate spreads, probe pass rates, and byte sizes before and after.
2. List every doc/skill never opened, any blinding or leak defects, and where extra text helped or hurt.
3. Propose (or apply, when approved) deleting every doc, rule, or skill that failed the pre-registered prune rule.
4. Convert recurring failure modes seen across replicates into a test, type, or lint instead of adding new prose.
