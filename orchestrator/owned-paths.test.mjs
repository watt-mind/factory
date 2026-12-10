/**
 * bun test
 *
 * Collision detection is the one piece of the dispatcher that causes silent
 * data loss when wrong — two agents editing one file — so it gets real tests.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, expect } from "bun:test";

const expectEqual = (a, b, msg) => expect(a, msg).toEqual(b);
const expectTrue = (v, msg) => expect(v, msg).toBeTruthy();
import {
  analyzeOwnedPathsScope,
  broadOwnedPaths,
  duplicateOwnedPathsSections,
  effectiveCollisionPaths,
  hardPathConflicts,
  isBroadOwnedPath,
  ownedPathsContention,
  parseBroadOwnedPathsDeclaration,
  pathOverlaps,
  parseOwnedPaths,
  parseVerificationCommand,
  parseVerificationSpec,
  parseManualVerificationOutcome,
  diagnoseVerificationCommandExecution,
  effectiveOwnedPaths,
  globToRegExp,
  globsOverlap,
  isMatchEverythingGlob,
  OwnedPathsPatternError,
  OwnedPathsPolicyError,
  pathsCollide,
  nextDispatchable,
  readPinManifestRequirements,
  ownedPathsClosureGaps,
  formatOwnedPathClosureGaps,
  REGISTRY_INPUT_GLOBS,
  REGISTRY_DIGEST_BASELINE_PATH,
} from "./owned-paths.mjs";

test("parses the Owned Paths section of a real ticket", () => {
  const desc = `## Problem & Context

Something is broken.

## Owned Paths

- \`app/services/api.ts\`
- \`app/services/__tests__/*\`

## Verification Command

    npm test`;
  expectEqual(parseOwnedPaths(desc), [
    "app/services/api.ts",
    "app/services/__tests__/*",
  ]);
});

test("ignores intro prose that mentions Owned Paths before its heading", () => {
  const desc = `The Owned Paths section below identifies the safe files to change.

## Problem & Context

Something is broken.

## Owned Paths

- \`orchestrator/owned-paths.mjs\`
- \`orchestrator/owned-paths.test.mjs\`

## Verification Command

    bun test`;
  expectEqual(parseOwnedPaths(desc), [
    "orchestrator/owned-paths.mjs",
    "orchestrator/owned-paths.test.mjs",
  ]);
});

test("duplicate §5 headings are unioned: Owned Paths deduped in first-occurrence order, Verification Commands joined", () => {
  const desc = `## Owned Paths

- \`orchestrator/owned-paths.mjs\`
- \`docs/protocol.md\`

## Verification Command

\`bun test first.mjs\`

## Owned Paths

- \`docs/protocol.md\`
- \`tools/ticket.mjs\`

## Verification Command

\`bun test appended.mjs\``;

  expectEqual(parseOwnedPaths(desc), [
    "orchestrator/owned-paths.mjs",
    "docs/protocol.md",
    "tools/ticket.mjs",
  ]);
  expectEqual(
    parseVerificationCommand(desc),
    "bun test first.mjs && bun test appended.mjs",
  );
});

test("an identical appended Verification Command does not repeat itself", () => {
  const desc = `## Verification Command

\`bun test a.mjs\`

## Verification Command

\`bun test a.mjs\``;
  expectEqual(parseVerificationCommand(desc), "bun test a.mjs");
});

test("an empty Verification Command section is not a command", () => {
  expectEqual(parseVerificationCommand("## Verification Command\n\n"), null);
  expectEqual(
    parseVerificationCommand(
      "## Verification Command\n\n## Verification Command\n\n`bun test a.mjs`",
    ),
    "bun test a.mjs",
  );
});

test("missing section yields no paths (caller decides what that means)", () => {
  expectEqual(parseOwnedPaths("## Problem\n\nno paths here"), []);
});

test("effectiveOwnedPaths returns [] when unparseable so missing Owned Paths never lock the entire repo (GH-2492)", () => {
  expectEqual(effectiveOwnedPaths("## Problem\n\nno paths here"), []);
  expectEqual(effectiveOwnedPaths("## Owned Paths\n\n- `app/api.ts`"), [
    "app/api.ts",
  ]);
});

test("parseOwnedPaths handles inline annotations and comma-separated backticked paths (GH-2492)", () => {
  const desc = `## Owned Paths

- \`src/a.ts\` — fix null guard
- \`src/b.ts\`, \`src/c.ts\`
- \`src/d.ts\`: update helper`;
  expectEqual(parseOwnedPaths(desc), [
    "src/a.ts",
    "src/b.ts",
    "src/c.ts",
    "src/d.ts",
  ]);
});

test("broadOwnedPaths, duplicateOwnedPathsSections, and ownedPathsContention detect parallel bottlenecks (GH-2492)", () => {
  expect(isBroadOwnedPath("src/api.ts")).toBe(false);
  expect(isBroadOwnedPath("Dockerfile")).toBe(false);
  expect(isBroadOwnedPath("src/**")).toBe(true);
  expect(isBroadOwnedPath("src/services")).toBe(true);
  expect(isBroadOwnedPath("src/services/")).toBe(true);
  expect(isBroadOwnedPath("dist/**", { allowGlobs: ["dist/**"] })).toBe(false);

  const dupDesc = `## Owned Paths\n- \`src/**\`\n\n## Owned Paths\n- \`src/a.ts\``;
  expectEqual(broadOwnedPaths(dupDesc), ["src/**"]);
  expectEqual(duplicateOwnedPathsSections(dupDesc), 2);

  const contention = ownedPathsContention(
    [
      {
        identifier: "CLNT-1",
        description: "## Owned Paths\n- `backend/services/**`",
      },
    ],
    [
      {
        identifier: "CLNT-2",
        description: "## Owned Paths\n- `backend/services/auth.py`",
      },
      {
        identifier: "CLNT-3",
        description: "## Owned Paths\n- `backend/services/billing.py`",
      },
      { identifier: "CLNT-4", description: "## Problem\nNo owned paths" },
    ],
  );
  expectEqual(contention[0], {
    identifier: "CLNT-1",
    state: "in_progress",
    scopeKind: "broad_unexplained",
    exclusiveMode: null,
    broadExplained: false,
    rationale: null,
    broadPaths: ["backend/services/**"],
    collidesWith: ["CLNT-2", "CLNT-3"],
  });
});

test("identical and nested globs overlap", () => {
  expectTrue(globsOverlap("app/api.ts", "app/api.ts"));
  expectTrue(globsOverlap("app/**", "app/services/api.ts"));
  expectTrue(globsOverlap("bin/worktree-*.sh", "bin/worktree-up.sh"));
  expectTrue(globsOverlap("AGENTS.md", "AGENTS.md"));
});

test("disjoint directories do not overlap", () => {
  expectTrue(!globsOverlap("app/services/**", "docs/**"));
  expectTrue(!globsOverlap("bin/worktree-*.sh", "AGENTS.md"));
  expectTrue(!globsOverlap(".github/workflows/*", "app/src/main.ts"));
});

test("brace alternation compiles wildcard and nested branches (WM-951)", () => {
  // Before WM-951, the first matcher threw `Nothing to repeat`: its `*.png`
  // branch was escaped as a regex literal except for the leading `*`.
  const assetMatcher = globToRegExp("assets/{*.png,*.jpg}");
  expectTrue(assetMatcher.test("assets/x.png"));
  expectTrue(assetMatcher.test("assets/x.jpg"));
  expectTrue(!assetMatcher.test("assets/x.gif"));
  expectTrue(globsOverlap("assets/{*.png,*.jpg}", "assets/x.png"));
  expectTrue(!globsOverlap("assets/{*.png,*.jpg}", "assets/x.gif"));

  const nestedMatcher = globToRegExp("src/{a*,b{c,d}}.ts");
  expectTrue(nestedMatcher.test("src/anything.ts"));
  expectTrue(nestedMatcher.test("src/bc.ts"));
  expectTrue(nestedMatcher.test("src/bd.ts"));
  expectTrue(!nestedMatcher.test("src/be.ts"));
});

test("malformed brace globs are typed and fail closed for collision checks", () => {
  expect(() => globToRegExp("assets/{*.png")).toThrow(OwnedPathsPatternError);
  expectTrue(
    globsOverlap("assets/{*.png", "docs/unrelated.md"),
    "an invalid Owned Paths entry must serialize instead of terminating dispatch",
  );
});

test("extensionless concrete files (Dockerfile, Makefile) match themselves", () => {
  expectTrue(globsOverlap("Dockerfile", "Dockerfile"));
  expectTrue(globsOverlap("Dockerfile", "./Dockerfile"));
  expectTrue(globsOverlap("./Dockerfile", "Dockerfile"));
  expectTrue(globsOverlap("Makefile", "Makefile"));
  // still owns everything beneath it, same as before
  expectTrue(globsOverlap("app/services", "app/services/api.ts"));
  // but a sibling file sharing the prefix is a different filesystem entity
  expectTrue(!globsOverlap("app/src/auth", "app/src/auth.ts"));
});

test("bare filenames with extensions match that basename at any repository depth", () => {
  const matcher = globToRegExp("acp.test.mjs");
  expectTrue(matcher.test("acp.test.mjs"));
  expectTrue(matcher.test("event-runtime/lib/adapters/acp.test.mjs"));
  expectTrue(!matcher.test("event-runtime/lib/adapters/acp.mjs"));
});

test("compiling a glob never consults the process CWD", () => {
  // `globToRegExp` is shared with the escalate gate, which compiles globs with
  // no repository in hand. If compilation consulted an ambient directory, a
  // stray root file would silently narrow an escalate_paths matcher and drop
  // escalations. Prove it by compiling the same glob from two working
  // directories — one that does hold a root `package.json`, one that does not
  // — in a child process, and requiring identical results.
  const withFile = mkdtempSync(path.join(tmpdir(), "owned-paths-cwd-with-"));
  const withoutFile = mkdtempSync(path.join(tmpdir(), "owned-paths-cwd-out-"));
  try {
    writeFileSync(path.join(withFile, "package.json"), "{}\n");
    const script = [
      `const { globToRegExp } = await import(${JSON.stringify(
        path.resolve(import.meta.dir, "owned-paths.mjs"),
      )});`,
      `const m = globToRegExp("package.json");`,
      `console.log(JSON.stringify([m.source, m.test("package.json"), m.test("fixtures/nested/package.json")]));`,
    ].join("\n");
    const run = (cwd) =>
      Bun.spawnSync({
        cmd: [process.execPath, "-e", script],
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      })
        .stdout.toString()
        .trim();
    const inWith = run(withFile);
    expectTrue(inWith.length > 0, "child process produced no output");
    expectEqual(JSON.parse(inWith).slice(1), [true, true]);
    expectEqual(run(withoutFile), inWith);
    // Explicitly passing no root, and passing an empty options bag, agree.
    expectTrue(globToRegExp("package.json", {}).test("nested/package.json"));
  } finally {
    rmSync(withFile, { recursive: true, force: true });
    rmSync(withoutFile, { recursive: true, force: true });
  }
});

test("a relative repoRoot is ignored rather than resolved against the CWD", () => {
  // A relative root would be joined onto `process.cwd()`, reintroducing exactly
  // the ambient dependency the option exists to avoid. Such a root must leave
  // the matcher at its broad any-depth default.
  for (const repoRoot of ["", ".", "orchestrator", "./orchestrator"]) {
    const matcher = globToRegExp("package.json", { repoRoot });
    expectTrue(matcher.test("package.json"), repoRoot);
    expectTrue(matcher.test("fixtures/nested/package.json"), repoRoot);
  }
});

test("globsOverlap threads repoRoot through to both sides", () => {
  const root = mkdtempSync(path.join(tmpdir(), "owned-paths-overlap-"));
  try {
    writeFileSync(path.join(root, "package.json"), "{}\n");
    // Root-free (the default everywhere but the handoff deviation gate): the
    // bare name is an any-depth basename and overlaps the nested file.
    expectTrue(globsOverlap("package.json", "fixtures/nested/package.json"));
    expectTrue(globsOverlap("fixtures/nested/package.json", "package.json"));
    // With the root named and a real file there, the bare entry means that one
    // file, so the nested path no longer overlaps -- in either argument order.
    expectTrue(
      !globsOverlap("package.json", "fixtures/nested/package.json", {
        repoRoot: root,
      }),
    );
    expectTrue(
      !globsOverlap("fixtures/nested/package.json", "package.json", {
        repoRoot: root,
      }),
    );
    // The root file itself still overlaps, and a wildcarded counterpart is
    // still compiled with the same root.
    expectTrue(
      globsOverlap("package.json", "package.json", { repoRoot: root }),
    );
    expectTrue(globsOverlap("*.json", "package.json", { repoRoot: root }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("globsOverlap with an unresolvable repoRoot keeps any-depth overlap", () => {
  const root = mkdtempSync(path.join(tmpdir(), "owned-paths-overlap-none-"));
  try {
    expectTrue(
      globsOverlap("package.json", "fixtures/nested/package.json", {
        repoRoot: root,
      }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an explicit repoRoot anchors a bare filename that resolves to a root file", () => {
  const root = mkdtempSync(path.join(tmpdir(), "owned-paths-root-"));
  try {
    writeFileSync(path.join(root, "package.json"), "{}\n");
    const matcher = globToRegExp("package.json", { repoRoot: root });
    expectTrue(matcher.test("package.json"));
    expectTrue(!matcher.test("fixtures/nested/package.json"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a repoRoot leaves an unresolvable bare filename matching at any depth", () => {
  const root = mkdtempSync(path.join(tmpdir(), "owned-paths-root-"));
  try {
    // Nothing named acp.test.mjs at the root, and a same-named directory must
    // not count as a resolution either — only a real file anchors.
    mkdirSync(path.join(root, "acp.test.mjs"));
    const matcher = globToRegExp("acp.test.mjs", { repoRoot: root });
    expectTrue(matcher.test("acp.test.mjs"));
    expectTrue(matcher.test("event-runtime/lib/adapters/acp.test.mjs"));
    expectTrue(!matcher.test("event-runtime/lib/adapters/acp.mjs"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("extensionless bare names stay prefix matchers in both modes", () => {
  const root = mkdtempSync(path.join(tmpdir(), "owned-paths-root-"));
  try {
    writeFileSync(path.join(root, "Dockerfile"), "FROM scratch\n");
    for (const matcher of [
      globToRegExp("Dockerfile"),
      globToRegExp("Dockerfile", { repoRoot: root }),
    ]) {
      expectTrue(matcher.test("Dockerfile"));
      expectTrue(matcher.test("Dockerfile/nested"));
      // Prefix matching is anchored at the root: a nested Dockerfile is a
      // different file and neither mode claims it.
      expectTrue(!matcher.test("services/api/Dockerfile"));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the case keyword matching gets wrong", () => {
  // Same vocabulary, unrelated files: must NOT collide.
  expectTrue(
    !pathsCollide(["app/ui/LoginButton.tsx"], ["server/auth/middleware.ts"]),
  );
  // Different vocabulary, same files: MUST collide.
  expectTrue(
    pathsCollide(
      ["app/pages/onboarding/**"],
      ["app/pages/onboarding/step2.tsx"],
    ),
  );
});

test("CW-363 and CLNT-609 are concurrent-safe (different repos, same globs)", () => {
  // Both own bin/worktree-*.sh and AGENTS.md, but in different repos. The
  // dispatcher scopes collision checks per repo; within one repo they'd block.
  const a = ["bin/worktree-*.sh", "AGENTS.md"];
  const b = ["bin/worktree-*.sh", "AGENTS.md"];
  expectTrue(pathsCollide(a, b), "same repo: must serialize");
});

test("nextDispatchable skips collisions and does not treat unparseable Owned Paths as a whole-repo lock (GH-2492)", () => {
  const inFlight = [{ id: "A", ownedPaths: ["app/services/**"] }];
  const candidates = [
    { id: "B", ownedPaths: ["app/services/api.ts"] }, // collides
    { id: "C", ownedPaths: [] }, // unparseable does not collide with A
    { id: "D", ownedPaths: ["docs/**"] }, // free
  ];
  expectEqual(nextDispatchable(candidates, inFlight)?.id, "C");
});

test("unparseable Owned Paths still dispatches when nothing is in flight", () => {
  const candidates = [{ id: "C", ownedPaths: [] }];
  expectEqual(nextDispatchable(candidates, [])?.id, "C");
});

test("two unparseable-Owned-Paths tickets do not lock the entire repo against each other (GH-2492)", () => {
  const inFlight = [{ id: "A", ownedPaths: [] }];
  const candidates = [{ id: "B", ownedPaths: [] }];
  expectEqual(nextDispatchable(candidates, inFlight)?.id, "B");
});

test("nothing dispatchable returns undefined rather than throwing", () => {
  expectEqual(nextDispatchable([], []), undefined);
});

test("accepts fenced code blocks, not just bullets (real CLNT-616 shape)", () => {
  const desc = `## Source File Pointers

Read-only reference.

## Owned Paths

\`\`\`
app/src/landing-page/components/Hero.tsx
\`\`\`

Plus, only if you add the recommended coverage below:

\`\`\`
app/src/landing-page/components/Hero.test.tsx
\`\`\`

## Verification Command

    npm test`;
  expectEqual(parseOwnedPaths(desc), [
    "app/src/landing-page/components/Hero.tsx",
    "app/src/landing-page/components/Hero.test.tsx",
  ]);
});

test("prose inside the section is not mistaken for a path", () => {
  const desc = `## Owned Paths

Only touch these:

- \`app/api.ts\`

Everything else is off limits.`;
  expectEqual(parseOwnedPaths(desc), ["app/api.ts"]);
});

test("indented code blocks work too", () => {
  const desc =
    "## Owned Paths\n\n    src/main.ts\n    src/**/*.test.ts\n\n## Next";
  expectEqual(parseOwnedPaths(desc), ["src/main.ts", "src/**/*.test.ts"]);
});

test("a trailing change-kind annotation doesn't sink the path (CLNT-765/768/764 shape)", () => {
  const desc =
    "## Owned Paths\n\n* `src/analytics/kpis/avgBasePriceByProduct.ts` (new)\n* `src/analytics/kpis/existing.ts` (modified)\n";
  expectEqual(parseOwnedPaths(desc), [
    "src/analytics/kpis/avgBasePriceByProduct.ts",
    "src/analytics/kpis/existing.ts",
  ]);
});

test("owned path closure flags missing required direct outputs", () => {
  const policy = {
    direct: [{ source: "shared/**", requires: ["dist/**", "plugins/core/**"] }],
  };
  expectEqual(
    ownedPathsClosureGaps({
      ownedPaths: ["shared/**"],
      ownedPathsPolicy: policy,
    }),
    [
      {
        rule: "direct",
        requiredPath: "dist/**",
        requiredBy: "shared/**",
      },
      {
        rule: "direct",
        requiredPath: "plugins/core/**",
        requiredBy: "shared/**",
      },
    ],
  );
});

test("owned path closure passes when required paths are also owned", () => {
  const policy = {
    direct: [{ source: "shared/**", requires: ["dist/**", "plugins/core/**"] }],
  };
  expectEqual(
    ownedPathsClosureGaps({
      ownedPaths: ["shared/**", "dist/**", "plugins/core/**"],
      ownedPathsPolicy: policy,
    }),
    [],
  );
});

const registryDigestPolicy = {
  registryDigest: {
    inputs: REGISTRY_INPUT_GLOBS,
    baseline: REGISTRY_DIGEST_BASELINE_PATH,
  },
};

test("registry inputs require owning the zero-pack digest baseline when configured", () => {
  const ownedPaths = [
    "event-runtime/agents/triage-scan.md",
    "event-runtime/agents/triage-scan.json",
  ];
  const expectedGap = {
    rule: "registry-digest",
    requiredPath: REGISTRY_DIGEST_BASELINE_PATH,
    requiredBy: "event-runtime/agents/triage-scan.md",
  };

  expectEqual(
    ownedPathsClosureGaps({
      ownedPaths,
      ownedPathsPolicy: registryDigestPolicy,
    }),
    [expectedGap],
  );
  expectEqual(
    ownedPathsClosureGaps({
      ownedPaths: [...ownedPaths, REGISTRY_DIGEST_BASELINE_PATH],
      ownedPathsPolicy: registryDigestPolicy,
    }),
    [],
  );
  expectEqual(formatOwnedPathClosureGaps([expectedGap]), [
    "own event-runtime/lib/registry.test.mjs: registry input event-runtime/agents/triage-scan.md changes the zero-pack digest baseline",
  ]);
});

test("a present malformed registry digest policy fails closed", () => {
  const malformedPolicies = [
    { registryDigest: { inputs: ["event-runtime/agents/**"] } },
    {
      registryDigest: {
        inputs: "event-runtime/agents/**",
        baseline: REGISTRY_DIGEST_BASELINE_PATH,
      },
    },
    {
      registryDigest: {
        inputs: [],
        baseline: REGISTRY_DIGEST_BASELINE_PATH,
      },
    },
  ];

  for (const ownedPathsPolicy of malformedPolicies) {
    try {
      ownedPathsClosureGaps({ ownedPaths: [], ownedPathsPolicy });
      throw new Error("expected malformed registry digest policy to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(OwnedPathsPolicyError);
      expect(error.code).toBe("invalid_owned_paths_policy");
    }
  }

  expectEqual(
    ownedPathsClosureGaps({ ownedPaths: [], ownedPathsPolicy: {} }),
    [],
  );
  expectEqual(
    ownedPathsClosureGaps({
      ownedPaths: [],
      ownedPathsPolicy: { registryDigest: null },
    }),
    [],
  );
});

test("each registry data input requires the digest baseline, but unrelated paths do not", () => {
  for (const input of [
    "event-runtime/event-types.json",
    "event-runtime/edges.json",
    "event-runtime/schedules.json",
  ]) {
    expectEqual(
      ownedPathsClosureGaps({
        ownedPaths: [input],
        ownedPathsPolicy: registryDigestPolicy,
      }),
      [
        {
          rule: "registry-digest",
          requiredPath: REGISTRY_DIGEST_BASELINE_PATH,
          requiredBy: input,
        },
      ],
    );
  }

  expectEqual(
    ownedPathsClosureGaps({
      ownedPaths: ["event-runtime/lib/planner.mjs"],
      ownedPathsPolicy: registryDigestPolicy,
    }),
    [],
  );
});

test("a broad glob that owns the baseline satisfies registry digest closure", () => {
  expectEqual(
    ownedPathsClosureGaps({
      ownedPaths: ["event-runtime/**"],
      ownedPathsPolicy: registryDigestPolicy,
    }),
    [],
  );
});

test("registry digest closure is opt-in and ignores unanchored wildcards", () => {
  expectEqual(
    ownedPathsClosureGaps({
      ownedPaths: ["event-runtime/agents/foo.md"],
    }),
    [],
  );

  for (const ownedPath of ["*.json", "**/*.json"]) {
    expectEqual(
      ownedPathsClosureGaps({
        ownedPaths: [ownedPath],
        ownedPathsPolicy: registryDigestPolicy,
      }),
      [],
    );
  }

  expectEqual(
    ownedPathsClosureGaps({
      ownedPaths: ["event-runtime/**/*.json"],
      ownedPathsPolicy: registryDigestPolicy,
    }),
    [
      {
        rule: "registry-digest",
        requiredPath: REGISTRY_DIGEST_BASELINE_PATH,
        requiredBy: "event-runtime/**/*.json",
      },
    ],
  );
});

test("registry input overlap respects path segments and root-level inputs", () => {
  const policy = {
    registryDigest: {
      inputs: [
        "event-runtime/agents/*.md",
        "lib/foobar/*.json",
        "pins.json",
        "event-types.json",
      ],
      baseline: REGISTRY_DIGEST_BASELINE_PATH,
    },
  };
  const gap = (owned) =>
    ownedPathsClosureGaps({ ownedPaths: [owned], ownedPathsPolicy: policy });

  for (const owned of [
    "**/agents/*.md",
    "pins.json",
    "*.json",
    "**/pins.json",
  ]) {
    expectEqual(gap(owned), [
      {
        rule: "registry-digest",
        requiredPath: REGISTRY_DIGEST_BASELINE_PATH,
        requiredBy: owned,
      },
    ]);
  }
  expectEqual(gap("**/subagents/*.md"), []);
  expectEqual(gap("**/lib/foo*"), []);
  expectEqual(gap("**/*.json"), []);
  expectEqual(gap("event-runtime/**"), []);
});

test("pin manifests require owning generated output manifests", () => {
  const repo = mkdtempSync(path.join(tmpdir(), "owned-paths-closure-"));
  try {
    mkdirSync(path.join(repo, "event-runtime/agents"), { recursive: true });
    writeFileSync(
      path.join(repo, "event-runtime/agents/triage-scan.json"),
      `${JSON.stringify({ pins: { "event-runtime/schemas/triage-scan.output.json": "factory" } })}\n`,
    );
    const requirements = readPinManifestRequirements(repo, [
      "event-runtime/agents/*.json",
    ]);
    expectEqual(requirements, [
      {
        manifestPath: "event-runtime/agents/triage-scan.json",
        pinnedPaths: ["event-runtime/schemas/triage-scan.output.json"],
      },
    ]);

    expectEqual(
      ownedPathsClosureGaps({
        ownedPaths: ["event-runtime/schemas/triage-scan.output.json"],
        ownedPathsPolicy: {
          direct: [],
          pinManifests: ["event-runtime/agents/*.json"],
        },
        pinManifestRequirements: requirements,
      }),
      [
        {
          rule: "pin-manifest",
          requiredPath: "event-runtime/agents/triage-scan.json",
          requiredBy: "event-runtime/schemas/triage-scan.output.json",
          manifestPath: "event-runtime/agents/triage-scan.json",
        },
      ],
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// WM-1002: the shipped manifests pin pack-root-relative keys (`agents/*.md`),
// but Owned Paths and the manifest path are repo-root-relative. Without
// normalization the closure guard compared mismatched namespaces and never
// flagged the missing JSON manifest, so a ticket could edit a pinned prompt
// while lacking ownership of the manifest needed to re-pin it.
test("pin-manifest gap: shipped layout (agents/*.md keys) flags the missing JSON manifest", () => {
  const repo = mkdtempSync(path.join(tmpdir(), "owned-paths-closure-"));
  try {
    mkdirSync(path.join(repo, "event-runtime/agents"), { recursive: true });
    writeFileSync(
      path.join(repo, "event-runtime/agents/triage-scan.json"),
      `${JSON.stringify({
        pins: {
          "agents/triage-scan.md": "sha256:aaa",
          "schemas/triage-scan.input.json": "sha256:bbb",
        },
      })}\n`,
    );
    const requirements = readPinManifestRequirements(repo, [
      "event-runtime/agents/*.json",
    ]);
    // Pin keys are normalized to repo-root-relative before comparison.
    expectEqual(requirements, [
      {
        manifestPath: "event-runtime/agents/triage-scan.json",
        pinnedPaths: [
          "event-runtime/agents/triage-scan.md",
          "event-runtime/schemas/triage-scan.input.json",
        ],
      },
    ]);

    // Owning the prompt but not its JSON manifest is a pin-manifest gap.
    expectEqual(
      ownedPathsClosureGaps({
        ownedPaths: [
          "event-runtime/agents/triage-scan.md",
          REGISTRY_DIGEST_BASELINE_PATH,
        ],
        ownedPathsPolicy: {
          direct: [],
          pinManifests: ["event-runtime/agents/*.json"],
        },
        pinManifestRequirements: requirements,
      }),
      [
        {
          rule: "pin-manifest",
          requiredPath: "event-runtime/agents/triage-scan.json",
          requiredBy: "event-runtime/agents/triage-scan.md",
          manifestPath: "event-runtime/agents/triage-scan.json",
        },
      ],
    );

    // Owning both the prompt and its manifest satisfies closure.
    expectEqual(
      ownedPathsClosureGaps({
        ownedPaths: [
          "event-runtime/agents/triage-scan.md",
          "event-runtime/agents/triage-scan.json",
          REGISTRY_DIGEST_BASELINE_PATH,
        ],
        ownedPathsPolicy: {
          direct: [],
          pinManifests: ["event-runtime/agents/*.json"],
        },
        pinManifestRequirements: requirements,
      }),
      [],
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("pin-manifest normalization: already-root-relative keys are not double-prefixed", () => {
  const repo = mkdtempSync(path.join(tmpdir(), "owned-paths-closure-"));
  try {
    mkdirSync(path.join(repo, "event-runtime/agents"), { recursive: true });
    writeFileSync(
      path.join(repo, "event-runtime/agents/triage-scan.json"),
      `${JSON.stringify({
        pins: { "event-runtime/schemas/triage-scan.output.json": "sha256:ccc" },
      })}\n`,
    );
    expectEqual(
      readPinManifestRequirements(repo, ["event-runtime/agents/*.json"]),
      [
        {
          manifestPath: "event-runtime/agents/triage-scan.json",
          pinnedPaths: ["event-runtime/schemas/triage-scan.output.json"],
        },
      ],
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("pin-manifest normalization: an escaping pin path fails closed", () => {
  const repo = mkdtempSync(path.join(tmpdir(), "owned-paths-closure-"));
  try {
    mkdirSync(path.join(repo, "event-runtime/agents"), { recursive: true });
    writeFileSync(
      path.join(repo, "event-runtime/agents/triage-scan.json"),
      `${JSON.stringify({ pins: { "../../etc/passwd": "sha256:ddd" } })}\n`,
    );
    expect(() =>
      readPinManifestRequirements(repo, ["event-runtime/agents/*.json"]),
    ).toThrow(/outside the repository/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("supports level 3 numbered headers (### 2. Owned Paths) and colons", () => {
  const desc = `## 1. Problem & Context

Some background.

### 2. Owned Paths:

- \`orchestrator/owned-paths.mjs\`
- \`orchestrator/owned-paths.test.mjs\`

### 3. Verification Command

    bun test`;
  expectEqual(parseOwnedPaths(desc), [
    "orchestrator/owned-paths.mjs",
    "orchestrator/owned-paths.test.mjs",
  ]);
});

test("supports level 2 numbered header (## 2. Owned Paths)", () => {
  const desc = `## 2. Owned Paths

- \`orchestrator/owned-paths.mjs\``;
  expectEqual(parseOwnedPaths(desc), ["orchestrator/owned-paths.mjs"]);
});

test("supports colon in level 2 header (## Owned Paths:)", () => {
  const desc = `## Owned Paths:

- \`app/services/api.ts\`
- \`app/services/auth.ts\``;
  expectEqual(parseOwnedPaths(desc), [
    "app/services/api.ts",
    "app/services/auth.ts",
  ]);
});

test("supports level 4 numbered headers (#### 4. Owned Paths)", () => {
  const desc = `#### 4. Owned Paths

- \`event-runtime/cli.mjs\``;
  expectEqual(parseOwnedPaths(desc), ["event-runtime/cli.mjs"]);
});

// WM-677: advisory mode needs the overlap as pairs (to record it) and a narrow
// hard-conflict predicate (to still refuse). These pin the boundary between
// "textual overlap a rebase resolves" and "the same file, or everything".
test("pathOverlaps returns every overlapping pair, in order", () => {
  expectEqual(
    pathOverlaps(
      ["src/api/**", "docs/a.md"],
      ["src/api/routes.ts", "docs/a.md", "lib/x.mjs"],
    ),
    [
      { a: "src/api/**", b: "src/api/routes.ts" },
      { a: "docs/a.md", b: "docs/a.md" },
    ],
  );
  expectEqual(pathOverlaps(["a.md"], ["b.md"]), []);
});

test("match-everything globs recognize the fail-closed sentinel", () => {
  for (const glob of ["**", "**/*", "**/**", "**/**/*", "./**/**/"]) {
    expectTrue(isMatchEverythingGlob(glob), `${glob} matches every path`);
  }
  for (const glob of ["*", "*/**", "src/**", "**/*/*"]) {
    expectTrue(!isMatchEverythingGlob(glob), `${glob} is not whole-repo`);
  }
});

test("hardPathConflicts: whole-repo claim on either side — nothing else", () => {
  // Containment, shared-prefix, same-glob, and even the SAME concrete file are
  // NOT hard: same file is not same lines, and a rebase resolves it.
  expectEqual(hardPathConflicts(["src/api/**"], ["src/api/routes.ts"]), []);
  expectEqual(
    hardPathConflicts(["src/**/*.test.mjs"], ["src/lib/registry.test.mjs"]),
    [],
  );
  expectEqual(hardPathConflicts(["views/*.tsx"], ["views/*.tsx"]), []);
  expectEqual(hardPathConflicts(["docs/a.md"], ["docs/a.md"]), []);
  // Every spelling equivalent to `**` is hard against anything it reaches.
  for (const glob of ["**", "**/*", "**/**", "**/**/*"]) {
    expectTrue(hardPathConflicts([glob], ["docs/a.md"]).length === 1);
    expectTrue(hardPathConflicts(["docs/a.md"], [glob]).length === 1);
  }
});

// WM-718: the worker runs the ticket's own Verification Command at handoff, so
// it has to read the same section every agent has been reading by eye.
test("parseVerificationCommand: fenced block under '## Verification Command'", () => {
  expectEqual(
    parseVerificationCommand(
      "## Owned Paths\n- src/**\n\n## Verification Command\n\n```\ncd event-runtime/web && bun run build && bun test\n```\n\nPriority: High\n",
    ),
    "cd event-runtime/web && bun run build && bun test",
  );
});

test("parseVerificationCommand: '## Verification' heading, backticked single line, prose after it ignored", () => {
  expectEqual(
    parseVerificationCommand(
      "## Verification\n\n`bun test orchestrator/repos-config.test.mjs`\nAlso confirm bun 1.3.14 accepts `bun test event-runtime/lib`.\n",
    ),
    "bun test orchestrator/repos-config.test.mjs",
  );
});

test("parseVerificationCommand: multi-line fenced block joins with && and drops comments/continuations", () => {
  expectEqual(
    parseVerificationCommand(
      "### Verification Command\n```bash\n# unit slice first\n$ bun test event-runtime/lib \\\n    --timeout 20000\nbun build/emit.mjs --check\n```\n",
    ),
    "bun test event-runtime/lib --timeout 20000 && bun build/emit.mjs --check",
  );
});

test("parseVerificationCommand: bare command line accepted, prose and missing section rejected", () => {
  expectEqual(
    parseVerificationCommand("## Verification Command\nbun test\n"),
    "bun test",
  );
  expectEqual(
    parseVerificationCommand(
      "## Verification Command\nRun the usual suite and eyeball the output.\n",
    ),
    null,
  );
  expectEqual(parseVerificationCommand("## Owned Paths\n- a.mjs\n"), null);
  expectEqual(parseVerificationCommand("## Verification\n\n```\n```\n"), null);
  // "Verification Evidence"-style headings are not the command section.
  expectEqual(
    parseVerificationCommand("## Verification evidence\n`bun test`\n"),
    null,
  );
});

test("parseVerificationSpec: distinct diagnostics for absent, embedded, generic/vague, incomplete manual, and unavailable dependency (GH-2500)", () => {
  // Absent verification
  const missing = parseVerificationSpec("## Owned Paths\n- src/a.ts\n");
  expect(missing.ok).toBe(false);
  expect(missing.status).toBe("missing_verification");

  // Command embedded outside a supported verification section
  const embedded = parseVerificationSpec(`## Acceptance Criteria
- [ ] Run \`bun test src/a.test.ts\` and confirm it passes.

## Owned Paths
- src/a.ts
`);
  expect(embedded.ok).toBe(false);
  expect(embedded.status).toBe("embedded_outside_verification_section");
  expect(embedded.embeddedCommands[0]).toEqual({
    heading: "Acceptance Criteria",
    command: "bun test src/a.test.ts",
  });
  expect(embedded.diagnostic).toContain(
    "embedded outside a supported verification section",
  );
  expect(embedded.diagnostic).toContain("bun test src/a.test.ts");

  // Generic substitute alone rejected; combined with targeted test accepted
  const generic = parseVerificationSpec(
    "## Verification Command\n```bash\ngit diff --check\n```\n",
  );
  expect(generic.ok).toBe(false);
  expect(generic.status).toBe("generic_or_vague_verification");

  const combined = parseVerificationSpec(
    "## Verification Command\n```bash\nbun test src/a.test.ts && git diff --check\n```\n",
  );
  expect(combined.ok).toBe(true);
  expect(combined.mode).toBe("command");

  // Vague manual prose rejected
  const vague = parseVerificationSpec(
    "## Verification Command\nVerify manually in browser.\n",
  );
  expect(vague.ok).toBe(false);
  expect(vague.status).toBe("generic_or_vague_verification");

  // Numbered heading supported by shared parser
  const numbered = parseVerificationSpec(
    "### 3. Verification Command:\n`bun test src/a.test.ts`\n",
  );
  expect(numbered.ok).toBe(true);
  expect(numbered.command).toBe("bun test src/a.test.ts");

  // Valid structured Manual Verification (manual-only route)
  const validManual = parseVerificationSpec(`## Owned Paths
- app/styles/mobile.css

## Manual Verification
- **Setup:** Local dev server on iPhone 14 viewport (390x844), seeded demo account.
- **Steps:** Open /dashboard, tap menu button, scroll to bottom.
- **Pass criteria:** Header stays sticky without horizontal overflow or overlapping cards.
- **Evidence:** Before/after mobile screenshots attached to the PR.
`);
  expect(validManual.ok).toBe(true);
  expect(validManual.mode).toBe("manual");
  expect(validManual.manual.complete).toBe(true);
  expect(validManual.manual.missingFields).toEqual([]);

  // Incomplete Manual Verification names missing fields
  const incompleteManual = parseVerificationSpec(`## Manual Verification
- **Setup:** Local dev server.
- **Steps:** Open /dashboard.
`);
  expect(incompleteManual.ok).toBe(false);
  expect(incompleteManual.status).toBe("incomplete_manual_verification");
  expect(incompleteManual.manual.missingFields).toEqual([
    "Pass criteria",
    "Evidence",
  ]);
  expect(incompleteManual.diagnostic).toContain("Pass criteria, Evidence");

  // Unavailable dependency reported explicitly
  const unavailable = parseVerificationSpec(`## Manual Verification
- **Setup:** Physical iOS device with Apple Pay sandbox card.
- **Steps:** Complete checkout with Apple Pay.
- **Pass criteria:** Receipt renders with transaction ID.
- **Evidence:** Device screen recording.
- **Unavailable dependency:** Requires physical iOS device with Apple Pay wallet not available in runner environment.
`);
  expect(unavailable.ok).toBe(false);
  expect(unavailable.status).toBe("manual_dependency_unavailable");
  expect(unavailable.diagnostic).toContain("physical iOS device");

  // Command paired with explicit Manual Verification preserves command mode + manual metadata
  const paired = parseVerificationSpec(`## Verification Command
\`npx playwright test tests/checkout.spec.ts\`

## Manual Verification
- **Setup:** Staging checkout with demo card.
- **Steps:** Submit form on mobile Safari.
- **Pass criteria:** Confirmation banner visible above the fold.
- **Evidence:** Screenshot attached to PR.
`);
  expect(paired.ok).toBe(true);
  expect(paired.mode).toBe("command");
  expect(paired.command).toBe("npx playwright test tests/checkout.spec.ts");
  expect(paired.manual.complete).toBe(true);
});

test("parseManualVerificationOutcome and diagnoseVerificationCommandExecution (GH-2500)", () => {
  expect(
    parseManualVerificationOutcome(
      "## Handoff\n- Manual verification: pass — attached 390px screenshot\n",
    ),
  ).toEqual({ outcome: "pass", evidence: "attached 390px screenshot" });
  expect(
    parseManualVerificationOutcome(
      "- Manual verification: blocked — staging OAuth sandbox unreachable",
    ),
  ).toEqual({
    outcome: "blocked",
    evidence: "staging OAuth sandbox unreachable",
  });
  expect(parseManualVerificationOutcome("no manual line here")).toEqual({
    outcome: null,
    evidence: null,
  });

  // Unexecutable command (exit 127 / missing binary) vs normal failing test (exit 1)
  const missingBin = diagnoseVerificationCommandExecution({
    passed: false,
    exitCode: 127,
    output: "sh: 1: vitest: command not found",
  });
  expect(missingBin?.code).toBe("verification_command_unexecutable");
  expect(missingBin?.detail).toContain("could not execute where verified");

  const assertionFail = diagnoseVerificationCommandExecution({
    passed: false,
    exitCode: 1,
    output: "AssertionError: expected 200 to equal 500",
  });
  expect(assertionFail).toBeNull();
});

test("broad Owned Paths exclusive dispatch route: broad-only eligible, broad collision, narrow concurrency, and distinct missing/malformed (GH-2502)", () => {
  const scopeExclusiveDesc = `## Owned Paths
- \`legalease/main/templates/**\`
- **Broad scope:** exclusive — cross-cutting mobile accessibility template migration
`;
  const repoExclusiveDesc = `## Owned Paths
- \`**\`
- **Broad scope:** repo-exclusive — repository-wide lint and formatter migration
`;
  const narrowOverlapDesc = `## Owned Paths
- \`legalease/main/templates/case_detail.html\`
`;
  const narrowDisjointDesc = `## Owned Paths
- \`legalease/billing/invoice.py\`
`;
  const narrowDisjoint2Desc = `## Owned Paths
- \`legalease/auth/views.py\`
`;
  const missingDesc = `## Problem & Context
No owned paths at all.`;

  // 1. Parsing & classification keeps all 4 states distinct
  const scopeAnalysis = analyzeOwnedPathsScope(scopeExclusiveDesc);
  expect(scopeAnalysis.kind).toBe("broad_explained");
  expect(scopeAnalysis.exclusiveMode).toBe("exclusive");
  expect(scopeAnalysis.paths).toEqual(["legalease/main/templates/**"]);
  expect(scopeAnalysis.collisionPaths).toEqual(["legalease/main/templates/**"]);
  expect(scopeAnalysis.rationale).toContain("mobile accessibility");

  const repoAnalysis = analyzeOwnedPathsScope(repoExclusiveDesc);
  expect(repoAnalysis.kind).toBe("broad_explained");
  expect(repoAnalysis.exclusiveMode).toBe("repo-exclusive");
  expect(repoAnalysis.collisionPaths).toEqual(["**"]);
  expect(effectiveCollisionPaths(repoExclusiveDesc)).toEqual(["**"]);

  const missingAnalysis = analyzeOwnedPathsScope(missingDesc);
  expect(missingAnalysis.kind).toBe("missing_or_malformed");
  expect(missingAnalysis.collisionPaths).toEqual([]);

  const badRationale = parseBroadOwnedPathsDeclaration(
    "## Owned Paths\n- `src/**`\n- **Broad scope:** exclusive — TBD\n",
  );
  expect(badRationale.declared).toBe(true);
  expect(badRationale.valid).toBe(false);
  expect(badRationale.diagnostic).toContain("concrete rationale");

  // 2. Broad-only eligible when no colliding work is in flight
  const broadCandidate = {
    identifier: "CLNT-100",
    description: scopeExclusiveDesc,
  };
  const repoCandidate = {
    identifier: "CLNT-101",
    description: repoExclusiveDesc,
  };
  expect(nextDispatchable([broadCandidate], [])?.identifier).toBe("CLNT-100");
  expect(nextDispatchable([repoCandidate], [])?.identifier).toBe("CLNT-101");

  // 3. Broad collision:
  //    - scope-exclusive collides with overlapping narrow ticket, allows disjoint narrow ticket
  const narrowOverlap = {
    identifier: "CLNT-102",
    description: narrowOverlapDesc,
  };
  const narrowDisjoint = {
    identifier: "CLNT-103",
    description: narrowDisjointDesc,
  };
  const narrowDisjoint2 = {
    identifier: "CLNT-104",
    description: narrowDisjoint2Desc,
  };
  expect(
    nextDispatchable([narrowOverlap, narrowDisjoint], [broadCandidate])
      ?.identifier,
  ).toBe("CLNT-103");
  expect(nextDispatchable([broadCandidate], [narrowOverlap])).toBeUndefined();
  expect(nextDispatchable([broadCandidate], [narrowDisjoint])?.identifier).toBe(
    "CLNT-100",
  );

  //    - repo-exclusive waits when ANY ticket is in flight, and blocks ALL others while running
  expect(nextDispatchable([repoCandidate], [narrowDisjoint])).toBeUndefined();
  expect(
    nextDispatchable([narrowDisjoint, narrowDisjoint2], [repoCandidate]),
  ).toBeUndefined();

  // 4. Normal narrow concurrency remains unaffected
  expect(
    nextDispatchable([narrowDisjoint2], [narrowDisjoint])?.identifier,
  ).toBe("CLNT-104");

  // 5. Lock-holder diagnostics distinguish exclusive, repo-exclusive, and unexplained broad
  const contention = ownedPathsContention(
    [broadCandidate],
    [narrowOverlap, narrowDisjoint],
  );
  expect(contention).toHaveLength(1);
  expect(contention[0]).toMatchObject({
    identifier: "CLNT-100",
    state: "in_progress",
    scopeKind: "broad_explained",
    exclusiveMode: "exclusive",
    broadExplained: true,
    collidesWith: ["CLNT-102"],
  });
});
