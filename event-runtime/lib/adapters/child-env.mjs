import { FACTORY_ROOT } from "../config.mjs";

export const BASE_INHERITED_ENV = [
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LOGNAME",
  "PATH",
  "SHELL",
  "TERM",
  "TMPDIR",
  "USER",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
];

export const RUNTIME_IDENTITY_ENV = [
  "FACTORY_EVENT_HOME",
  "FACTORY_EVENT_PORT",
  "FACTORY_EVENT_SECRET",
  "FACTORY_EVENT_ENV",
  // The control bearer travels with runtime identity: a child that reconnects
  // to this worker's control API needs it, while BASE_INHERITED_ENV must not
  // expose it to adapters that do not inherit that identity. PUSH_CREDENTIAL_ENV
  // remains reserved for explicitly mutating definitions and push transport.
  "FACTORY_CONTROL_API_TOKEN",
];

// These are assigned from a dispatch RunSpec by the worker, rather than
// inherited from the worker process. Keep the list explicit so adapters do
// not accidentally strip the identity the dispatch prompt needs for its PR
// handoff.
export const DISPATCH_IDENTITY_ENV = [
  "FACTORY_RUN_ID",
  "FACTORY_TICKET",
  "FACTORY_REPO",
  "FACTORY_RESULT_PATH",
];

// Cell credentials for definitions that declare `capabilities.cells`. Like
// DISPATCH_IDENTITY_ENV these are supplied explicitly by the worker rather than
// blanket-inherited from the worker process: an agent with no cell capability
// must never see the celld bearer. FACTORY_CELL_ENDPOINT would also be removed
// by a `stripPrefixes: ["FACTORY_"]` adapter, so both are re-asserted after the
// strip loops.
export const CELL_CAPABILITY_ENV = ["CELL_AUTH_TOKEN", "FACTORY_CELL_ENDPOINT"];

/** True when a registry definition declares at least one cell binding. */
export function hasCellCapabilities(def) {
  const cells = def?.capabilities?.cells;
  return Array.isArray(cells) && cells.length > 0;
}

export const PUSH_CREDENTIAL_ENV = [
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "GITHUB_TOKEN",
  "GH_TOKEN",
];

export const PROVIDER_CREDENTIAL_ENV = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_API_KEY",
  "MISTRAL_API_KEY",
  "DEEPSEEK_API_KEY",
  "GROQ_API_KEY",
  // Nested-session markers, not keys; all adapters strip them to avoid inheriting Claude Code's interactive context.
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
];

/**
 * Workspace-relative packaging of RunSpec.harness. This module deliberately
 * remains independent of adapter initialization, so adapters can share the
 * contract without introducing a registry cycle.
 */
export const HARNESS_LAYOUT = Object.freeze({
  skills: Object.freeze({
    source: (name) => ["plugins", "core", "skills", name],
    dest: (name) => [".claude", "skills", name],
    type: "dir",
  }),
  commands: Object.freeze({
    source: (name) => ["plugins", "core", "commands", `${name}.md`],
    dest: (name) => [".claude", "commands", `${name}.md`],
    type: "file",
  }),
  subagents: Object.freeze({
    source: (name) => ["plugins", "core", "agents", `${name}.md`],
    dest: (name) => [".claude", "agents", `${name}.md`],
    type: "file",
  }),
});

export const KILL_GRACE_MS = 30_000;

export const PROMPT_SUFFIX =
  "\n\n---\nInput is at ./input.json. Write the factory.agent-result/v1 envelope to ./result.json (or $FACTORY_RESULT_PATH when set). Work only inside this directory.";

/**
 * Prompt bytes are verified by the registry before they reach an adapter.
 * `promptPath` remains provenance only: re-reading it would bypass that pin.
 */
export function verifiedPrompt(def, adapter) {
  if (typeof def?.promptText !== "string") {
    throw new Error(
      `${adapter}: definition ${def?.ref ?? "<unknown>"} has no verified promptText (registry-loaded definitions only)`,
    );
  }
  return def.promptText + PROMPT_SUFFIX;
}

/**
 * Build an adapter child environment from the worker allowlist.
 *
 * Only an explicit boolean mutating value grants push credentials. Adapters
 * express their intentional differences through the options rather than
 * maintaining copies of this authority boundary.
 */
export function safeChildEnvironment(
  env = {},
  defOrOpts = {},
  {
    factoryRoot = FACTORY_ROOT,
    inheritRuntimeIdentity = false,
    extraStrip = [],
    stripPrefixes = [],
  } = {},
) {
  const isMutating =
    typeof defOrOpts === "boolean" ? defOrOpts : defOrOpts?.mutating === true;
  const inherited = [
    ...BASE_INHERITED_ENV,
    ...(inheritRuntimeIdentity ? RUNTIME_IDENTITY_ENV : []),
    ...(isMutating ? PUSH_CREDENTIAL_ENV : []),
  ];
  const childEnv = Object.fromEntries(
    inherited.flatMap((key) =>
      process.env[key] === undefined ? [] : [[key, process.env[key]]],
    ),
  );

  Object.assign(childEnv, env);
  childEnv.FACTORY_ROOT = factoryRoot;
  // Prevent non-interactive git commands from hanging waiting for an editor
  // or terminal credential prompt inside headless agent runs (friction-log F-17).
  if (childEnv.GIT_EDITOR === undefined) childEnv.GIT_EDITOR = "true";
  if (childEnv.GIT_SEQUENCE_EDITOR === undefined)
    childEnv.GIT_SEQUENCE_EDITOR = "true";
  if (childEnv.GIT_TERMINAL_PROMPT === undefined)
    childEnv.GIT_TERMINAL_PROMPT = "0";

  for (const key of [...PROVIDER_CREDENTIAL_ENV, ...extraStrip]) {
    delete childEnv[key];
  }
  for (const key of Object.keys(childEnv)) {
    if (stripPrefixes.some((prefix) => key.startsWith(prefix))) {
      delete childEnv[key];
    }
  }
  if (!isMutating) {
    for (const key of PUSH_CREDENTIAL_ENV) {
      delete childEnv[key];
    }
  }
  // Dispatch identity is supplied explicitly by the worker from the RunSpec;
  // re-assert it after the strip loops so an `extraStrip` entry or a
  // `stripPrefixes: ["FACTORY_"]` adapter cannot silently remove it.
  for (const key of DISPATCH_IDENTITY_ENV) {
    if (env[key] !== undefined) childEnv[key] = env[key];
  }
  // Cell credentials follow the same explicit-from-the-worker rule, and are
  // gated on the definition actually declaring `capabilities.cells`: a
  // definition without cells never carries them, even if a caller put them in
  // `env`.
  const cellDef = typeof defOrOpts === "boolean" ? null : defOrOpts;
  const cellCapable = hasCellCapabilities(cellDef);
  for (const key of CELL_CAPABILITY_ENV) {
    if (cellCapable && env[key] !== undefined) childEnv[key] = env[key];
    else if (!cellCapable) delete childEnv[key];
  }

  return childEnv;
}
