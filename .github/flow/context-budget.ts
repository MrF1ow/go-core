#!/usr/bin/env bun
// Agent context budget. Flow's CI policy check, in one dependency-free file (node:* and Bun only) plus github.ts.
// Ported from Foodable's scripts/conventions/context-budget.ts and local-changes.ts (MrF1ow/foodable, PR #230),
// generalized to any repo: CLAUDE.md, AGENTS.md and every `.claude/skills/<name>` and `.agents/skills/<name>` folder.
//
// Flow's setup copies this file into a repo as `.github/flow/context-budget.ts`, run by `.github/workflows/policy.yml`
// under `pull_request_target` from the BASE checkout. Don't edit the copy: setup overwrites it.
//
// CLAUDE.md, AGENTS.md and the skills are read into an agent's context on each session, so they only get to grow on
// purpose. The baseline (`.github/agent-context-budget.json`, `{"bytes": {…}}`) records their size in bytes: each root
// file as one entry, each skill folder as the sum of the regular files in it. A pull request that pushes an entry it
// changes past the baseline fails (entries it does not touch are not judged, so a stale branch is not blamed for a trim
// on main), unless it carries the `agent-context-increase` label. A new skill folder is not in the baseline, so it counts
// as over. With the label, the PR must also commit a baseline that covers its sizes, or the next PR would start from the
// old one and fail for growth it did not cause.
//
//   bun context-budget.ts                              check (local: --label agent-context-increase, --base <ref>)
//   bun context-budget.ts --write                      rewrite the baseline from the tracked files
//
// In CI the baseline is the base checkout's (a PR cannot raise its own budget), and the sizes at the PR head come from
// the git tree through the API (GH_TOKEN, REPO, PR_NUMBER): no PR code runs. Locally the sizes come from the tracked
// files in the working tree. Symlinks (mode 120000) and submodules are skipped, so a symlinked `.agents/skills` or
// `AGENTS.md` is never counted twice.

import { lstatSync } from "node:fs";
import { join } from "node:path";
import { changedPaths, getFileText, getPr, getPrFiles, getTree, hasPrEnv, readPrEnv, type PrEnv, type TreeEntry } from "./github.ts";

export const INCREASE_LABEL = "agent-context-increase";
export const BASELINE_PATH = ".github/agent-context-budget.json";
export const ROOT_FILES = ["CLAUDE.md", "AGENTS.md"] as const;
export const SKILLS_DIRS = [".claude/skills", ".agents/skills"] as const;
export const REGENERATE_HINT = "Run `bun .github/flow/context-budget.ts --write` and commit the result, so the next PR starts from the new sizes.";

/** key (`CLAUDE.md`, `AGENTS.md` or `<skills dir>/<name>`) → bytes. */
export type Sizes = Record<string, number>;

export type Over = {
  key: string;
  size: number;
  /** null when the entry is not in the baseline (a new skill). */
  baseline: number | null;
};

/** The budget key a path counts toward, or null when it counts toward none. */
export function budgetKey(path: string): string | null {
  if ((ROOT_FILES as readonly string[]).includes(path)) return path;
  for (const dir of SKILLS_DIRS) {
    const prefix = `${dir}/`;
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    if (!rest.includes("/")) return null;
    return `${prefix}${rest.split("/")[0]}`;
  }
  return null;
}

/**
 * `touched`, when given, limits the check to the keys the PR changes a file under: a branch that never edited CLAUDE.md
 * is not blamed for a CLAUDE.md that main has since trimmed below the size the branch still carries.
 */
export function budgetCheck(
  sizes: Sizes,
  baseline: Sizes,
  labels: readonly string[],
  touched?: ReadonlySet<string>,
): { ok: boolean; over: Over[]; labelled: boolean } {
  const over: Over[] = [];
  for (const key of Object.keys(sizes).sort()) {
    if (touched && !touched.has(key)) continue;
    const size = sizes[key]!;
    const limit = baseline[key];
    if (limit === undefined) over.push({ key, size, baseline: null });
    else if (size > limit) over.push({ key, size, baseline: limit });
  }
  const labelled = labels.includes(INCREASE_LABEL);
  return { ok: over.length === 0 || labelled, over, labelled };
}

export function overMessage(o: Over): string {
  return o.baseline === null
    ? `${o.key} is new (${o.size} bytes) and is not in the baseline`
    : `${o.key} grew from ${o.baseline} to ${o.size} bytes (+${o.size - o.baseline})`;
}

/** Sizes from tree entries (the API's git tree, or any equivalent list). Regular files only: no symlinks, no submodules. */
export function sizesFromTree(entries: readonly TreeEntry[]): Sizes {
  const sizes: Sizes = {};
  for (const e of entries) {
    // Blobs only; mode 120000 is a symlink, whose "size" is its target text.
    if (e.type !== "blob" || e.mode === "120000") continue;
    const key = budgetKey(e.path);
    if (key === null) continue;
    sizes[key] = (sizes[key] ?? 0) + (e.size ?? 0);
  }
  return sizes;
}

function git(root: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", "-c", "core.quotePath=false", ...args], { cwd: root, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString().trim() || (proc.exitCode === null ? "timed out" : `exit ${proc.exitCode}`)}`);
  }
  return proc.stdout.toString();
}

/**
 * Sizes of the tracked files under `root` (`git ls-files`, so untracked and ignored scratch files never count), measured
 * in the working tree. The same rules as `sizesFromTree`: symlinks skipped, a skill folder summed.
 */
export function sizesFromDisk(root: string): Sizes {
  const out = git(root, ["ls-files", "-s", "-z", "--", ...ROOT_FILES, ...SKILLS_DIRS]);
  const entries: TreeEntry[] = [];
  for (const line of out.split("\0")) {
    // `<mode> <sha> <stage>\t<path>`
    const m = line.match(/^(\d+) \S+ \d+\t(.+)$/);
    if (!m) continue;
    const [, mode, path] = m as unknown as [string, string, string];
    if (mode === "120000" || mode === "160000") continue;
    // A tracked file deleted in the working tree has no size to count.
    const st = lstatSync(join(root, path), { throwIfNoEntry: false });
    if (!st || !st.isFile()) continue;
    entries.push({ path, mode, type: "blob", size: st.size });
  }
  return sizesFromTree(entries);
}

/**
 * Problems with the baseline a labelled PR committed at its head (null = the file is missing there): it must cover every
 * size, or the next PR starts from the old numbers and fails for growth it did not cause. Empty when it does.
 */
export function baselineProblems(sizes: Sizes, committed: Sizes | null): string[] {
  if (committed === null) return [`${BASELINE_PATH} is missing at the PR head. ${REGENERATE_HINT}`];
  const gaps = budgetCheck(sizes, committed, []).over;
  if (gaps.length === 0) return [];
  return [
    ...gaps.map(
      (o) =>
        `${BASELINE_PATH} at the PR head is behind: ${
          o.baseline === null ? `${o.key} is not in it (${o.size} bytes)` : `${o.key} is ${o.size} bytes, it allows ${o.baseline}`
        }`,
    ),
    REGENERATE_HINT,
  ];
}

/** Same format as Foodable's baseline: sorted keys, 4-space indent, trailing newline. */
export function serializeBaseline(sizes: Sizes): string {
  const sorted = Object.fromEntries(Object.entries(sizes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return JSON.stringify({ bytes: sorted }, null, 4) + "\n";
}

export function parseBaseline(text: string): Sizes {
  const data = JSON.parse(text) as { bytes?: Sizes };
  if (!data.bytes || typeof data.bytes !== "object") throw new Error(`${BASELINE_PATH}: expected {"bytes": {…}}`);
  for (const [key, value] of Object.entries(data.bytes)) {
    if (!Number.isInteger(value) || value < 0) throw new Error(`${BASELINE_PATH}: ${key} is not a byte count`);
  }
  return data.bytes;
}

export function touchedKeys(paths: readonly string[]): Set<string> {
  const keys = new Set<string>();
  for (const p of paths) {
    const k = budgetKey(p);
    if (k) keys.add(k);
  }
  return keys;
}

/**
 * The verdict and its output lines. `headBaseline` is the baseline committed at the PR head (null = missing there) in
 * CI, and undefined locally, where a labelled increase is only told to regenerate.
 */
export function report(
  sizes: Sizes,
  baseline: Sizes,
  labels: readonly string[],
  touched: ReadonlySet<string>,
  headBaseline: Sizes | null | undefined,
): { code: 0 | 1; lines: string[] } {
  const result = budgetCheck(sizes, baseline, labels, touched);
  const lines: string[] = [];
  for (const [k, v] of Object.entries(sizes)) lines.push(`  ${k}: ${v} bytes (baseline ${baseline[k] ?? "none"})`);
  for (const o of result.over) lines.push(overMessage(o));
  let code: 0 | 1 = result.ok ? 0 : 1;
  if (result.over.length === 0) {
    lines.push("Within the agent context budget.");
  } else if (result.labelled) {
    lines.push(`Over budget, allowed by the ${INCREASE_LABEL} label.`);
    if (headBaseline === undefined) {
      lines.push(`Locally: ${REGENERATE_HINT}`);
    } else {
      const problems = baselineProblems(sizes, headBaseline);
      lines.push(...problems);
      if (problems.length) code = 1;
      else lines.push(`${BASELINE_PATH} at the PR head covers the new sizes.`);
    }
  } else {
    lines.push(`Over the agent context budget. Trim the text, or ask for the ${INCREASE_LABEL} label and regenerate the baseline in the same PR (bun .github/flow/context-budget.ts --write).`);
  }
  return { code, lines };
}

/** The whole CI check; `baselineText` is the base checkout's baseline file (null = missing). */
export async function prCheck(env: PrEnv, baselineText: string | null): Promise<{ code: 0 | 1; lines: string[] }> {
  if (baselineText === null) return { code: 1, lines: [`${BASELINE_PATH} is missing on the base branch. Run \`bun .github/flow/context-budget.ts --write\` and commit it.`] };
  const baseline = parseBaseline(baselineText);
  const pr = await getPr(env);
  const sizes = sizesFromTree(await getTree(env, pr.headSha));
  const touched = touchedKeys(changedPaths(await getPrFiles(env)));
  const headText = await getFileText(env, BASELINE_PATH, pr.headSha);
  const r = report(sizes, baseline, pr.labels, touched, headText === null ? null : parseBaseline(headText));
  return { code: r.code, lines: [`context-budget: sizes at ${pr.headSha.slice(0, 7)} from the API, baseline from the base checkout`, ...r.lines] };
}

function argValues(argv: readonly string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && argv[i + 1]) out.push(argv[++i]!);
    else if (argv[i]!.startsWith(`${flag}=`)) out.push(argv[i]!.slice(flag.length + 1));
  }
  return out;
}

/** `--base <ref>`, else origin/HEAD's target when it resolves, else origin/main. */
function localBase(root: string, argv: readonly string[]): string {
  const given = argValues(argv, "--base")[0];
  if (given) return given;
  try {
    return git(root, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]).trim() || "origin/main";
  } catch {
    return "origin/main";
  }
}

/** Committed on this branch since `base`, uncommitted, and untracked; renames split into delete + add. */
export function gatherChangedPaths(root: string, base: string): string[] {
  const lines = (args: string[]) => git(root, args).split("\n").filter(Boolean);
  return [
    ...new Set([
      ...lines(["diff", "--name-only", "--no-renames", `${base}...HEAD`]),
      ...lines(["diff", "--name-only", "--no-renames", "HEAD"]),
      ...lines(["ls-files", "--others", "--exclude-standard"]),
    ]),
  ];
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const root = process.cwd();

  if (argv.includes("--write")) {
    const sizes = sizesFromDisk(root);
    await Bun.write(join(root, BASELINE_PATH), serializeBaseline(sizes));
    console.log(`Wrote ${BASELINE_PATH}:`);
    for (const [k, v] of Object.entries(sizes)) console.log(`  ${k} ${v}`);
    return 0;
  }

  const file = Bun.file(join(root, BASELINE_PATH));
  const baselineText = (await file.exists()) ? await file.text() : null;
  let result: { code: 0 | 1; lines: string[] };
  if (hasPrEnv()) {
    result = await prCheck(readPrEnv(), baselineText);
  } else {
    if (baselineText === null) {
      console.log(`${BASELINE_PATH} is missing. Run \`bun .github/flow/context-budget.ts --write\` and commit it.`);
      return 1;
    }
    const touched = touchedKeys(gatherChangedPaths(root, localBase(root, argv)));
    result = report(sizesFromDisk(root), parseBaseline(baselineText), argValues(argv, "--label"), touched, undefined);
    result.lines.unshift("context-budget: sizes from the working tree, baseline from the working tree");
  }
  for (const l of result.lines) console.log(l);
  return result.code;
}

if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
