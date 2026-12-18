#!/usr/bin/env bun
/**
 * Harness packs -> per-harness packaging (WM-849).
 *
 *   bun build/emit.mjs           # regenerate plugins/ and dist/
 *   bun build/emit.mjs --check   # CI: fail if the tree isn't reproducible
 *   bun build/emit.mjs --link    # symlink this machine's harnesses at shared/
 *   bun build/emit.mjs --link-bin # symlink bin/factory -> ~/.local/bin/factory
 *   bun build/emit.mjs --nodes   # sync and link emitted packs to nodes.yaml
 *   bun build/emit.mjs --node <name> # sync and link to one configured node
 *   bun run link-repos           # symlink plugins/core/commands/ into every
 *                                 # configured repo's .claude/commands/ — run
 *                                 # this whenever a /factory-* command is
 *                                 # added or removed, or product repos keep
 *                                 # running against a stale command set
 *
 * `shared/` is the built-in `factory/core` pack (`shared/factory-extension.json`).
 * Every other loaded extension that `contributes.harness` is emitted under its
 * publisher-extension namespace. Core output paths are unchanged so
 * plugins/core/** and dist/** stay byte-identical with the pre-packaging tree.
 *
 * Why a build step at all: the CONTENT is harness-neutral (SKILL.md is a shared
 * format; command bodies are markdown) but the PACKAGING is not. Claude wants a
 * plugin with frontmatter, Codex wants ~/.agents/skills, Cursor wants bare
 * markdown commands, and every harness reads a different context file.
 *
 * Why `--check` matters more than the emit: the failure this repo exists to
 * prevent is a rule living in one harness's file and nowhere else — coach-wattz
 * carries "NEVER prisma db push" only in GEMINI.md, invisible to Claude. Four
 * generated copies are only safer than four hand-written ones if CI proves they
 * still match their source.
 *
 * Runs on bun (see lib/schedule.mjs); no npm dependencies.
 */
import {
  chmodSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  readdirSync,
  existsSync,
  symlinkSync,
  lstatSync,
  unlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FLOOR_BEGIN, spliceFloor, floorIsCurrent } from "../lib/floor.mjs";
import { ensureHarnessGitignore } from "../lib/factory-gitignore.mjs";
import {
  CORE_HARNESS_PLUGIN,
  collectHarnessRoots,
} from "../event-runtime/lib/extensions.mjs";
import { resolveConfigPath } from "../event-runtime/lib/config.mjs";
import {
  emitRemoteNode,
  loadNodesConfig,
} from "../event-runtime/lib/workers-remote.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHARED = path.join(ROOT, "shared");
const CHECK = process.argv.includes("--check");
const LINK = process.argv.includes("--link");
const LINK_BIN = process.argv.includes("--link-bin");
const NODES = process.argv.includes("--nodes");
const nodeFlagIndex = process.argv.indexOf("--node");
const TARGET_NODE =
  nodeFlagIndex !== -1 &&
  nodeFlagIndex < process.argv.length - 1 &&
  !process.argv[nodeFlagIndex + 1].startsWith("-")
    ? process.argv[nodeFlagIndex + 1]
    : null;
const HAS_INVALID_NODE_FLAG = nodeFlagIndex !== -1 && !TARGET_NODE;

if (HAS_INVALID_NODE_FLAG) {
  console.error("error: --node requires a node name");
  process.exit(2);
}

const rel = (p) => path.relative(ROOT, p);
const read = (p) => readFileSync(p, "utf8");
const isExecutable = (p) => (statSync(p).mode & 0o111) !== 0;
const listFiles = (dir) =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? listFiles(path.join(dir, e.name))
          : [path.join(dir, e.name)],
      )
    : [];

/** Split `---` frontmatter from a markdown body. */
export function splitFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { fm: {}, body: text };
  const body = text.slice(m[0].length);
  try {
    const parsed = Bun.YAML.parse(m[1]);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const fm = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (v == null) fm[k] = "";
        else if (typeof v === "string") fm[k] = v.trim();
        else fm[k] = String(v);
      }
      return { fm, body };
    }
  } catch {
    /* fall through to line parser for non-strict frontmatter */
  }
  const fm = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2].trim();
  }
  return { fm, body };
}

/** Remove another harness's namespaced fields while preserving source bytes. */
function withoutFrontmatterFields(text, fields) {
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return text;
  const dropped = new Set(fields);
  const kept = m[1].split("\n").filter((line) => {
    const key = line.match(/^([\w-]+):/)?.[1];
    return !dropped.has(key);
  });
  return `---\n${kept.join("\n")}\n---${text.slice(m[0].length)}`;
}

/** Render a harness-native Markdown agent without leaking another harness's model id. */
function markdownAgent(agent, fields = {}) {
  const frontmatter = {
    name: agent.name,
    description: agent.description,
    ...fields,
  };
  const lines = Object.entries(frontmatter).map(
    ([key, value]) =>
      `${key}: ${typeof value === "string" ? JSON.stringify(value) : value}`,
  );
  return `---\n${lines.join("\n")}\n---\n\n${agent.body.trimStart()}`;
}

/** Codex custom agents are standalone TOML configs rather than Markdown. */
function codexAgent(agent) {
  return [
    `name = ${JSON.stringify(agent.name)}`,
    `description = ${JSON.stringify(agent.description)}`,
    `sandbox_mode = "read-only"`,
    `developer_instructions = ${JSON.stringify(agent.body.trim())}`,
    "",
  ].join("\n");
}

function unquoteYamlScalar(value) {
  if (typeof value !== "string") return "";
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

/** Render a command as a SKILL.md with YAML-safe quoted description and explicit invocation scope. */
function commandSkillMarkdown(name, fm, body) {
  const baseDescription = (
    unquoteYamlScalar(fm.description) || `Run the ${name} Factory workflow.`
  ).replace(/\.\s*$/, "");
  const description = `${baseDescription}. Invoke only when the user explicitly asks to run /${name} or the ${name} workflow.`;
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n# ${name}\n\nThe user's accompanying request is this workflow's argument string. Wherever these instructions refer to \`$ARGUMENTS\`, interpret it as that request.\n\n${body.trimStart()}`;
}

// ---------------------------------------------------------------- writing ---
const written = new Map();
const writtenModes = new Map();
function emit(file, content, { executable = false } = {}) {
  const resolved = path.resolve(file);
  written.set(resolved, content);
  writtenModes.set(resolved, executable);
  if (CHECK) return;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (executable) chmodSync(file, 0o755);
}

/** Purge generated subtrees before writing so renamed or deleted sources cannot linger. */
function cleanGenerated(...directories) {
  if (CHECK) return;
  for (const directory of directories)
    rmSync(directory, { recursive: true, force: true });
}

/** Nested dest for namespaced packs; core (no prefix) keeps historical paths. */
function destJoin(pack, base, ...parts) {
  return pack.prefix
    ? path.join(base, pack.prefix, ...parts)
    : path.join(base, ...parts);
}

/** Flat-file dest: prefix the filename so ~/.cursor/commands stays collision-free. */
function destFile(pack, dir, filename) {
  return pack.prefix
    ? path.join(dir, `${pack.prefix}-${filename}`)
    : path.join(dir, filename);
}

function commandSkillName(pack, file) {
  const stem = path.basename(file, ".md");
  return pack.prefix ? `${pack.prefix}-${stem}` : stem;
}

// ------------------------------------------------------------------ inputs ---
const { roots: harnessPacks, anomalies: harnessAnomalies } =
  collectHarnessRoots({
    root: ROOT,
    builtin: SHARED,
  });
for (const anomaly of harnessAnomalies) console.error(`harness: ${anomaly}`);
if (harnessPacks.length === 0) {
  console.error("no harness packs to emit — built-in shared/ pack is missing");
  process.exit(2);
}

function loadPackContent(pack) {
  const commands = pack.commands
    ? listFiles(pack.commands).filter((f) => f.endsWith(".md"))
    : [];
  const skillDirs = pack.skills
    ? readdirSync(pack.skills, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
    : [];
  const agents = pack.subagents
    ? listFiles(pack.subagents).filter((f) => f.endsWith(".md"))
    : [];
  const agentDefinitions = agents.map((file) => {
    const { fm, body } = splitFrontmatter(read(file));
    const name = fm.name || path.basename(file, ".md");
    if (!fm.description)
      throw new Error(`${rel(file)}: agents require a description`);
    if (name !== path.basename(file, ".md"))
      throw new Error(
        `${rel(file)}: agent name must match its filename (${name})`,
      );
    return { file, name, description: fm.description, fm, body };
  });
  return {
    pack,
    floor: pack.floor ? read(pack.floor) : null,
    commands,
    skillDirs,
    skillsRoot: pack.skills,
    agents,
    agentDefinitions,
  };
}

const loadedPacks = harnessPacks.map(loadPackContent);
const corePack = loadedPacks.find((p) => p.pack.builtin) ?? loadedPacks[0];
const floor = corePack.floor;
if (typeof floor !== "string") {
  throw new Error("built-in harness pack must contribute a floor");
}

const CLAUDE = path.join(ROOT, "plugins", CORE_HARNESS_PLUGIN);
const CODEX = path.join(ROOT, "dist", "codex");
const GEMINI = path.join(ROOT, "dist", "gemini");
const CURSOR = path.join(ROOT, "dist", "cursor");
const PI = path.join(ROOT, "dist", "pi");
const MUSE = path.join(ROOT, "dist", "muse");
const PI_DEFAULT_AGENT_TOOLS = "read, grep, find, ls, bash";

if (!CHECK) {
  const extraPlugins = new Set(
    harnessPacks.filter((p) => !p.builtin).map((p) => p.plugin),
  );
  const pluginsRoot = path.join(ROOT, "plugins");
  if (existsSync(pluginsRoot)) {
    for (const name of readdirSync(pluginsRoot)) {
      if (name === CORE_HARNESS_PLUGIN) continue;
      if (!extraPlugins.has(name))
        rmSync(path.join(pluginsRoot, name), { recursive: true, force: true });
    }
  }
  const distRoot = path.join(ROOT, "dist");
  if (existsSync(distRoot)) {
    for (const name of readdirSync(distRoot)) {
      if (/^AGENTS\.floor\..+\.md$/.test(name))
        rmSync(path.join(distRoot, name), { force: true });
    }
  }
}

cleanGenerated(
  path.join(CLAUDE, "commands"),
  path.join(CLAUDE, "skills"),
  path.join(CLAUDE, "agents"),
  path.join(CLAUDE, "hooks"),
  path.join(CODEX, "agents"),
  path.join(CODEX, "skills"),
  path.join(CODEX, "prompts"),
  path.join(GEMINI, "agents"),
  path.join(GEMINI, "skills"),
  path.join(CURSOR, "agents"),
  path.join(CURSOR, "commands"),
  path.join(CURSOR, "skills"),
  path.join(PI, "agents"),
  path.join(PI, "skills"),
  path.join(PI, "prompts"),
  path.join(MUSE, "agents"),
  path.join(MUSE, "skills"),
);
for (const pack of harnessPacks) {
  if (pack.builtin) continue;
  const plugin = path.join(ROOT, "plugins", pack.plugin);
  cleanGenerated(
    path.join(plugin, "commands"),
    path.join(plugin, "skills"),
    path.join(plugin, "agents"),
  );
}

function emitPack({
  pack,
  commands,
  skillDirs,
  skillsRoot,
  agentDefinitions,
  floor: packFloor,
}) {
  const plugin = path.join(ROOT, "plugins", pack.plugin);
  const skillDirSet = new Set(skillDirs);
  for (const f of commands)
    emit(path.join(plugin, "commands", path.basename(f)), read(f));
  for (const s of skillDirs)
    for (const f of listFiles(path.join(skillsRoot, s)))
      emit(
        path.join(
          plugin,
          "skills",
          s,
          path.relative(path.join(skillsRoot, s), f),
        ),
        read(f),
        { executable: isExecutable(f) },
      );
  for (const agent of agentDefinitions)
    emit(
      path.join(plugin, "agents", `${agent.name}.md`),
      withoutFrontmatterFields(read(agent.file), ["pi-tools", "pi-extensions"]),
    );

  for (const agent of agentDefinitions)
    emit(
      destJoin(pack, path.join(CODEX, "agents"), `${agent.name}.toml`),
      codexAgent(agent),
    );
  for (const s of skillDirs)
    for (const f of listFiles(path.join(skillsRoot, s)))
      emit(
        destJoin(
          pack,
          path.join(CODEX, "skills"),
          s,
          path.relative(path.join(skillsRoot, s), f),
        ),
        read(f),
        { executable: isExecutable(f) },
      );
  for (const f of commands) {
    const name = commandSkillName(pack, f);
    if (skillDirSet.has(name)) continue;
    const { fm, body } = splitFrontmatter(read(f));
    emit(
      destJoin(pack, path.join(CODEX, "skills"), name, "SKILL.md"),
      commandSkillMarkdown(name, fm, body),
    );
  }

  for (const agent of agentDefinitions)
    emit(
      destJoin(pack, path.join(GEMINI, "agents"), `${agent.name}.md`),
      markdownAgent(agent, { kind: "local" }),
    );
  for (const s of skillDirs)
    for (const f of listFiles(path.join(skillsRoot, s)))
      emit(
        destJoin(
          pack,
          path.join(GEMINI, "skills"),
          s,
          path.relative(path.join(skillsRoot, s), f),
        ),
        read(f),
        { executable: isExecutable(f) },
      );
  for (const f of commands) {
    const name = commandSkillName(pack, f);
    if (skillDirSet.has(name)) continue;
    const { fm, body } = splitFrontmatter(read(f));
    emit(
      destJoin(pack, path.join(GEMINI, "skills"), name, "SKILL.md"),
      commandSkillMarkdown(name, fm, body),
    );
  }

  for (const agent of agentDefinitions)
    emit(
      destJoin(pack, path.join(CURSOR, "agents"), `${agent.name}.md`),
      markdownAgent(agent, { readonly: true }),
    );
  for (const s of skillDirs)
    for (const f of listFiles(path.join(skillsRoot, s)))
      emit(
        destJoin(
          pack,
          path.join(CURSOR, "skills"),
          s,
          path.relative(path.join(skillsRoot, s), f),
        ),
        read(f),
        { executable: isExecutable(f) },
      );
  for (const f of commands) {
    const { body } = splitFrontmatter(read(f));
    emit(
      destFile(pack, path.join(CURSOR, "commands"), path.basename(f)),
      body.trimStart(),
    );
  }

  for (const agent of agentDefinitions) {
    const piFields = {
      tools: agent.fm["pi-tools"] || PI_DEFAULT_AGENT_TOOLS,
      systemPromptMode: "replace",
      inheritProjectContext: true,
      inheritSkills: true,
    };
    if (agent.fm["pi-extensions"])
      piFields.extensions = agent.fm["pi-extensions"];
    emit(
      destJoin(pack, path.join(PI, "agents"), `${agent.name}.md`),
      markdownAgent(agent, piFields),
    );
  }
  for (const s of skillDirs)
    for (const f of listFiles(path.join(skillsRoot, s)))
      emit(
        destJoin(
          pack,
          path.join(PI, "skills"),
          s,
          path.relative(path.join(skillsRoot, s), f),
        ),
        read(f),
        { executable: isExecutable(f) },
      );
  for (const f of commands) {
    const { fm, body } = splitFrontmatter(read(f));
    emit(
      destFile(pack, path.join(PI, "prompts"), path.basename(f)),
      `# ${path.basename(f, ".md")}\n\n${fm.description ? `> ${fm.description}\n\n` : ""}${body.trimStart()}`,
    );
  }

  for (const agent of agentDefinitions)
    emit(
      destJoin(pack, path.join(MUSE, "agents"), `${agent.name}.md`),
      markdownAgent(agent),
    );
  for (const s of skillDirs)
    for (const f of listFiles(path.join(skillsRoot, s)))
      emit(
        destJoin(
          pack,
          path.join(MUSE, "skills"),
          s,
          path.relative(path.join(skillsRoot, s), f),
        ),
        read(f),
        { executable: isExecutable(f) },
      );
  for (const f of commands) {
    const name = commandSkillName(pack, f);
    if (skillDirSet.has(name)) continue;
    const { fm, body } = splitFrontmatter(read(f));
    emit(
      destJoin(pack, path.join(MUSE, "skills"), name, "SKILL.md"),
      commandSkillMarkdown(name, fm, body),
    );
  }

  if (packFloor && pack.builtin)
    emit(path.join(ROOT, "dist", "AGENTS.floor.md"), packFloor);
  else if (packFloor && pack.plugin)
    emit(path.join(ROOT, "dist", `AGENTS.floor.${pack.plugin}.md`), packFloor);

  const packRoot = pack.builtin ? SHARED : path.dirname(skillsRoot);
  const hooksFile = path.join(packRoot, "hooks", "hooks.json");
  if (pack.plugin && existsSync(hooksFile)) {
    const rawHooks = read(hooksFile);
    emit(path.join(plugin, "hooks", "hooks.json"), rawHooks);
    if (pack.builtin) {
      const agyHooks = {
        "factory-guard": {
          PreToolUse: [
            {
              matcher:
                "run_command|mcp__.*linear.*__(save_issue|save_comment|create_issue|update_issue)",
              hooks: [
                {
                  type: "command",
                  command: "factory guard-hook --harness antigravity",
                  timeout: 5,
                },
              ],
            },
          ],
        },
      };
      emit(
        path.join(GEMINI, "hooks.json"),
        `${JSON.stringify(agyHooks, null, 2)}\n`,
      );
      const codexHooks = {
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  command: "factory guard-hook --harness codex",
                  timeout: 5,
                },
              ],
            },
          ],
        },
      };
      emit(
        path.join(CODEX, "hooks.json"),
        `${JSON.stringify(codexHooks, null, 2)}\n`,
      );
    }
  }
}

for (const loaded of loadedPacks) emitPack(loaded);

const commands = corePack.commands;
const skillDirs = corePack.skillDirs;
const agents = corePack.agents;

// ---------------------------------------------------------- floor in repos ---
// Emitting dist/AGENTS.floor.md is not delivery. Until 2026-08-04 that was the
// last step, and the floor had reached NONE of the four configured repos — the
// exact failure this repo exists to prevent, in its own output. Transcripts show
// what that cost: ~100 `sleep N` calls and repeated unquoted-glob crashes, both
// of which the floor explicitly forbids, plus 156 re-reads of linear.md by
// agents with no local copy of the protocol to work from.
//
// So the floor is SPLICED into each repo's AGENTS.md between its markers.
// Marker-delimited rather than whole-file so a repo keeps its own content, and
// idempotent so running it twice is a no-op.
/**
 * Return the canonical GitHub owner/repository slug from a Git remote URL.
 * Accepts every transport git itself does for github.com — scp-style SSH,
 * ssh:// (with an optional port), git://, and http(s):// with an optional
 * userinfo — because the transport does not change which repository the
 * checkout represents. Anything that is not a github.com URL is null.
 */
export function remoteGithubSlug(remote) {
  if (typeof remote !== "string") return null;
  const match = remote
    .trim()
    .match(
      /^(?:git@github\.com:|(?:git\+)?(?:ssh|git|https?):\/\/(?:[^@/\s]+@)?github\.com(?::\d+)?\/)([^/\s]+)\/([^/#?\s]+)\/?$/i,
    );
  if (!match) return null;
  const repository = match[2].replace(/\.git$/i, "");
  return repository ? `${match[1]}/${repository}`.toLowerCase() : null;
}

/**
 * Return the canonical GitHub slug from a configured `github:` value.
 * Config accepts either its usual bare owner/repository slug or a full URL.
 */
export function configuredGithubSlug(value) {
  if (typeof value !== "string") return null;
  const remote = remoteGithubSlug(value);
  if (remote) return remote;
  const match = value.trim().match(/^([^/\s]+)\/([^/#?\s]+)$/);
  if (!match) return null;
  const repository = match[2].replace(/\.git$/i, "");
  return repository ? `${match[1]}/${repository}`.toLowerCase() : null;
}

function originGithubSlug(root) {
  try {
    return remoteGithubSlug(
      execFileSync("git", ["-C", root, "remote", "get-url", "origin"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  } catch {
    return null;
  }
}

/**
 * Resolve each configured checkout.
 *
 * Read-only (`--check`): a usable explicit path wins over a matching origin,
 * so the configured checkout's floor status stays visible even when this tree
 * is a worktree of the same repository. Only a missing/unresolvable path falls
 * back to the GitHub slug, which is the worktree shape the fallback exists for.
 *
 * Writing (`--sync-floor`, `preferRunning`): a repo whose origin matches this
 * tree resolves to this tree, whatever its configured path says. Writes must
 * land in the checkout that is running — never in the operator's live checkout
 * from a worktree, which is the file that serve is reading at the time.
 */
export function resolveFloorCheckouts({
  runningRoot,
  runningGithub,
  repos,
  preferRunning = false,
}) {
  return repos.map((repo) => {
    const repoPath = String(repo.path).replace(/^~/, homedir());
    let configuredRoot = null;
    if (existsSync(repoPath)) {
      try {
        const resolved = realpathSync(repoPath);
        if (statSync(resolved).isDirectory()) configuredRoot = resolved;
      } catch {
        configuredRoot = null;
      }
    }
    const slugMatches = Boolean(
      runningGithub &&
      configuredGithubSlug(String(repo.github ?? "")) === runningGithub,
    );
    const isRunningRepo =
      configuredRoot === runningRoot ||
      (slugMatches && (preferRunning || !configuredRoot));
    return {
      ...repo,
      checkoutPath: isRunningRepo ? runningRoot : repoPath,
      isRunningRepo,
    };
  });
}

/** [{name, path, state}] — state is ok | stale | missing | no-checkout. */
function floorStatus({ preferRunning = false } = {}) {
  const cfg = Bun.YAML.parse(
    readFileSync(resolveConfigPath("repos", { root: ROOT }), "utf8"),
  );
  const runningRoot = realpathSync(ROOT);
  const runningGithub = originGithubSlug(ROOT);
  return resolveFloorCheckouts({
    runningRoot,
    runningGithub,
    repos: cfg.repos ?? [],
    preferRunning,
  }).map(({ checkoutPath, ...repo }) => {
    const agentsFile = path.join(checkoutPath, "AGENTS.md");
    if (!existsSync(checkoutPath))
      return { ...repo, agents: agentsFile, state: "no-checkout" };
    if (!existsSync(agentsFile))
      return { ...repo, agents: agentsFile, state: "missing" };
    const body = read(agentsFile);
    if (!body.includes(FLOOR_BEGIN))
      return { ...repo, agents: agentsFile, state: "missing" };
    return {
      ...repo,
      agents: agentsFile,
      state: floorIsCurrent(body, floor) ? "ok" : "stale",
    };
  });
}

/**
 * The current checkout is CI's one hermetic floor-delivery target. Unlike the
 * configured-repository report below, it never follows config/repos.yaml to a
 * sibling or the operator's live checkout.
 */
function runningFloorStatus() {
  const agents = path.join(ROOT, "AGENTS.md");
  if (!existsSync(agents)) return { agents, state: "missing" };
  const body = read(agents);
  if (!body.includes(FLOOR_BEGIN)) return { agents, state: "missing" };
  return { agents, state: floorIsCurrent(body, floor) ? "ok" : "stale" };
}

if (process.argv.includes("--sync-floor")) {
  console.log("\nsyncing the floor into each configured repo's AGENTS.md:");
  // Writes target the running checkout for this repository, never the
  // configured (live) checkout of a worktree's origin.
  for (const r of floorStatus({ preferRunning: true })) {
    if (r.state === "no-checkout") {
      console.log(`  skip     ${r.name} — no checkout at ${r.path}`);
      continue;
    }
    if (r.state === "ok") {
      console.log(`  current  ${r.name}`);
      continue;
    }
    writeFileSync(
      r.agents,
      spliceFloor(existsSync(r.agents) ? read(r.agents) : "", floor),
    );
    console.log(
      `  ${r.state === "stale" ? "updated " : "added   "} ${r.name}  -> ${r.path}/AGENTS.md`,
    );
  }
  console.log(
    "\nCommit AGENTS.md in each repo — the floor only protects a sandbox if it is checked in.",
  );
}

// ------------------------------------------------------------------ check ----
if (CHECK) {
  const expected = [...written.keys()];
  // `.claude-plugin/` holds the plugin + marketplace manifests, which are
  // hand-maintained (version, keywords) and have no shared/ source. Everything
  // else under plugins/ and dist/ must be reproducible.
  const isHandMaintained = (p) =>
    p.includes(`${path.sep}.claude-plugin${path.sep}`);
  const actual = [
    ...listFiles(path.join(ROOT, "plugins")),
    ...listFiles(path.join(ROOT, "dist")),
  ]
    .map((p) => path.resolve(p))
    .filter((p) => !isHandMaintained(p));

  const problems = [];
  for (const [file, content] of written) {
    if (!existsSync(file)) problems.push(`missing:   ${rel(file)}`);
    else if (read(file) !== content) problems.push(`stale:     ${rel(file)}`);
    else if (isExecutable(file) !== (writtenModes.get(file) ?? false))
      problems.push(`mode:      ${rel(file)}`);
  }
  for (const file of actual)
    if (!expected.includes(file)) problems.push(`orphaned:  ${rel(file)}`);

  if (problems.length) {
    console.error("Generated tree does not match harness sources:\n");
    for (const p of problems) console.error("  " + p);
    console.error(`\nRun \`bun build/emit.mjs\` and commit the result.`);
    console.error(
      "If a harness file has a rule that shared/ doesn't, move the rule into shared/ —",
    );
    console.error(
      "a rule that lives in one harness is a rule the other harnesses silently lack.",
    );
    process.exit(1);
  }
  console.log(`ok — ${expected.length} generated files match shared/`);

  // CI must reject a factory commit whose own committed floor splice is stale.
  // This is intentionally independent of config/repos.yaml: that file names
  // operator-local sibling checkouts, which are useful to report but cannot
  // make a hermetic factory CI run pass or fail.
  const runningFloor = runningFloorStatus();
  let checkExitCode = 0;
  if (runningFloor.state !== "ok") {
    console.error(
      `Current checkout floor is ${runningFloor.state}: ${rel(runningFloor.agents)}`,
    );
    console.error(
      "Run `bun build/emit.mjs --sync-floor` and commit AGENTS.md.",
    );
    checkExitCode = 1;
  } else {
    console.log("ok — current checkout AGENTS.md carries the current floor");
  }

  // A reproducible dist/ proves the floor was WRITTEN, not that it was
  // DELIVERED. Checking only the former passed green on 2026-08-04 while all
  // four repos carried no floor at all — the check was measuring the half that
  // could not fail. Repos are reported separately and never fail the build:
  // they are other checkouts on this machine, not this repo's tree, and a
  // missing sibling clone must not break factory CI.
  const repos = floorStatus().filter((r) => r.state !== "no-checkout");
  const behind = repos.filter((r) => r.state !== "ok");
  if (!repos.length) {
    console.log(
      "floor delivery: no configured repo checked out here — not verified",
    );
  } else if (behind.length) {
    console.log(
      `\n! floor delivery: ${behind.length} of ${repos.length} repo(s) are not carrying the current floor`,
    );
    for (const r of behind)
      console.log(`    ${r.state.padEnd(8)} ${r.name}  ${r.path}/AGENTS.md`);
    console.log(
      "  Fix: bun build/emit.mjs --sync-floor   (then commit AGENTS.md in each repo)",
    );
  } else {
    console.log(
      `floor delivery: ${repos.length} repo(s) carrying the current floor`,
    );
  }
  process.exit(checkExitCode);
}

const coreSkillDirSet = new Set(skillDirs);
const uniqueSkillCount =
  skillDirs.length +
  commands.filter(
    (f) => !coreSkillDirSet.has(commandSkillName(corePack.pack, f)),
  ).length;
console.log(
  `emitted ${written.size} files from ${harnessPacks.length} harness pack(s)`,
);
console.log(
  `  claude  plugins/core/  (${commands.length} commands, ${skillDirs.length} skills, ${agents.length} agents)`,
);
console.log(
  `  codex   dist/codex/    (${uniqueSkillCount} skills, ${agents.length} agents)`,
);
console.log(
  `  gemini  dist/gemini/   (${uniqueSkillCount} skills, ${agents.length} agents)  — also Antigravity`,
);
console.log(
  `  cursor  dist/cursor/   (${commands.length} commands, ${skillDirs.length} skills, ${agents.length} agents)`,
);
console.log(
  `  pi      dist/pi/       (${skillDirs.length} skills, ${commands.length} prompts, ${agents.length} agents)`,
);
console.log(
  `  muse    dist/muse/     (${uniqueSkillCount} skills, ${agents.length} agents)`,
);
console.log(`  floor   dist/AGENTS.floor.md`);
for (const extra of loadedPacks.filter((p) => !p.pack.builtin)) {
  console.log(
    `  extra   plugins/${extra.pack.plugin}/  (${extra.commands.length} commands, ${extra.skillDirs.length} skills, ${extra.agents.length} agents)`,
  );
}

// -------------------------------------------------------------- link repos ---
// Claude Code reads project commands from <repo>/.claude/commands/. Symlinking
// them there is how a repo gets /factory-* without a marketplace fetch — which
// matters for headless runs, where a private-repo plugin install needs GitHub
// auth inside the session and fails closed if it isn't there.
//
// The marketplace route (SETUP.md) still works and is nicer for interactive use;
// this is the one that reliably works for `claude -p`.
if (process.argv.includes("--link-repos")) {
  const cfg = Bun.YAML.parse(
    readFileSync(resolveConfigPath("repos", { root: ROOT }), "utf8"),
  );
  console.log("\nlinking factory commands into each configured repo:");
  for (const repo of cfg.repos ?? []) {
    const repoPath = String(repo.path).replace(/^~/, homedir());
    if (!existsSync(repoPath)) {
      console.log(`  skip     ${repo.name} — no checkout at ${repo.path}`);
      continue;
    }
    const dst = path.join(repoPath, ".claude", "commands");
    mkdirSync(dst, { recursive: true });
    let linked = 0;
    for (const loaded of loadedPacks) {
      const plugin = path.join(ROOT, "plugins", loaded.pack.plugin);
      for (const f of loaded.commands) {
        const filename = loaded.pack.prefix
          ? `${loaded.pack.prefix}-${path.basename(f)}`
          : path.basename(f);
        const target = path.join(dst, filename);
        let st = null;
        try {
          st = lstatSync(target);
        } catch {
          /* intentionally ignored */
        }
        if (st && !st.isSymbolicLink()) {
          console.log(`  skip     ${repo.name}/${filename} (real file)`);
          continue;
        }
        if (st) unlinkSync(target);
        symlinkSync(path.join(plugin, "commands", path.basename(f)), target);
        linked += 1;
      }
    }
    console.log(
      `  linked   ${repo.name}  ${linked} command(s) -> ${repo.path}/.claude/commands/`,
    );
    const gi = ensureHarnessGitignore(repoPath);
    if (gi === "ok")
      console.log(
        `  gitignore  ${repo.name}  harness symlinks already excluded`,
      );
    else
      console.log(
        `  gitignore  ${repo.name}  ${gi} FACTORY:HARNES block -> .gitignore`,
      );
  }
}

function linkFactoryBin() {
  const src = path.join(ROOT, "bin", "factory");
  const dst = path.join(homedir(), ".local/bin/factory");
  if (!existsSync(src)) {
    console.error(`missing ${src}`);
    process.exit(2);
  }
  mkdirSync(path.dirname(dst), { recursive: true });
  let existing = null;
  try {
    existing = lstatSync(dst);
  } catch {
    /* intentionally ignored */
  }
  if (existing) {
    if (!existing.isSymbolicLink()) {
      console.log(`  skip     ${dst}  (real file — not overwriting)`);
      return;
    }
    unlinkSync(dst);
  }
  symlinkSync(src, dst);
  console.log(
    `  linked   ${dst.replace(homedir(), "~")} -> ${src.replace(homedir(), "~")}`,
  );
}

if (LINK_BIN || LINK) linkFactoryBin();

function packLinks(loaded) {
  const { pack, commands, skillDirs, agentDefinitions } = loaded;
  const plugin = path.join(ROOT, "plugins", pack.plugin);
  const skillDirSet = new Set(skillDirs);
  const skillNames = [
    ...skillDirs,
    ...commands
      .map((f) => commandSkillName(pack, f))
      .filter((name) => !skillDirSet.has(name)),
  ];
  return [
    ...skillNames.map((s) => [
      destJoin(pack, path.join(CODEX, "skills"), s),
      destJoin(pack, path.join(homedir(), ".agents/skills"), s),
    ]),
    ...skillNames.map((s) => [
      destJoin(pack, path.join(GEMINI, "skills"), s),
      destJoin(pack, path.join(homedir(), ".gemini/skills"), s),
    ]),
    ...skillNames.map((s) => [
      destJoin(pack, path.join(GEMINI, "skills"), s),
      destJoin(pack, path.join(homedir(), ".gemini/config/skills"), s),
    ]),
    ...commands.map((f) => [
      destFile(pack, path.join(CURSOR, "commands"), path.basename(f)),
      destFile(
        pack,
        path.join(homedir(), ".cursor/commands"),
        path.basename(f),
      ),
    ]),
    ...skillDirs.map((s) => [
      destJoin(pack, path.join(CURSOR, "skills"), s),
      destJoin(pack, path.join(homedir(), ".cursor/skills"), s),
    ]),
    ...commands.map((f) => [
      destFile(pack, path.join(PI, "prompts"), path.basename(f)),
      destFile(
        pack,
        path.join(homedir(), ".pi/agent/prompts"),
        path.basename(f),
      ),
    ]),
    ...skillDirs.map((s) => [
      destJoin(pack, path.join(PI, "skills"), s),
      destJoin(pack, path.join(homedir(), ".pi/agent/skills"), s),
    ]),
    ...skillNames.map((s) => [
      destJoin(pack, path.join(MUSE, "skills"), s),
      destJoin(pack, path.join(homedir(), ".config/muse/skills"), s),
    ]),
    ...agentDefinitions.flatMap((agent) => {
      const file = pack.prefix ? `${pack.prefix}-${agent.name}` : agent.name;
      return [
        [
          path.join(plugin, "agents", `${agent.name}.md`),
          path.join(homedir(), ".claude/agents", `${file}.md`),
        ],
        [
          destJoin(pack, path.join(CODEX, "agents"), `${agent.name}.toml`),
          destFile(
            pack,
            path.join(homedir(), ".codex/agents"),
            `${agent.name}.toml`,
          ),
        ],
        [
          destJoin(pack, path.join(GEMINI, "agents"), `${agent.name}.md`),
          destFile(
            pack,
            path.join(homedir(), ".gemini/agents"),
            `${agent.name}.md`,
          ),
        ],
        [
          destJoin(pack, path.join(CURSOR, "agents"), `${agent.name}.md`),
          destFile(
            pack,
            path.join(homedir(), ".cursor/agents"),
            `${agent.name}.md`,
          ),
        ],
        [
          destJoin(pack, path.join(PI, "agents"), `${agent.name}.md`),
          destFile(
            pack,
            path.join(homedir(), ".pi/agent/agents"),
            `${agent.name}.md`,
          ),
        ],
        [
          destJoin(pack, path.join(MUSE, "agents"), `${agent.name}.md`),
          destFile(
            pack,
            path.join(homedir(), ".config/muse/agents"),
            `${agent.name}.md`,
          ),
        ],
      ];
    }),
  ];
}

// ------------------------------------------------------------------- link ----
if (LINK) {
  console.log(
    "\nlinking this machine's harnesses to shared/ (source of truth, no copy to go stale):",
  );
  const links = loadedPacks.flatMap(packLinks);
  for (const [src, dst] of links) {
    mkdirSync(path.dirname(dst), { recursive: true });
    let existing = null;
    try {
      existing = lstatSync(dst);
    } catch {
      /* intentionally ignored */
    }
    if (existing) {
      if (!existing.isSymbolicLink()) {
        console.log(`  skip     ${dst}  (real file — not overwriting)`);
        continue;
      }
      unlinkSync(dst);
    }
    symlinkSync(src, dst);
    console.log(`  linked   ${dst.replace(homedir(), "~")}`);
  }
}

// ------------------------------------------------------------------ nodes ----
/**
 * Sync emitted harness packs (`shared/`, `plugins/`, `dist/`) to remote worker
 * nodes configured in `config/nodes.yaml` and link their local harnesses.
 */
export function emitToNodes({
  root = ROOT,
  targetNode = null,
  nodesMap = null,
  emitNodeFn = emitRemoteNode,
  log = console.log,
  error = console.error,
} = {}) {
  const map = nodesMap ?? loadNodesConfig({ root });
  if (map.size === 0) {
    log("  skip     no remote nodes configured in config/nodes.yaml");
    return { exitCode: 0, results: [] };
  }

  if (targetNode && !map.has(targetNode)) {
    error(
      `  error    unknown node "${targetNode}". Configured nodes: ${Array.from(map.keys()).join(", ")}`,
    );
    return { exitCode: 1, results: [] };
  }

  const selectedNodes = targetNode
    ? [map.get(targetNode)]
    : Array.from(map.values());
  const results = [];
  let exitCode = 0;

  for (const node of selectedNodes) {
    const res = emitNodeFn(node, { localRoot: root });
    results.push(res);
    if (res.ok) {
      log(`  synced   ${node.name} (${node.host}) -> ${node.factoryRoot}`);
    } else if (targetNode) {
      error(`  failed   ${node.name} (${node.host}) — ${res.error}`);
      exitCode = 1;
    } else {
      log(`  warn     ${node.name} (${node.host}) — ${res.error} (skipped)`);
    }
  }

  return { exitCode, results };
}

if (!CHECK && (NODES || TARGET_NODE)) {
  console.log(
    "\nsyncing emitted harness packs (shared/, plugins/, dist/) to remote nodes:",
  );
  const { exitCode } = emitToNodes({ root: ROOT, targetNode: TARGET_NODE });
  if (exitCode !== 0) process.exit(exitCode);
}
