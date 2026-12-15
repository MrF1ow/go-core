#!/usr/bin/env bun
// skill-drift: is the repo's testing skill stale? Flow's drift check, in one dependency-free file (node:* and Bun only).
//
// Flow's setup copies this file into a repo as `.github/flow/skill-drift.ts` (with github.ts beside it), run by
// `.github/workflows/policy.yml` under `pull_request_target` from the BASE checkout, so a PR cannot edit the check that
// judges it; `flow-config drift` imports it from flow's `templates/ci/skill-drift.ts`. Don't edit the copy: setup
// overwrites it. The PR mode (and `prDrift`, `resolveKeyChanges`, `skipsSkillDrift`) follows Foodable's
// scripts/conventions/skill-drift.ts (MrF1ow/foodable, PR #230).
//
//   bun skill-drift.ts --skill <path> [--base <ref>]
//
// Local (no PR env): the check below. In CI (GH_TOKEN, REPO and PR_NUMBER set) it is the PR mode, see `prCheck`: the PR is
// read through the API only, and the skills judged (the testing skill plus every SKILL.md under .claude/skills and
// .agents/skills with a non-empty `watches:`) come from the base checkout, so a PR cannot loosen its own watches.
// The testing skill's frontmatter lists the paths it depends on (`watches:`, globs; `glob#key` counts a JSON file only
// when that top-level key changed, e.g. `package.json#scripts`) and the commit its steps were checked
// on (`updated:`). A change between <base> (default: that `updated:` sha) and HEAD that touches a watched path, after the
// skill's last change in that range (or with none), means the skill may be stale: the paths are printed and it exits 1.
// Otherwise one ok line, exit 0.

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { changedPaths, getFileText, getMergeBase, getPr, getPrFiles, hasPrEnv, readPrEnv, type PrEnv } from "./github.ts";

export interface SkillFrontmatter {
  watches: string[];
  updated: string | undefined;
}

const unquote = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, "$2");

/** `watches:` (block or inline list) and `updated:` from a skill's frontmatter. Values stay strings: a sha is never a number. */
export function parseSkillFrontmatter(text: string): SkillFrontmatter {
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/);
  const lines = fm ? fm[1].split(/\r?\n/) : [];
  const watches: string[] = [];
  let updated: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([A-Za-z_][\w-]*):\s*(.*?)\s*$/);
    if (!m) continue;
    const value = m[2].replace(/\s+#.*$/, "");
    if (m[1] === "updated") updated = unquote(value) || undefined;
    if (m[1] !== "watches") continue;
    if (value.startsWith("[")) {
      watches.push(...value.replace(/^\[|\]$/g, "").split(",").map(unquote).filter(Boolean));
      continue;
    }
    for (; i + 1 < lines.length && /^\s*(-|#|$)/.test(lines[i + 1]); i++) {
      const item = lines[i + 1].match(/^\s*-\s*(.*?)\s*$/);
      if (item) watches.push(unquote(item[1].replace(/\s+#.*$/, "")));
    }
  }
  return { watches: watches.filter(Boolean), updated };
}

// `splitWatch` and `jsonKeyDiffers` follow Foodable's scripts/conventions/skill-drift.ts (MrF1ow/foodable PR #230).

/** A watch entry: a path or glob, optionally `#<top-level JSON key>` (split at the last `#`). */
export function splitWatch(entry: string): { glob: string; key?: string } {
  const at = entry.lastIndexOf("#");
  if (at < 0) return { glob: entry };
  return { glob: entry.slice(0, at), key: entry.slice(at + 1) };
}

/**
 * Whether the top-level `key` differs between two file contents (null = the file does not exist on that side). An
 * added or deleted file, or JSON that does not parse, counts as changed: when unsure, ask for the skill update.
 */
export function jsonKeyDiffers(base: string | null, head: string | null, key: string): boolean {
  if (base === null || head === null) return base !== head;
  try {
    const a = (JSON.parse(base) as Record<string, unknown> | null)?.[key];
    const b = (JSON.parse(head) as Record<string, unknown> | null)?.[key];
    return !Bun.deepEquals(a, b, true);
  } catch {
    return true;
  }
}

/** True when `key` of the JSON file at `path` changed on this side. */
export type KeyChanged = (path: string, key: string) => boolean;

/**
 * The watched paths in `changed` when the skill itself is not among them; empty when the skill changed too. A path
 * matched only by `glob#key` watches counts when `keyChanged` says that key changed.
 */
export function drift(changed: string[], watches: string[], skillPath: string, keyChanged: KeyChanged = () => true): string[] {
  if (changed.includes(skillPath)) return [];
  const matchers = watches.map((w) => {
    const { glob, key } = splitWatch(w);
    return { glob: new Bun.Glob(glob), key };
  });
  return changed.filter((p) => matchers.some((m) => m.glob.match(p) && (m.key === undefined || keyChanged(p, m.key))));
}

export interface DriftResult {
  code: 0 | 1;
  out: string[];
  err: string[];
}

/** The whole check for the repo at `repo`: `skill` is relative to it (or absolute); `base` defaults to the skill's `updated:`. */
export function checkDrift(opts: { repo: string; skill: string; base?: string }): DriftResult {
  const bad = (msg: string): DriftResult => ({ code: 1, out: [], err: [msg] });
  const path = resolve(opts.repo, opts.skill);
  if (!existsSync(path)) return bad(`no testing skill at ${opts.skill}; flow's P0 writes it`);
  const skillPath = relative(opts.repo, path);
  if (isAbsolute(skillPath) || skillPath.startsWith("..")) return bad(`the testing skill ${opts.skill} is outside the repo`);
  const fm = parseSkillFrontmatter(readFileSync(path, "utf8"));
  if (!fm.watches.length) return bad(`${opts.skill}: watches: is empty; list the paths its steps depend on`);
  const base = opts.base ?? fm.updated;
  if (!base) return bad(`${opts.skill}: no updated: sha; pass --base`);
  const git = (...args: string[]) => {
    try {
      return Bun.spawnSync(["git", "-c", "core.quotePath=false", ...args], { cwd: opts.repo, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    } catch (e) {
      return { exitCode: 127, stdout: Buffer.from(""), stderr: Buffer.from(`git not runnable: ${(e as Error).message}`) } as unknown as ReturnType<typeof Bun.spawnSync>;
    }
  };
  const why = (p: ReturnType<typeof git>) => p.stderr.toString().trim().split("\n")[0] || (p.exitCode === null ? "timed out" : `exit ${p.exitCode}`);
  // Only this side's own commits count (`HEAD ^<base>`), never what the base gained: in CI, HEAD is GitHub's merge
  // commit, and a diff against it would mix main's changes in. Commits up to the skill's last change are covered by
  // it, so only later ones can be stale; without that, the default base could never fire, since the commit that
  // writes `updated: <sha>` always comes after <sha>. Renames list both paths, so moving a watched file counts.
  // --full-history: without it, git follows a merge down the side where the skill already matches and misses ours.
  const last = git("log", "-1", "--no-merges", "--full-history", "--format=%H", "HEAD", `^${base}`, "--", skillPath);
  if (last.exitCode !== 0) return bad(`git log HEAD ^${base} failed: ${why(last)}`);
  const lastSha = last.stdout.toString().trim();
  const from = lastSha || base;
  const range = ["HEAD", `^${base}`, ...(lastSha ? [`^${lastSha}`] : [])];
  const d = git("log", "--no-merges", "--no-renames", "--format=", "--name-only", "-z", ...range);
  if (d.exitCode !== 0) return bad(`git log HEAD ^${from} failed: ${why(d)}`);
  // A `glob#key` watch: the path counts if any of this side's commits in the same range changed that key (each against
  // its own parent, so the base's changes never count). A root commit's parent side is absent.
  const show = (rev: string, p: string) => {
    const r = git("show", `${rev}:${p}`);
    return r.exitCode === 0 ? r.stdout.toString() : null;
  };
  const keyChanged: KeyChanged = (p, key) => {
    const shas = git("log", "--no-merges", "--full-history", "--format=%H", ...range, "--", p); // --full-history: as for `last` above
    if (shas.exitCode !== 0) return true;
    return shas.stdout.toString().split("\n").filter(Boolean).some((sha) => {
      const root = git("rev-parse", "-q", "--verify", `${sha}^`).exitCode !== 0;
      return jsonKeyDiffers(root ? null : show(`${sha}^`, p), show(sha, p), key);
    });
  };
  const stale = drift([...new Set(d.stdout.toString().split(/[\0\n]/).filter(Boolean))], fm.watches, skillPath, keyChanged);
  const since = from === base ? base : `${from.slice(0, 12)} (its last change since ${base})`;
  if (!stale.length) return { code: 0, out: [`ok: no watched path changed without the testing skill since ${base}`], err: [] };
  return {
    code: 1,
    out: [`stale: ${skillPath} watches paths changed since ${since} without it:`, ...stale.map((p) => `  ${p}`)],
    err: ["update the testing skill's steps for these changes, and its updated: sha"],
  };
}

export function printDrift(r: DriftResult, name: string): never {
  for (const l of r.out) console.log(l);
  for (const l of r.err) console.error(`${name}: ${l}`);
  process.exit(r.code);
}

// ---- PR mode (CI) ----

export interface PrSkill {
  /** The skill's folder name, or its file name when it is not a SKILL.md. */
  name: string;
  /** Real path of the skill file, relative to the repo's real root (the PR file list only shows real paths). */
  path: string;
  /** Real folder of the skill; the folder rule applies only when the file is named SKILL.md. */
  dir: string;
  watches: string[];
}

export interface PrFinding {
  skill: string;
  path: string;
  /** The changed paths that matched a watch. */
  changed: string[];
}

/** Dependabot bumps files a skill watches (Dockerfile, package.json, action pins) and cannot edit a skill. */
const SKIP_AUTHORS: readonly string[] = ["dependabot[bot]"];

export function skipsSkillDrift(author: string): boolean {
  return SKIP_AUTHORS.includes(author);
}

/** A skill counts as updated when the PR changes its file, or, for a SKILL.md, any file in its folder. */
function skillUpdated(changed: readonly string[], skill: PrSkill): boolean {
  if (changed.includes(skill.path)) return true;
  return basename(skill.path) === "SKILL.md" && changed.some((p) => p.startsWith(`${skill.dir}/`));
}

/** Per skill, the changed paths its watches match when the skill was not updated in the PR. */
export function prDrift(changed: readonly string[], skills: readonly PrSkill[], keyChanged: KeyChanged = () => true): PrFinding[] {
  const findings: PrFinding[] = [];
  for (const skill of skills) {
    if (skillUpdated(changed, skill)) continue;
    const matchers = skill.watches.map((w) => {
      const { glob, key } = splitWatch(w);
      return { glob: new Bun.Glob(glob), key };
    });
    const hits = changed.filter((p) => matchers.some((m) => m.glob.match(p) && (m.key === undefined || keyChanged(p, m.key))));
    if (hits.length) findings.push({ skill: skill.name, path: skill.path, changed: [...hits].sort() });
  }
  return findings;
}

export function prDriftMessage(f: PrFinding): string {
  return `skill ${f.skill} (${f.path}) watches ${f.changed.join(", ")}, which changed without the skill changing. Update the skill (or its watches:) in the same PR.`;
}

/** Reads a file at the merge base ("base") or the PR head ("head"); null when absent. */
export type FileReader = (path: string, side: "base" | "head") => Promise<string | null>;

/** Resolves every `path#key` watch that a changed path matches, reading only those files. Port of Foodable's resolveKeyChanges. */
export async function resolveKeyChanges(changed: readonly string[], skills: readonly PrSkill[], read: FileReader): Promise<KeyChanged> {
  const wanted = new Set<string>();
  for (const skill of skills) {
    for (const w of skill.watches) {
      const { glob, key } = splitWatch(w);
      if (key === undefined) continue;
      const matcher = new Bun.Glob(glob);
      for (const path of changed) if (matcher.match(path)) wanted.add(`${path}#${key}`);
    }
  }
  const results = new Map<string, boolean>();
  for (const id of wanted) {
    const at = id.lastIndexOf("#");
    const path = id.slice(0, at);
    const [base, head] = await Promise.all([read(path, "base"), read(path, "head")]);
    results.set(id, jsonKeyDiffers(base, head, id.slice(at + 1)));
  }
  return (path, key) => results.get(`${path}#${key}`) ?? true;
}

/**
 * The skills to judge in the checkout at `root`: the testing skill, plus every `SKILL.md` directly in
 * `.claude/skills/*` and `.agents/skills/*` with a non-empty `watches:`. Deduplicated by real path (`.agents/skills`
 * is often a symlink to `.claude/skills`); paths are real paths relative to the real root. Throws when the testing
 * skill is missing or has no `watches:`.
 */
export function discoverSkills(root: string, testingSkill: string): PrSkill[] {
  const realRoot = realpathSync(root);
  const rel = (abs: string) => relative(realRoot, realpathSync(abs));
  const inside = (r: string) => r !== "" && !r.startsWith("..") && !isAbsolute(r);
  const testing = resolve(root, testingSkill);
  if (!existsSync(testing)) throw new Error(`no testing skill at ${testingSkill} on the base branch; flow's P0 writes it`);
  const testingRel = rel(testing);
  if (!inside(testingRel)) throw new Error(`the testing skill ${testingSkill} is outside the repo`);
  const found = new Map<string, PrSkill>();
  const add = (abs: string, required: boolean) => {
    const path = rel(abs);
    if (!inside(path) || found.has(path)) return;
    const watches = parseSkillFrontmatter(readFileSync(abs, "utf8")).watches;
    if (!watches.length) {
      if (required) throw new Error(`${testingSkill}: watches: is empty; list the paths its steps depend on`);
      return;
    }
    const dir = dirname(path);
    found.set(path, { name: basename(path) === "SKILL.md" ? basename(dir) : basename(path), path, dir, watches });
  };
  add(testing, true);
  for (const skillsDir of [".claude/skills", ".agents/skills"]) {
    let names: string[];
    try {
      names = readdirSync(join(root, skillsDir)).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      const file = join(root, skillsDir, name, "SKILL.md");
      if (existsSync(file)) add(file, false);
    }
  }
  return [...found.values()];
}

/** The whole PR check: `root` is the base checkout. Never throws on findings; the exit code is in the result. */
export async function prCheck(opts: { root: string; skill: string; env: PrEnv }): Promise<{ code: 0 | 1; out: string[] }> {
  const pr = await getPr(opts.env);
  if (skipsSkillDrift(pr.author)) return { code: 0, out: [`skill-drift: skipped for PRs by ${pr.author}`] };
  let skills: PrSkill[];
  try {
    skills = discoverSkills(opts.root, opts.skill);
  } catch (e) {
    return { code: 1, out: [(e as Error).message] };
  }
  const changed = changedPaths(await getPrFiles(opts.env));
  const base = await getMergeBase(opts.env, pr.baseSha, pr.headSha);
  const read: FileReader = (path, side) => getFileText(opts.env, path, side === "base" ? base : pr.headSha);
  const keyChanged = await resolveKeyChanges(changed, skills, read);
  const findings = prDrift(changed, skills, keyChanged);
  const out = [`skill-drift: ${changed.length} changed paths from the API, ${skills.length} skills from the base checkout`];
  out.push(...findings.map(prDriftMessage));
  if (!findings.length) out.push("No skill drift.");
  return { code: findings.length ? 1 : 0, out };
}

if (import.meta.main) {
  const arg = (n: string) => {
    const i = process.argv.indexOf(n);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const skill = arg("--skill");
  if (!skill) printDrift({ code: 1, out: [], err: ["usage: skill-drift.ts --skill <path> [--base <ref>]"] }, "skill-drift");
  if (hasPrEnv()) {
    try {
      const r = await prCheck({ root: process.cwd(), skill: skill!, env: readPrEnv() });
      for (const l of r.out) console.log(l);
      process.exit(r.code);
    } catch (e) {
      console.error(`skill-drift: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
  }
  const top = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
  const repo = top.exitCode === 0 ? top.stdout.toString().trim() : process.cwd();
  printDrift(checkDrift({ repo, skill: relative(repo, resolve(skill!)), base: arg("--base") }), "skill-drift");
}
