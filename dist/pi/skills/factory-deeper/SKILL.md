---
name: factory-deeper
description: Deepens a task or prompt without widening its scope. Before rewriting, names what a top practitioner would do that the prompt omits, the rawest primary material to start from, the specific methods and tools they would use, and an external check that proves the result is right; then outputs one paste-ready rewritten prompt. Triggers on "/factory-deeper", "deeper version of this task", "deepen this prompt", "make this deeper not bigger", "deeper not bigger".
---

# Factory Deeper

The user wants a deeper version of their task, not a bigger one.

You are not doing the task yet. You are diagnosing what separates a surface pass from top-tier practitioner work on the same narrow scope, then rewriting the prompt to ask for exactly that.

## Flow

1. **Read the task.** Use the supplied argument, or the active request from this conversation if no argument is given. If neither exists, ask for the task in one line and stop.
2. **Hold the scope fixed.** Do not add adjacent deliverables, multi-phase roadmaps, or extra features. Every addition must sharpen depth on the exact question or artifact already requested.
3. **Answer the four questions first.** Keep each answer concrete, domain-specific, and short (2 to 4 sentences or tight bullets). If the task lives in the current repository or workspace, name real files, tables, commands, and tools rather than placeholders.
4. **Write the rewritten prompt.** Output one paste-ready fenced block that incorporates all four answers directly. No headings inside the prompt, no preamble, and no meta-commentary after it.
5. **Offer to run it.** One flat line under the prompt: `I can run this here.` Wait for approval before executing. If the user says run it (or explicitly asked to run it upfront), follow the rewritten prompt.

## The four questions

Answer these in order before writing the prompt:

1. **What a top professional in this field would do here that you are not asking for.**
   Name the concrete analytical move, failure-mode check, constraint, or craft step an expert treats as mandatory on this exact task. Never write generic advice like "be thorough", "consider edge cases", or "follow best practices".
2. **The rawest material they would start from instead of what has already been digested.**
   Name the primary, un-interpreted source: raw logs, packet captures, SQL rows, compiler IR, git blame/history, primary filings, raw survey responses, unedited transcripts, or live DOM/network traces — not summaries, dashboards, second-hand docs, or earlier AI writeups.
3. **The specific methods and tools they would use.**
   Name the exact commands, instruments, statistical tests, profilers, debuggers, queries, or domain techniques. If a tool is available in the current environment, name it directly.
4. **What, other than you or me, would show the result is right.**
   Name an independent oracle outside the conversation: a failing-then-passing reproduction, an invariant check, a backtest or holdout set, a reconciliation against primary records, a live latency/memory measurement, or a deterministic validator. "Looks clear and accurate" is not an answer.

## Rewriting the prompt

The rewritten prompt must:

- Preserve the user's original goal and deliverable size.
- Start from the raw primary material named in (2).
- Require the concrete expert move from (1) using the specific methods and tools from (3).
- End with the external verification check from (4) as the exit condition.
- Read like direct instructions to a capable practitioner: plain sentences, no filler, no rubric boilerplate.

## Examples

**Engineering task.** User: "Figure out why our checkout API is slow and summarize the fixes."

1. **Expert move omitted:** Separate tail latency (p95/p99) from median, split time across network, serialization, lock wait, and query execution, and isolate whether slowness comes from a single hot path or contention under concurrency.
2. **Rawest material:** Production slow-query logs, distributed trace spans with timestamps, and the actual SQL emitted by the ORM — not the APM overview chart or a teammate's incident summary.
3. **Specific methods and tools:** `EXPLAIN (ANALYZE, BUFFERS)` on the top SQL statements, flamegraphs or CPU/wall-clock profiles of the checkout handler, and `pg_stat_activity` / lock-wait inspection under a reproducible load script (`k6` or `oha`).
4. **External proof:** Before/after p95 and p99 latency and buffer-read counts measured by the same load script against a representative dataset, with zero regression in checkout integration tests.

```text
Diagnose why the checkout API is slow and propose targeted fixes without expanding scope beyond the checkout path.

Start from the rawest material available: raw trace spans for slow checkout requests, the exact SQL statements emitted during checkout, and database slow-query or lock logs rather than summary dashboards or incident notes.

Separate median from p95/p99 latency and attribute the time across application execution, serialization, lock waits, and database queries. Run `EXPLAIN (ANALYZE, BUFFERS)` on the slowest emitted queries, profile the handler on a reproducible checkout request, and inspect lock contention under concurrent load with `k6` or `oha`.

Prove each proposed fix against an external check: show before-and-after p95/p99 latency and buffer-read counts from the same load script on a representative dataset, and confirm the checkout integration tests pass.
```

**Research / business task.** User: "Compare our pricing against three competitors and tell me if we should raise prices."

1. **Expert move omitted:** Model actual customer willingness-to-pay and churn sensitivity by segment and usage tier rather than comparing headline list prices, and identify where packaging (gates, seats, overages) leaks revenue.
2. **Rawest material:** Raw billing invoices, discount/coupon overrides, cancellation reason logs, and competitor checkout flows/order forms — not marketing pricing pages or slide decks.
3. **Specific methods and tools:** Cohort net-revenue-retention and effective-ARPU breakdown by plan/discount band in SQL or Python, win/loss price-objection frequency from raw CRM notes, and a side-by-side total-cost-of-ownership calculation for three concrete customer profiles at competitor checkout.
4. **External proof:** A sensitivity table showing the exact churn threshold where each proposed price change breaks even on 12-month gross margin, reconciled against historical expansion and churn rates from the billing ledger.

```text
Evaluate whether we should raise prices compared to three named competitors, keeping the deliverable focused on a single pricing decision.

Start from primary records rather than marketing pages or summary decks: pull raw billing invoices, discount overrides, and cancellation logs from the last 12 months, plus actual checkout totals from each competitor for three concrete customer profiles.

Compute effective ARPU, discount leakage, and net revenue retention by plan and segment in SQL or Python, tally price objections from raw CRM win/loss notes, and build a total-cost-of-ownership comparison across the three customer profiles including seat, usage, and feature gates.

Ground the recommendation in an external check: produce a break-even sensitivity table showing the maximum incremental churn each price change can absorb over 12 months before net gross margin drops, reconciled directly to historical billing ledger totals.
```

## What breaks a deeper rewrite

- **Widening instead of deepening.** Turning a single bug investigation into an architecture overhaul makes the task bigger, not deeper.
- **Generic filler.** Saying "audit thoroughly", "check edge cases", or "use industry best practices" adds words without adding craft.
- **Accepting digested inputs.** If the rewritten prompt still starts from a summary, slide deck, or existing ticket prose without inspecting the underlying primary artifact, it stays shallow.
- **Self-grading verification.** If the exit check is "review carefully for accuracy" instead of an external test, measurement, or primary-source reconciliation, nothing outside the conversation can catch a plausible-sounding mistake.
