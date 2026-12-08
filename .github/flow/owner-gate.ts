#!/usr/bin/env bun
// owner-gate: the generic owner-gate detector (D17). It judges one PR against the repo's `.flow/blueprint.yaml` and prints
// an OwnerResult: `{decision: auto|auto-after-proof|owner, reasons, proofs, hit, broken, review?, failed?}`. Dependency-free (node:* and Bun only,
// plus ./github.ts for `--pr` mode): flow's `policy-install` copies this into a repo as `.github/flow/owner-gate.ts`
// (github.ts beside it), and flow's own setup code imports the schema, validation and matching from here, so there is one
// copy of them (I3).
//
//   bun owner-gate.ts --base <ref> --head <sha> [--rules .flow/blueprint.yaml] [--json]
//   bun owner-gate.ts --pr <n>                  [--rules .flow/blueprint.yaml] [--json]   (needs GH_TOKEN and REPO)
//
// `flow-config merge` runs the BASE branch's copy of this file in a detached base worktree, so the blueprint it reads (a
// path relative to the working directory) is the base's: a PR never judges itself. The head is read as data, through git.
// `--pr` is the read-only CI mode: it reads the PR through the API (never a checkout of the PR), judges the data kinds and
// lists every gating `command` area, and the closure check, as skipped (judged at merge, where the base tree exists). A review-only `command` row is never run by the detector: it is skipped as judged by `flow-config risk`.
//
// A hit is a real area match (the self rule included); `hit` is the strictest one, whatever else went wrong. A failure is not a
// hit: an area that decides a merge (it has proofs or `merge: owner`) and could not be evaluated is listed in `failed` with its
// cause (transient), and the merge asks for that attempt with no label (Q4). A defect of the base is not a hit either: a closure
// violation, or a blueprint that is not found or invalid, is listed in `broken` with its file (D17). A result with either still
// says `decision: owner`, so a consumer that ignores `failed` and `broken` stops too. An area that sets only `review` never decides a merge: one that cannot be judged is a hit for its review level (Q39).
// The repo is gated when an area has proofs or `merge: owner`, or the base has the policy: only then do the self rule and the
// closure check run (Q12, Q42).
// `unchecked` is neither: dynamic forms in gate code the closure check can read but not follow (a computed spawn, `docker`, a
// `cwd` option) are listed with their file, never a hit, so the owner can cover them with `gate_files` globs.

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { assertFilesComplete, createGithub, getFileText, getMergeBase, getPr, getPrFiles, type PrEnv, type PrFile } from "./github.ts";

// ---------------------------------------------------------------------------------------------------------------------
// Result types

export type Decision = "auto" | "auto-after-proof" | "owner";
export type Review = "council" | "raised";
export type GateReason = { rule: string; path: string; message: string; review?: Review };
export type GateFailure = { rule: string; cause: string };
export type GateSkip = { rule: string; reason: string };
/** A dynamic form the closure trace could not follow inside gate code it can read. Never a hit: the owner covers it with a `gate_files` glob. */
export type Unchecked = { file: string; why: string };
/** A defect of the base the detector cannot judge past: a closure violation, or a blueprint that is not found or invalid. Never a hit; the base has to be fixed. */
export type GateBroken = { file: string; message: string };
/** `hit` is the strictest real area or self-rule match (failures and defects ignored); `decision` is `owner` whenever `failed` or `broken` is non-empty. Both `hit` and `broken` are always present. */
export type GateResult = { decision: Decision; reasons: GateReason[]; proofs: string[]; hit: Decision; broken: GateBroken[]; review?: Review; failed?: GateFailure[]; skipped?: GateSkip[]; unchecked?: Unchecked[] };

export type ChangeStatus = "added" | "modified" | "removed";
/** A changed file. A rename is given as `previousPath` and counts as the old path removed and the new path added. */
export type FileChange = { path: string; status: ChangeStatus; previousPath?: string; /** A symlink or gitlink on the head side: its text is a link target, not content. */ special?: true };
/** What a `command` rule printed: `{hits:[{path,message}]}`. */
export type CommandHit = { path: string; message: string };
/**
 * The closure check's answer (`closureTrace`), judged as part of the self rule. `violations` are the only closure findings that are
 * broken on the base (every PR asks `broken-gate`, with no label and no hit): a traced literal file outside `gate_files`, a script in a language the trace cannot read that is not listed,
 * and a literal import that does not resolve. `unchecked` lists the dynamic forms inside readable gate code (a computed spawn
 * or import, an alias it could not follow, `docker`, a `cwd` option, an expanded entry): shown to the owner, never a hit.
 * `guarded` lists every path where a new file could shadow a traced import (each resolution candidate); a PR touching one is the self rule's hit.
 */
export type ClosureResult = { files: string[]; guarded: string[]; violations: { file: string; message: string }[]; unchecked: Unchecked[]; failed?: string };
export type GateInput = {
  files: FileChange[];
  /** The file's text on one side of the change, or null when the file does not exist there. May throw: that rule then fails. */
  text(path: string, side: "base" | "head"): string | null;
  /** Runs a `command` rule's command and returns its hits. Throws on a non-zero exit, a timeout or garbage: that rule then fails. With none, a command rule fails. */
  command?(command: string, timeoutMs?: number): CommandHit[];
  /** Set (to the reason) in `--pr` mode: command rules are listed as skipped, not run. */
  skipCommands?: string;
  /**
   * The seam for `flow-config risk`: run a review-only `command` row too. Off by default and never set on a merge path: a row
   * that only sets `review` never decides a merge (Q39), so the detector does not execute repo code for it.
   */
  runReviewCommands?: boolean;
  /** The closure check's result, or why it was skipped. Absent: no check was made. */
  closure?: (ClosureResult & { skipped?: undefined }) | { skipped: string };
};

// ---------------------------------------------------------------------------------------------------------------------
// Path matching: the same semantics as scripts/lib/paths.ts pathMatcher (normalizePathEntry + Bun.Glob).

const dropNote = (entry: string) => entry.replace(/\s+\([^)]*\)\s*$/, "").trim();

export function normalizePathEntry(entry: string): string | undefined {
  const e = dropNote(entry);
  if (!e) return "";
  const out: string[] = [];
  for (const seg of e.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg !== "..") out.push(seg);
    else if (!out.length) return undefined;
    else out.pop();
  }
  if (!out.length) return "**";
  return `${out.join("/")}${e.endsWith("/") ? "/" : ""}`;
}

export function pathMatcher(entry: string): ((file: string) => boolean) | null {
  const e = normalizePathEntry(entry);
  if (!e) return null;
  if (e.endsWith("/")) return (f) => f.startsWith(e);
  const glob = new Bun.Glob(e);
  return (f) => f === e || f.startsWith(`${e}/`) || glob.match(f);
}

/** Why `g` is not a usable glob, or null. Bun.Glob accepts any text, so the checks are ours: a repo-relative path with balanced brackets. */
function globProblem(g: unknown): string | null {
  if (typeof g !== "string" || !g.trim()) return "is empty";
  if (g.startsWith("/")) return "is absolute";
  if (!normalizePathEntry(g)) return "leaves the repo or is empty";
  let square = 0;
  let curly = 0;
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "\\") i++;
    else if (c === "[") square++;
    else if (c === "]") square--;
    else if (c === "{") curly++;
    else if (c === "}") curly--;
    if (square < 0 || curly < 0) return "has an unbalanced bracket";
  }
  return square || curly ? "has an unbalanced bracket" : null;
}

const matchAny = (globs: string[]): ((f: string) => boolean) => {
  const ms = globs.map(pathMatcher).filter((m): m is (f: string) => boolean => !!m);
  return (f) => ms.some((m) => m(f));
};
const firstGlob = (globs: string[], f: string): string => globs.find((g) => pathMatcher(g)?.(f)) ?? globs[0]!;

// ---------------------------------------------------------------------------------------------------------------------
// The blueprint (I1)

/** Same pattern as scripts/lib/owner.ts PROOF_NAME; tests pin that they agree. */
export const PROOF_NAME = /^[a-z0-9-]+$/;
const CHECK_NAME = /^[a-z0-9-]+$/;
const FIELD_NAME = /^[a-z][a-z0-9_]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DURATION = /^\d+[smh]$/;
const AREA_TIMEOUT_MIN_MS = 1_000;
const AREA_TIMEOUT_MAX_MS = 600_000;
/** An area's `timeout` in milliseconds (`30s`, `5m`, `1h`), or null when it is not that form. */
function areaTimeoutMs(d: string): number | null {
  const m = /^(\d+)([smh])$/.exec(d);
  return m ? Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[m[2] as "s" | "m" | "h"] : null;
}
export const DECISIONS: readonly Decision[] = ["auto", "auto-after-proof", "owner"];
export const REVIEWS: readonly Review[] = ["council", "raised"];
export const MERGES = ["agent", "owner"] as const;
/** When a command proof of an area runs (I1): at every landing that changes the area, at the review's close, or at each merge attempt. */
export const PROVES = ["every-phase", "before-merge", "every-merge"] as const;
export type Prove = (typeof PROVES)[number];
const STATUSES: readonly ChangeStatus[] = ["added", "modified", "removed"];
export const RULES_PATH = ".flow/blueprint.yaml";

export type TestSpec = { file: string; name: string; match?: "exact" | "suffix"; body_locked?: boolean };
export type Proof = {
  name: string;
  proves: string;
  how?: string;
  kind: "command" | "evidence";
  setup?: string;
  run?: string;
  env: string[];
  timeout?: string;
  /** `head`: the proof gets a writable copy of the PR's code to build and run. Absent when the blueprint does not set it, so the proof's check-off key is the one it always had (Q2). */
  runs?: "head";
  checks: Record<string, string>;
  evidence?: Record<string, string>;
  verify?: string;
  max_age?: string;
};
export type Area = {
  id: string;
  kind: "paths" | "content" | "json_key" | "tests" | "command";
  paths: string[];
  except: string[];
  status?: ChangeStatus[];
  content?: { added?: string; removed?: string; absent?: string };
  json_key?: { file: string; key: string };
  tests?: TestSpec[];
  wrappers: string[];
  command?: string;
  /** What the area raises the review to, or absent: by size. */
  review?: Review;
  proofs: string[];
  merge: (typeof MERGES)[number];
  /** When the area's command proofs run, or absent: they follow the proof's setting (`proofSetting`, I2). Only on an area naming a command proof. */
  prove?: Prove;
  /** How long a `command` area's command may run, in the proof timeout's form, from `1s` to `10m`; absent: 40 s. Absent when the blueprint does not set it (Q11, Q15). */
  timeout?: string;
};
export type Rules = { version: 1; scanned?: string; gate_files: string[]; proofs: Record<string, Proof>; areas: Area[] };

/** An area that decides a merge: it has proofs or `merge: owner`. An area that sets only `review` never does (Q12, Q39). */
export const isGating = (a: Area): boolean => a.merge === "owner" || a.proofs.length > 0;
export const gatingAreas = (rules: Rules): Area[] => rules.areas.filter(isGating);
/** What a hit of this area decides: `owner` outranks `auto-after-proof`, which outranks `auto` (a review-only area). */
const decisionOf = (a: Area): Decision => (a.merge === "owner" ? "owner" : a.proofs.length ? "auto-after-proof" : "auto");
/** Whether the repo is gated: some area has proofs or `merge: owner`, or the base has the policy. */
export const isGated = (rules: Rules, policy: boolean): boolean => policy || gatingAreas(rules).length > 0;

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => !!x && typeof x === "object" && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === "string" && x.trim() !== "";
const q = (s: string) => JSON.stringify(s);

/**
 * Duplicate mapping keys in YAML text, as `duplicate key "k" (line n)`. Bun.YAML lets the last of two equal keys win
 * without a word, so a file whose first `merge: owner` is overridden by a later `merge: agent` would validate as
 * agent. This is a scanner for the YAML a blueprint uses (block and flow mappings, sequences, quoted strings, block
 * scalars), not a parser: it tracks one key set per mapping, found by indentation in block context and by braces in flow.
 */
export function duplicateKeys(text: string): string[] {
  const out: string[] = [];
  type Scope = { indent: number; keys: Set<string> };
  let stack: Scope[] = [];
  let pos = 0;
  let blockIndent = -1; // inside a block scalar: lines indented more than this are text
  const lineOf = (at: number) => text.slice(0, at).split("\n").length;
  /** Key forms whose resolved text this scanner cannot compare: a tag, an anchor, an alias, an explicit `?` key, a double-quoted key with an escape. */
  const unresolvable = (raw: string, at: number): boolean => {
    const form = /^[!&*]/.test(raw) ? "a tag, anchor or alias" : /^\?(\s|$)/.test(raw) ? "an explicit ? key" : raw.startsWith('"') && raw.includes("\\") ? "an escape in a double-quoted key" : null;
    if (form) out.push(`unsupported key form ${q(clip(raw.trim()))} (line ${lineOf(at)}): ${form} cannot be checked for duplicates; write the key as a plain or single-quoted scalar`);
    return form !== null;
  };
  const note = (scope: Scope, key: string, at: number) => {
    if (key === "<<") return;
    if (scope.keys.has(key)) out.push(`duplicate key ${q(key)} (line ${lineOf(at)})`);
    scope.keys.add(key);
  };
  const lineEnd = (p: number) => {
    const nl = text.indexOf("\n", p);
    return nl === -1 ? text.length : nl;
  };
  /** A quoted scalar starting at p (the quote): its text and the position after it, or null if it never closes. */
  const quoted = (p: number): { value: string; end: number } | null => {
    const quote = text[p]!;
    let v = "";
    for (let i = p + 1; i < text.length; i++) {
      const c = text[i]!;
      if (quote === '"' && c === "\\") v += text[++i] ?? "";
      else if (quote === "'" && c === "'" && text[i + 1] === "'") v += text[++i];
      else if (c === quote) return { value: v, end: i + 1 };
      else v += c;
    }
    return null;
  };
  const isKeyEnd = (c: string | undefined) => c === undefined || /[\s,\]}]/.test(c);
  /** A flow collection starting at p (a { or [): each flow mapping's keys are checked; returns the position after it. */
  const flow = (p: number): number => {
    const frames: { map: boolean; keys: Set<string> }[] = [];
    let key = true; // in a flow mapping, the next scalar is a key
    for (let i = p; i < text.length; i++) {
      const c = text[i]!;
      const top = frames[frames.length - 1];
      if (c === "{" || c === "[") {
        frames.push({ map: c === "{", keys: new Set() });
        key = c === "{";
      } else if (c === "}" || c === "]") {
        frames.pop();
        key = false;
        if (!frames.length) return i + 1;
      } else if (c === ",") key = !!top?.map;
      else if (c === "#" && /\s/.test(text[i - 1] ?? " ")) i = lineEnd(i);
      else if (c === '"' || c === "'") {
        const s = quoted(i);
        if (!s) return text.length;
        const colon = /^[ \t]*:/.exec(text.slice(s.end, s.end + 200));
        if (top?.map && key && colon && isKeyEnd(text[s.end + colon[0].length]) && !unresolvable(text.slice(i, s.end), i)) note(top, s.value, i);
        key = false;
        i = s.end - 1;
      } else if (c !== ":" && !/\s/.test(c)) {
        let j = i;
        while (j < text.length && !",{}[]\n".includes(text[j]!) && !(text[j] === ":" && isKeyEnd(text[j + 1]))) j++;
        const raw = text.slice(i, j).trim();
        if (top?.map && key && (text[j] === ":" || /^[!&*]|^\?(\s|$)/.test(raw)) && !unresolvable(raw, i)) note(top, raw, i);
        key = false;
        i = j - 1;
      }
    }
    return text.length;
  };
  /** A value starting at p: a flow collection or quoted scalar (either may span lines) is skipped; a block scalar marker sets blockIndent. Returns the next position. */
  const value = (p: number, parentIndent: number): number => {
    let i = p;
    for (;;) {
      while (text[i] === " " || text[i] === "\t") i++;
      if (text[i] !== "&" && text[i] !== "!") break;
      while (i < text.length && !/\s/.test(text[i]!)) i++;
    }
    const c = text[i];
    if (c === "{" || c === "[") return flow(i);
    if (c === '"' || c === "'") return quoted(i)?.end ?? text.length;
    if ((c === "|" || c === ">") && /^[|>][+-]?\d?\s*(#.*)?$/.test(text.slice(i, lineEnd(i)))) blockIndent = parentIndent;
    return i;
  };
  while (pos < text.length) {
    const eol = lineEnd(pos);
    const raw = text.slice(pos, eol);
    const lineStart = pos;
    pos = eol + 1;
    let t = raw.trimStart();
    let col = raw.length - t.length;
    if (blockIndent >= 0) {
      if (!t || col > blockIndent) continue;
      blockIndent = -1;
    }
    if (!t || t.startsWith("#")) continue;
    if (/^(---|\.\.\.)(\s|$)/.test(raw)) {
      stack = [];
      continue;
    }
    // Sequence dashes: each "- " opens a fresh mapping at the column after it.
    for (let m = /^-(\s+|$)/.exec(t); m; m = /^-(\s+|$)/.exec(t)) {
      col += m[0].length;
      t = t.slice(m[0].length);
      stack = stack.filter((s) => s.indent < col);
    }
    if (!t) continue;
    const at = lineStart + col;
    let key: string;
    let afterKey: number;
    if (t[0] === '"' || t[0] === "'") {
      const s = quoted(at);
      const colon = s && /^[ \t]*:(?=\s|$)/.exec(text.slice(s.end, eol + 1));
      if (!s || !colon) {
        pos = lineEnd(s ? s.end : text.length) + 1; // a quoted scalar that is not a key
        continue;
      }
      if (unresolvable(text.slice(at, s.end), at)) {
        pos = lineEnd(s.end) + 1;
        continue;
      }
      key = s.value;
      afterKey = s.end + colon[0].length;
    } else if (t[0] === "{" || t[0] === "[") {
      pos = lineEnd(flow(at)) + 1;
      continue;
    } else {
      const k = /^([^#\s][^#]*?)\s*:(?=\s|$)/.exec(t);
      if (/^\?(\s|$)/.test(t)) {
        unresolvable(t, at); // an explicit key: its mapping cannot be scanned
        continue;
      }
      if (!k) continue; // a plain scalar
      if (unresolvable(k[1]!, at)) continue;
      key = k[1]!;
      afterKey = at + k[0].length;
    }
    while (stack.length && stack[stack.length - 1]!.indent > col) stack.pop();
    let scope = stack[stack.length - 1];
    if (!scope || scope.indent < col) stack.push((scope = { indent: col, keys: new Set() }));
    note(scope, key, at);
    const after = value(afterKey, col);
    if (after > eol) pos = lineEnd(after) + 1;
  }
  return out;
}

/** Parse and strictly validate a blueprint. Every problem is listed; an invalid file never yields rules. */
export function parseRules(text: string): { ok: true; rules: Rules } | { ok: false; errors: string[] } {
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(text);
  } catch (e) {
    return { ok: false, errors: [`not valid YAML: ${(e as Error).message}`] };
  }
  if (!isObj(doc)) return { ok: false, errors: ["the blueprint must be a YAML mapping with version and areas"] };
  const errs: string[] = duplicateKeys(text);
  const unknown = (o: Obj, allowed: readonly string[], where: string) => {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) errs.push(`${where}: unknown key ${q(k)}`);
  };
  unknown(doc, ["version", "scanned", "gate_files", "proofs", "areas"], "the blueprint");
  if (doc.version !== 1) errs.push(`version must be 1 (got ${JSON.stringify(doc.version) ?? "nothing"})`);
  if (doc.scanned !== undefined && !(typeof doc.scanned === "string" && /^[0-9a-f]{40,64}$/.test(doc.scanned))) errs.push("scanned must be a full commit sha");

  const gate_files: string[] = [];
  if (doc.gate_files !== undefined) {
    if (!Array.isArray(doc.gate_files)) errs.push("gate_files must be a list of globs");
    else
      for (const g of doc.gate_files) {
        const p = globProblem(g);
        if (p) errs.push(`gate_files: bad glob ${JSON.stringify(g)} (${p})`);
        else gate_files.push(g as string);
      }
  }

  const proofs: Record<string, Proof> = {};
  if (doc.proofs !== undefined) {
    if (!isObj(doc.proofs)) errs.push("proofs must be a mapping of proof name to its definition");
    else for (const [name, def] of Object.entries(doc.proofs)) proofs[name] = parseProof(name, def, errs, unknown);
  }

  const areas: Area[] = [];
  if (!Array.isArray(doc.areas)) errs.push("areas must be a list (areas: [] is full send)");
  else {
    const seen = new Set<string>();
    doc.areas.forEach((r, i) => {
      const area = parseArea(r, i, proofs, errs, unknown);
      if (!area) return;
      if (seen.has(area.id)) errs.push(`areas[${i}] (${area.id}): duplicate area id ${q(area.id)}`);
      seen.add(area.id);
      areas.push(area);
    });
  }
  if (errs.length) return { ok: false, errors: errs };
  return { ok: true, rules: { version: 1, ...(typeof doc.scanned === "string" ? { scanned: doc.scanned } : {}), gate_files, proofs, areas } };
}

const PLACEHOLDER = /\{([^{}]*)\}/g;
function placeholderErrors(cmd: string, where: string): string[] {
  const bad = new Set<string>();
  for (const m of cmd.matchAll(PLACEHOLDER)) if (m[1] !== "base" && m[1] !== "head") bad.add(m[0]);
  return [...bad].map((b) => `${where}: placeholder ${b} is not allowed (only {base} and {head})`);
}

/** True when `re` (source text) starts with ^, ends with an unescaped $ and has no `|` outside a group or class. */
function anchored(re: string): boolean {
  if (!re.startsWith("^") || !re.endsWith("$")) return false;
  let back = 0;
  for (let i = re.length - 2; i >= 0 && re[i] === "\\"; i--) back++;
  if (back % 2 === 1) return false;
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < re.length; i++) {
    const c = re[i];
    if (c === "\\") i++;
    else if (inClass) inClass = c !== "]";
    else if (c === "[") inClass = true;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "|" && depth === 0) return false;
  }
  return true;
}

function parseProof(name: string, def: unknown, errs: string[], unknown: (o: Obj, allowed: readonly string[], where: string) => void): Proof {
  const where = `proofs.${name}`;
  const proof: Proof = { name, proves: "", kind: "command", env: [], checks: {} };
  if (!PROOF_NAME.test(name)) errs.push(`${where}: proof name ${q(name)} must match ${PROOF_NAME.source}`);
  if (!isObj(def)) {
    errs.push(`${where}: must be a mapping`);
    return proof;
  }
  unknown(def, ["proves", "how", "kind", "setup", "run", "env", "timeout", "runs", "checks", "evidence", "verify", "max_age"], where);
  if (isStr(def.proves)) proof.proves = def.proves;
  else errs.push(`${where}: proves is required (one sentence on what the proof shows)`);
  if (def.how !== undefined) {
    if (typeof def.how === "string") proof.how = def.how;
    else errs.push(`${where}: how must be a string`);
  }
  if (def.kind === "command" || def.kind === "evidence") proof.kind = def.kind;
  else errs.push(`${where}: kind must be command or evidence`);
  for (const k of ["setup", "run", "verify"] as const) {
    const v = def[k];
    if (v === undefined) continue;
    if (!isStr(v)) errs.push(`${where}: ${k} must be a command string`);
    else {
      proof[k] = v;
      errs.push(...placeholderErrors(v, `${where}.${k}`));
    }
  }
  for (const k of ["timeout", "max_age"] as const) {
    const v = def[k];
    if (v === undefined) continue;
    if (typeof v === "string" && DURATION.test(v)) proof[k] = v;
    else errs.push(`${where}: ${k} must look like 30s, 10m or 24h`);
  }
  if (def.runs !== undefined) {
    if (def.runs !== "head") errs.push(`${where}: runs must be head`);
    else if (def.kind === "evidence") errs.push(`${where}: runs belongs to command proofs`);
    else proof.runs = "head";
  }
  if (def.env !== undefined) {
    if (Array.isArray(def.env) && def.env.every((e) => typeof e === "string" && ENV_NAME.test(e))) proof.env = def.env as string[];
    else errs.push(`${where}: env must be a list of environment variable names`);
  }
  if (!isObj(def.checks) || !Object.keys(def.checks).length) errs.push(`${where}: checks must name at least one check (name: what must hold)`);
  else
    for (const [c, what] of Object.entries(def.checks)) {
      if (!CHECK_NAME.test(c)) errs.push(`${where}: check name ${q(c)} must match ${CHECK_NAME.source}`);
      else if (!isStr(what)) errs.push(`${where}: check ${q(c)} must say in words what must hold`);
      else proof.checks[c] = what;
    }
  if (proof.kind === "command") {
    if (proof.run === undefined && def.run === undefined) errs.push(`${where}: command proofs need run`);
    for (const k of ["evidence", "verify", "max_age"] as const) if (def[k] !== undefined) errs.push(`${where}: ${k} belongs to evidence proofs`);
  } else if (def.kind === "evidence") {
    if (proof.verify === undefined && def.verify === undefined) errs.push(`${where}: evidence proofs need verify`);
    if (def.run !== undefined) errs.push(`${where}: evidence proofs use verify, not run`);
    if (!isObj(def.evidence) || !Object.keys(def.evidence).length) errs.push(`${where}: evidence must name at least one field (field: ^regex$)`);
    else {
      proof.evidence = {};
      for (const [field, re] of Object.entries(def.evidence)) {
        if (!FIELD_NAME.test(field)) errs.push(`${where}: evidence field name ${q(field)} must match ${FIELD_NAME.source}`);
        else if (typeof re !== "string") errs.push(`${where}: evidence field ${q(field)} must be a regex string`);
        else if (!anchored(re)) errs.push(`${where}: evidence field ${q(field)} regex ${q(re)} must be anchored with ^ and $ (no | outside a group)`);
        else {
          try {
            new RegExp(re);
            proof.evidence[field] = re;
          } catch {
            errs.push(`${where}: evidence field ${q(field)} is not a valid regex`);
          }
        }
      }
    }
  }
  return proof;
}

/** Every rule name the detector emits itself in `reasons`, `failed` or `skipped`: no area may take one, or its failure would read as the detector's own. */
export const RESERVED_RULES = ["self", "closure", "rules", "git", "pr"] as const;
/** The `failed` entries that mean nothing was judged at all (the rules file or git, or the PR read): a caller stops on these, not on one area's failure. */
export const WHOLE_RUN_RULES: readonly string[] = ["rules", "git", "pr"];

function parseArea(r: unknown, i: number, proofs: Record<string, Proof>, errs: string[], unknown: (o: Obj, allowed: readonly string[], where: string) => void): Area | null {
  if (!isObj(r)) {
    errs.push(`areas[${i}]: must be a mapping`);
    return null;
  }
  const id = isStr(r.id) ? r.id : null;
  const where = `areas[${i}]${id ? ` (${id})` : ""}`;
  const before = errs.length;
  if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id)) errs.push(`${where}: id is required and must match [a-z0-9][a-z0-9-]*`);
  else if ((RESERVED_RULES as readonly string[]).includes(id)) errs.push(`${where}: id "${id}" is reserved (the detector reports its own rules and failures under ${RESERVED_RULES.map((n) => `"${n}"`).join(", ")}, so an area of that name could not be told from them)`);
  unknown(r, ["id", "paths", "except", "status", "content", "json_key", "tests", "wrappers", "command", "review", "proofs", "merge", "prove", "timeout"], where);

  const kinds = (["paths", "json_key", "tests", "command"] as const).filter((k) => r[k] !== undefined);
  if (!kinds.length) errs.push(`${where}: no matcher (give paths, json_key, tests or command)`);
  if (kinds.length > 1) errs.push(`${where}: one matcher per area, found ${kinds.join(" and ")}`);
  const rule: Area = { id: id ?? "", kind: "paths", paths: [], except: [], wrappers: [], proofs: [], merge: "agent" };

  const globs = (key: "paths" | "except"): string[] => {
    const v = r[key];
    if (v === undefined) return [];
    if (!Array.isArray(v) || !v.length) {
      errs.push(`${where}: ${key} must be a non-empty list of globs`);
      return [];
    }
    return v.filter((g) => {
      const p = globProblem(g);
      if (p) errs.push(`${where}: bad glob ${JSON.stringify(g)} (${p})`);
      return !p;
    }) as string[];
  };
  const onlyWith = (key: string, kind: string, ok: boolean) => {
    if (r[key] !== undefined && !ok) errs.push(`${where}: ${key} only applies to ${kind} rules`);
  };
  onlyWith("except", "paths", r.paths !== undefined);
  onlyWith("status", "paths", r.paths !== undefined);
  onlyWith("content", "paths", r.paths !== undefined);
  onlyWith("wrappers", "tests", r.tests !== undefined);

  if (r.paths !== undefined) {
    rule.paths = globs("paths");
    rule.except = globs("except");
    if (r.status !== undefined) {
      if (Array.isArray(r.status) && r.status.length && r.status.every((s) => STATUSES.includes(s as ChangeStatus))) rule.status = r.status as ChangeStatus[];
      else errs.push(`${where}: status must be a non-empty list of ${STATUSES.join(", ")}`);
    }
    if (r.content !== undefined) {
      rule.kind = "content";
      if (!isObj(r.content)) errs.push(`${where}: content must be a mapping with added, removed or absent`);
      else {
        unknown(r.content, ["added", "removed", "absent"], `${where}.content`);
        const c: NonNullable<Area["content"]> = {};
        for (const k of ["added", "removed", "absent"] as const) {
          const v = r.content[k];
          if (v === undefined) continue;
          try {
            if (typeof v !== "string" || !v) throw new Error("not a string");
            new RegExp(v, "m");
            c[k] = v;
          } catch {
            errs.push(`${where}: content.${k} ${JSON.stringify(v)} is not a valid regex`);
          }
        }
        if (!Object.keys(r.content).some((k) => ["added", "removed", "absent"].includes(k))) errs.push(`${where}: content needs added, removed or absent`);
        rule.content = c;
      }
    }
  } else if (r.json_key !== undefined) {
    rule.kind = "json_key";
    if (!isObj(r.json_key) || !isStr(r.json_key.file) || !isStr(r.json_key.key)) errs.push(`${where}: json_key must be {file, key}`);
    else {
      unknown(r.json_key, ["file", "key"], `${where}.json_key`);
      const p = globProblem(r.json_key.file);
      if (p) errs.push(`${where}: bad glob ${JSON.stringify(r.json_key.file)} (${p})`);
      else rule.json_key = { file: r.json_key.file, key: r.json_key.key };
    }
  } else if (r.tests !== undefined) {
    rule.kind = "tests";
    if (!Array.isArray(r.tests) || !r.tests.length) errs.push(`${where}: tests must be a non-empty list of {file, name}`);
    else {
      rule.tests = [];
      r.tests.forEach((t, j) => {
        if (!isObj(t) || !isStr(t.file) || !isStr(t.name)) return void errs.push(`${where}: tests[${j}] must be {file, name}`);
        const problem = globProblem(t.file);
        if (problem) errs.push(`${where}: bad glob ${JSON.stringify(t.file)} (${problem})`);
        unknown(t, ["file", "name", "match", "body_locked"], `${where}.tests[${j}]`);
        if (t.match !== undefined && t.match !== "exact" && t.match !== "suffix") errs.push(`${where}: tests[${j}].match must be exact or suffix`);
        if (t.body_locked !== undefined && typeof t.body_locked !== "boolean") errs.push(`${where}: tests[${j}].body_locked must be true or false`);
        rule.tests!.push(t as unknown as TestSpec);
      });
    }
    if (r.wrappers !== undefined) {
      if (Array.isArray(r.wrappers) && r.wrappers.every((w) => isStr(w))) rule.wrappers = r.wrappers as string[];
      else errs.push(`${where}: wrappers must be a list of names`);
    }
  } else if (r.command !== undefined) {
    rule.kind = "command";
    if (!isStr(r.command)) errs.push(`${where}: command must be a command string`);
    else {
      rule.command = r.command;
      errs.push(...placeholderErrors(r.command, `${where}.command`));
    }
  }

  if (r.timeout !== undefined) {
    const ms = typeof r.timeout === "string" ? areaTimeoutMs(r.timeout) : null;
    if (r.command === undefined) errs.push(`${where}: timeout only applies to a command area`);
    else if (ms === null) errs.push(`${where}: timeout must look like 30s or 5m`);
    else if (ms < AREA_TIMEOUT_MIN_MS) errs.push(`${where}: timeout is at least 1s`);
    else if (ms > AREA_TIMEOUT_MAX_MS) errs.push(`${where}: timeout is at most 10m`);
    else rule.timeout = r.timeout as string;
  }
  if (r.review !== undefined) {
    const review = REVIEWS.find((v) => v === r.review);
    if (review) rule.review = review;
    else errs.push(`${where}: review must be ${REVIEWS.join(" or ")}`);
  }
  if (r.merge !== undefined) {
    const merge = MERGES.find((v) => v === r.merge);
    if (merge) rule.merge = merge;
    else errs.push(`${where}: merge must be ${MERGES.join(" or ")}`);
  }
  if (r.proofs !== undefined) {
    if (!Array.isArray(r.proofs) || !r.proofs.every((p) => typeof p === "string")) errs.push(`${where}: proofs must be a list of proof names`);
    else {
      rule.proofs = r.proofs as string[];
      for (const p of rule.proofs) if (!Object.hasOwn(proofs, p)) errs.push(`${where}: proof ${q(p)} is not declared under proofs`);
    }
  }
  if (r.prove !== undefined) {
    const prove = PROVES.find((v) => v === r.prove);
    if (!prove) errs.push(`${where}: prove must be ${PROVES.slice(0, -1).join(", ")} or ${PROVES[PROVES.length - 1]}`);
    else if (!rule.proofs.some((p) => Object.hasOwn(proofs, p) && proofs[p]!.kind === "command") && rule.proofs.every((p) => Object.hasOwn(proofs, p))) errs.push(`${where}: prove only applies to an area that names a command proof`);
    else rule.prove = prove;
  }
  if (errs.length === before && !rule.review && !rule.proofs.length && rule.merge !== "owner") errs.push(`${where}: sets none of review, proofs or merge: owner, so it does nothing`);
  return errs.length === before ? rule : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// The self rule: the gate's own files are always the owner's

/** Files whose change is always `owner` when the repo is gated. `gate_files` adds every file a command area or proof runs, imports or reads. */
export const SELF_FIXED = [
  ".flow/blueprint.yaml",
  ".flow/roles.yaml", // who judges, plans and implements: a gated repo's owner decides it (Q2)
  ".flow/owner-policy.md",
  ".flow/profile.yaml",
  ".github/flow/**", // the detector and its imports
  ".github/workflows/**", // a PR-added workflow could post the judged status (Q8)
  "**/bunfig.toml", // these change how gate code resolves and runs
  "**/tsconfig*.json",
  "**/jsconfig*.json", // Bun reads their paths too
  "**/.env", // Bun loads these into the process
  "**/.env.*",
  "**/node_modules/**", // a committed package is what a bare import loads
  ".github/actions/**", // local composite actions run inside the workflows
] as const;
/** package.json keys that change how code resolves or runs; a change to one, in any package.json, is the owner's. */
export const SELF_PACKAGE_KEYS = ["scripts", "imports", "exports", "workspaces", "main", "module", "type"] as const;

/** `extra` is the blueprint in use when it is not the default path: the gate's own areas are the owner's wherever they live. */
export const selfPaths = (rules: Rules, extra: readonly string[] = []): string[] => [...SELF_FIXED, ...rules.gate_files, ...extra];

// ---------------------------------------------------------------------------------------------------------------------
// Evaluating rules

type Hit = { rule: string; path: string; message: string; decision: Decision; proofs: string[]; review?: Review };

/** The changes a rule sees: a rename is the old path removed and the new path added. */
type Change = { path: string; status: ChangeStatus; special?: true };
function expand(files: FileChange[]): Change[] {
  return files.flatMap((f): Change[] => {
    const special = f.special ? { special: true as const } : {};
    return f.previousPath ? [{ path: f.previousPath, status: "removed" }, { path: f.path, status: "added", ...special }] : [{ path: f.path, status: f.status, ...special }];
  });
}
const SYMLINK_MESSAGE = "symlink: content not judged";

const clip = (s: string) => (s.length > 80 ? `${s.slice(0, 77)}...` : s);
/** Lines as JavaScript, Postgres and most editors see them: a line ends at CRLF, CR, LF, U+2028 or U+2029. */
const linesOf = (text: string | null): string[] => {
  if (text === null) return [];
  const lines = text.split(/\r\n|[\r\n\u2028\u2029]/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
};

const MAX_EDITS = 3000;

/**
 * The lines removed from `a` and added in `b`, from an in-order line diff (Myers): a line that moved is removed where it
 * was and added where it went. A diff of more than MAX_EDITS edits is not aligned: every line between the common head and
 * tail counts as removed and added, which can only add hits, never lose one.
 */
export function lineChanges(a: string[], b: string[]): { removed: string[]; added: string[] } {
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++;
  let ea = a.length;
  let eb = b.length;
  while (ea > lo && eb > lo && a[ea - 1] === b[eb - 1]) ea--, eb--;
  const x = a.slice(lo, ea);
  const y = b.slice(lo, eb);
  const n = x.length;
  const m = y.length;
  const all = { removed: x, added: y };
  if (!n || !m) return all;
  const offset = Math.min(n + m, MAX_EDITS) + 1;
  const v = new Int32Array(2 * offset + 2);
  const trace: Int32Array[] = []; // trace[d]: v before round d, for k in -d-1..d+1
  for (let d = 0; d <= MAX_EDITS && d <= n + m; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let px = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let py = px - k;
      while (px < n && py < m && x[px] === y[py]) px++, py++;
      v[offset + k] = px;
      if (px >= n && py >= m) return backtrack(x, y, trace, d);
    }
  }
  return all;
}

function backtrack(x: string[], y: string[], trace: Int32Array[], last: number): { removed: string[]; added: string[] } {
  const removed: string[] = [];
  const added: string[] = [];
  let px = x.length;
  let py = y.length;
  for (let d = last; d > 0; d--) {
    const prev = trace[d]!; // index k + d + 1
    const k = px - py;
    const down = k === -d || (k !== d && prev[k - 1 + d + 1]! < prev[k + 1 + d + 1]!);
    const pk = down ? k + 1 : k - 1;
    const prevX = prev[pk + d + 1]!;
    const prevY = prevX - pk;
    if (down) added.push(y[prevY]!);
    else removed.push(x[prevX]!);
    px = prevX;
    py = prevY;
  }
  return { removed: removed.reverse(), added: added.reverse() };
}

/**
 * True when a JSON text has the same key twice in one object, at any depth, after escapes are resolved. JSON.parse keeps the
 * last of two equal keys and Bun reads package.json with the first one winning, so such a file has two meanings. Expects
 * text that JSON.parse already accepted.
 */
export function jsonHasDuplicateKeys(text: string): boolean {
  const stack: (Set<string> | null)[] = []; // an object's keys so far, or null for an array
  let wantKey = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "{") {
      stack.push(new Set());
      wantKey = true;
    } else if (c === "[") {
      stack.push(null);
      wantKey = false;
    } else if (c === "}" || c === "]") {
      stack.pop();
      wantKey = false;
    } else if (c === ",") wantKey = !!stack[stack.length - 1];
    else if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      if (wantKey) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        const keys = stack[stack.length - 1]!;
        if (keys.has(key)) return true;
        keys.add(key);
        wantKey = false;
      }
      i = j;
    }
  }
  return false;
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "undefined";
}
const valueAt = (v: unknown, key: string): unknown => key.split(".").reduce<unknown>((o, k) => (isObj(o) ? o[k] : undefined), v);

/** Both sides of a JSON file's value at `key`. A side that is not JSON, or has a duplicate key, is reported as broken. */
function jsonKeySides(input: GateInput, c: Change, key: string | readonly string[]): { changed: string[]; broken: ("base" | "head")[] } {
  const keys = typeof key === "string" ? [key] : key;
  const read = (side: "base" | "head"): { value: unknown } | "broken" => {
    if ((side === "base" && c.status === "added") || (side === "head" && c.status === "removed")) return { value: undefined };
    const text = input.text(c.path, side);
    if (text === null) return { value: undefined };
    try {
      const value = JSON.parse(text);
      return jsonHasDuplicateKeys(text) ? "broken" : { value };
    } catch {
      return "broken";
    }
  };
  const base = read("base");
  const head = read("head");
  const broken = (["base", "head"] as const).filter((s) => (s === "base" ? base : head) === "broken");
  const changed = broken.length || base === "broken" || head === "broken" ? [] : keys.filter((k) => canonical(valueAt(base.value, k)) !== canonical(valueAt(head.value, k)));
  return { changed, broken };
}

/** Why a review-only `command` row is listed as skipped: it runs only when `flow-config risk` asks for it (`runReviewCommands`). */
const REVIEW_COMMAND_SKIP = "judged by flow-config risk";

function evalRule(rule: Area, changes: Change[], input: GateInput, skipped: GateSkip[]): Hit[] {
  const hit = (path: string, message: string): Hit => ({ rule: rule.id, path, message, decision: decisionOf(rule), proofs: rule.proofs, ...(rule.review ? { review: rule.review } : {}) });
  if (rule.kind === "command") {
    if (!isGating(rule) && !input.runReviewCommands) {
      skipped.push({ rule: rule.id, reason: REVIEW_COMMAND_SKIP });
      return [];
    }
    if (input.skipCommands !== undefined) {
      skipped.push({ rule: rule.id, reason: input.skipCommands });
      return [];
    }
    if (!input.command) throw new Error("no command runner was supplied, so the command rule was not run");
    return input.command(rule.command!, rule.timeout === undefined ? undefined : areaTimeoutMs(rule.timeout) ?? undefined).map((h) => hit(h.path, h.message));
  }
  if (rule.kind === "tests") return evalTests(rule, changes, input, hit);
  if (rule.kind === "json_key") {
    const { file, key } = rule.json_key!;
    const match = pathMatcher(file)!;
    const out: Hit[] = [];
    for (const c of changes.filter((x) => match(x.path))) {
      if (c.special && c.status !== "removed") {
        out.push(hit(c.path, SYMLINK_MESSAGE));
        continue;
      }
      const s = jsonKeySides(input, c, key);
      if (s.broken.length) out.push(hit(c.path, `${c.path} is not valid JSON, or has a duplicate key, on the ${s.broken.join(" and ")} side, so key ${q(key)} cannot be compared`));
      else if (s.changed.length) out.push(hit(c.path, `key ${q(key)} of ${c.path} changed`));
    }
    return out;
  }
  const inPaths = matchAny(rule.paths);
  const inExcept = matchAny(rule.except);
  const picked = changes.filter((c) => inPaths(c.path) && !inExcept(c.path) && (!rule.status || rule.status.includes(c.status)));
  if (rule.kind === "paths") return picked.map((c) => hit(c.path, `${c.status} file matches ${firstGlob(rule.paths, c.path)}`));
  const content = rule.content!;
  const out: Hit[] = [];
  for (const c of picked) {
    if (c.special && c.status !== "removed") {
      out.push(hit(c.path, SYMLINK_MESSAGE));
      continue;
    }
    // A file added under a new name, a rename included, is new to the rule: every head line counts as added, so a marker
    // cannot be carried in by renaming (stricter than I2's "base at previousPath"; the old path is judged as removed).
    const base = c.status === "added" ? null : input.text(c.path, "base");
    const head = c.status === "removed" ? null : input.text(c.path, "head");
    let diff: ReturnType<typeof lineChanges> | undefined;
    const changes = () => (diff ??= lineChanges(linesOf(base), linesOf(head)));
    if (content.added !== undefined) {
      const re = new RegExp(content.added);
      const line = changes().added.find((l) => re.test(l));
      if (line !== undefined) out.push(hit(c.path, `added line matches /${content.added}/: ${clip(line)}`));
    }
    if (content.removed !== undefined) {
      const re = new RegExp(content.removed);
      const line = changes().removed.find((l) => re.test(l));
      if (line !== undefined) out.push(hit(c.path, `removed line matches /${content.removed}/: ${clip(line)}`));
    }
    if (content.absent !== undefined && (head === null || !new RegExp(content.absent, "m").test(head))) out.push(hit(c.path, `/${content.absent}/ is absent from ${c.path}`));
  }
  return out;
}

function selfHits(rules: Rules, changes: Change[], input: GateInput, extra: readonly string[], guarded: ReadonlySet<string>): Hit[] {
  const inSelf = matchAny(selfPaths(rules, extra));
  const hit = (path: string, message: string): Hit => ({ rule: "self", path, message, decision: "owner", proofs: [] });
  const out: Hit[] = [];
  for (const c of changes) {
    if (inSelf(c.path)) out.push(hit(c.path, `self rule: ${c.path} is part of the owner gate`));
    else if (guarded.has(c.path)) out.push(hit(c.path, `self rule: ${c.path} could replace a file the gate loads (an import resolves to the first candidate Bun finds)`));
    else if (c.path === "package.json" || c.path.endsWith("/package.json")) {
      if (c.special && c.status !== "removed") {
        out.push(hit(c.path, `self rule: ${c.path} is a symlink: content not judged`));
        continue;
      }
      const s = jsonKeySides(input, c, SELF_PACKAGE_KEYS);
      if (s.broken.length) out.push(hit(c.path, `self rule: ${c.path} is not valid JSON, or has a duplicate key, on the ${s.broken.join(" and ")} side`));
      else if (s.changed.length) out.push(hit(c.path, `self rule: ${s.changed.join(", ")} of ${c.path} changed`));
    }
  }
  return out;
}

const STRICT: Record<Decision, number> = { auto: 0, "auto-after-proof": 1, owner: 2 };

/**
 * Judge a change against a valid blueprint. The decision is the strictest hit (`owner`, then `auto-after-proof`, then `auto`),
 * the proofs are the union over every hit area (an owner area's included) and `review` is the highest level among them.
 * `selfExtra` adds paths to the self rule (the blueprint in use). With no areas (`areas: []`, full send) and no policy the
 * answer is auto. The self rule and the closure check run only when the repo is gated: an area has proofs or `merge: owner`,
 * or `opts.policy` says the base has `.flow/owner-policy.md`. An area that decides a merge and throws is `failed`, not a hit;
 * any failure or defect of the base (`broken`) makes the decision `owner` so a consumer that ignores them still stops; `hit` stays the strictest real match. An area that sets only `review`
 * never decides a merge: one that cannot be judged is a hit for its level, listed in `reasons`, never in `failed` (Q39).
 */
export function ownerGate(input: GateInput, rules: Rules, selfExtra: readonly string[] = [], opts: { policy?: boolean } = {}): GateResult {
  if (!rules.areas.length && !opts.policy) return { decision: "auto", reasons: [], proofs: [], hit: "auto", broken: [] };
  const gated = isGated(rules, !!opts.policy);
  const changes = expand(input.files);
  const hits: Hit[] = [];
  const failed: GateFailure[] = [];
  const broken: GateBroken[] = [];
  const attempt = (id: string, f: () => Hit[]) => {
    try {
      hits.push(...f());
    } catch (e) {
      failed.push({ rule: id, cause: (e as Error).message });
    }
  };
  const skipped: GateSkip[] = [];
  const closure = input.closure;
  const guarded = new Set(closure && closure.skipped === undefined ? closure.guarded : []);
  if (gated) {
    attempt("self", () => selfHits(rules, changes, input, selfExtra, guarded));
    if (closure && closure.skipped === undefined) {
      // A traced file outside gate_files is a defect of the base, not a hit: every PR asks `broken-gate` until it is fixed, with no label, and only a PR that matches an area is a hit. A trace that could not finish is a failure.
      broken.push(...closure.violations.map((v): GateBroken => ({ file: v.file, message: v.message })));
      if (closure.failed !== undefined) failed.push({ rule: "closure", cause: closure.failed });
    }
  }
  for (const area of rules.areas) {
    if (isGating(area)) attempt(area.id, () => evalRule(area, changes, input, skipped));
    else
      try {
        hits.push(...evalRule(area, changes, input, skipped));
      } catch (e) {
        // A row that only sets review cannot stop a merge: what cannot be judged counts as a hit, so the floor can only rise.
        hits.push({ rule: area.id, path: RULES_PATH, message: `could not be judged (${(e as Error).message}): counts as a hit for review ${area.review}`, decision: "auto", proofs: [], review: area.review! });
      }
  }
  if (gated && closure?.skipped !== undefined) skipped.push({ rule: "closure", reason: closure.skipped });

  let hit: Decision = "auto";
  for (const h of hits) if (STRICT[h.decision] > STRICT[hit]) hit = h.decision;
  const decision: Decision = failed.length || broken.length ? "owner" : hit;
  const proofs = [...new Set(hits.flatMap((h) => h.proofs))];
  const review = hits.reduce<Review | undefined>((top, h) => (h.review === "council" || (h.review && !top) ? h.review : top), undefined);
  const reasons = hits.filter((h) => h.decision !== "auto" || h.review).map((h) => ({ rule: h.rule, path: h.path, message: h.message, ...(h.review ? { review: h.review } : {}) }));
  const unchecked = gated && closure && closure.skipped === undefined ? closure.unchecked : [];
  return { decision, reasons, proofs, hit, broken, ...(review ? { review } : {}), ...(failed.length ? { failed } : {}), ...(skipped.length ? { skipped } : {}), ...(unchecked.length ? { unchecked } : {}) };
}

/** A result that says nothing was judged: the merge asks for this attempt (Q4). */
export const failedResult = (rule: string, cause: string): GateResult => ({ decision: "owner", reasons: [], proofs: [], hit: "auto", broken: [], failed: [{ rule, cause }] });

/** A result that says the base itself is defective (a blueprint not found or invalid): nothing was judged, and no PR is a hit until it is fixed. */
export const brokenResult = (file: string, message: string): GateResult => ({ decision: "owner", reasons: [], proofs: [], hit: "auto", broken: [{ file, message }] });

// ---------------------------------------------------------------------------------------------------------------------
// Reading JavaScript and TypeScript text: enough of a lexer to find calls and imports without being fooled by comments or strings

/** The filler `lex` puts inside strings, templates and regex literals in `masked`: not whitespace, not a word character. */
const FILL = "\u0001";

/**
 * `code` is the source with comments blanked; `masked` is `code` with the inside of every string, template text and regex
 * literal also blanked (to FILL), so a call or an import found in `masked` is real code, and its string arguments are still
 * readable in `code` at the same offsets. A heuristic lexer, not a parser: a `/` starts a regex after an operator or keyword.
 */
export function lex(src: string, js = true): { code: string; masked: string } {
  let code = "";
  let masked = "";
  const emit = (c: string, m = c) => {
    code += c;
    masked += m;
  };
  const blank = (c: string) => (c === "\n" || c === "\r" ? c : " ");
  const frames: { tpl: boolean; depth: number }[] = [{ tpl: false, depth: 0 }];
  const n = src.length;
  let prev = "";
  let i = 0;
  while (i < n) {
    const f = frames[frames.length - 1]!;
    const c = src[i]!;
    if (f.tpl) {
      if (c === "\\") {
        emit(c + (src[i + 1] ?? ""), FILL + (i + 1 < n ? FILL : ""));
        i += 2;
      } else if (c === "`") {
        emit(c);
        i++;
        frames.pop();
        prev = "`";
      } else if (c === "$" && src[i + 1] === "{") {
        emit("${");
        i += 2;
        frames.push({ tpl: false, depth: 0 });
        prev = "{";
      } else {
        emit(c, FILL);
        i++;
      }
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") emit(" ", " "), i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      for (const stop = end === -1 ? n : end + 2; i < stop; i++) emit(blank(src[i]!));
      continue;
    }
    if (c === '"' || c === "'") {
      emit(c);
      i++;
      while (i < n && src[i] !== c && src[i] !== "\n") {
        if (src[i] === "\\" && i + 1 < n) emit(src[i]! + src[i + 1]!, FILL + FILL), (i += 2);
        else emit(src[i]!, FILL), i++;
      }
      if (src[i] === c) emit(c), i++;
      prev = c;
      continue;
    }
    if (js && c === "`") {
      emit(c);
      i++;
      frames.push({ tpl: true, depth: 0 });
      continue;
    }
    if (js && c === "/" && (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev) || /(?:^|[^\w$.])(?:return|typeof|case|yield|await|in|of|delete|void|throw|else|do)$/.test(code.slice(-12).trimEnd()))) {
      emit(c);
      i++;
      let inClass = false;
      while (i < n && src[i] !== "\n") {
        const d = src[i]!;
        if (d === "\\" && i + 1 < n && src[i + 1] !== "\n") emit(d + src[i + 1]!, FILL + FILL), (i += 2);
        else {
          if (d === "[") inClass = true;
          else if (d === "]") inClass = false;
          else if (d === "/" && !inClass) break;
          emit(d, FILL);
          i++;
        }
      }
      if (src[i] === "/") emit("/"), i++;
      prev = ")";
      continue;
    }
    if (c === "{") f.depth++;
    else if (c === "}") {
      if (f.depth === 0 && frames.length > 1) {
        frames.pop();
        emit(c);
        i++;
        prev = "}";
        continue;
      }
      f.depth--;
    }
    emit(c);
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return { code, masked };
}

/** The index of the `)` closing the `(` at `open` in lexed (masked) text, or -1. */
function matchParen(masked: string, open: number): number {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === "(") depth++;
    else if (masked[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

/** The index of the backtick closing the template that opens at `open` in lexed text (a `${...}` may hold a template of its own), or -1. */
function matchTemplate(masked: string, open: number): number {
  for (let i = open + 1; i < masked.length; i++) {
    const c = masked[i]!;
    if (c === "`") return i;
    if (c === "$" && masked[i + 1] === "{") {
      let depth = 0;
      for (i++; i < masked.length; i++) {
        const d = masked[i]!;
        if (d === "`") {
          i = matchTemplate(masked, i);
          if (i === -1) return -1;
        } else if (d === "{") depth++;
        else if (d === "}" && --depth === 0) break;
      }
    }
  }
  return -1;
}

/** Source text with whitespace between non-word characters dropped and other runs made one space, so a reflow is not a change. Strings are kept as written. */
function normalized(code: string, masked: string): string {
  let out = "";
  let gap = false;
  for (let i = 0; i < code.length; i++) {
    if (/\s/.test(masked[i]!)) {
      gap = true;
      continue;
    }
    const c = code[i]!;
    if (gap && /[\w$]$/.test(out) && /^[\w$]/.test(c)) out += " ";
    gap = false;
    out += c;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// The tests kind

type Decl = { kind: "test" | "describe"; name: string | null; path: string[]; active: boolean; only: boolean; body: string };
/** Modifiers that curry the call: `test.each(cases)(name, fn)`, `test.skipIf(cond)(name, fn)`. */
const CURRIED = new Set(["each", "for", "skipIf", "runIf", "if"]);
/** The only modifiers under which a test still runs: anything else (skip, todo, only, failing, if, skipIf, runIf, a name this code does not know) makes it inactive. */
const ACTIVE_MODS = new Set(["each", "for", "concurrent", "serial"]);

/**
 * The test and describe calls in a test file: `test`, `it`, `describe` and the `wrappers` (any call to a wrapper counts as a
 * test), with the first string argument as the name, the describe names around it, whether it is active, whether it is
 * `.only` and its normalized body. A call is active only when it runs: its modifiers are `ACTIVE_MODS`, it sits at the module
 * top level or directly in the callback of a describe or wrapper (not in an if, a loop, another function or another test),
 * and the same holds for every call around it. `brackets` is true when a test name is read through `[...]`, which is unreadable.
 */
function declarations(text: string, wrappers: string[]): { decls: Decl[]; brackets: boolean } {
  const { code, masked } = lex(text);
  const wrapperNames = wrappers.filter((w) => /^[A-Za-z_$][\w$]*$/.test(w));
  const names = ["test", "it", "describe", ...wrapperNames].map((w) => w.replace(/\$/g, "\\$"));
  const re = new RegExp(`(?<![\\w$.])(${names.join("|")})((?:\\s*\\.\\s*[A-Za-z_$][\\w$]*)*)(?![\\w$])`, "g");
  type Raw = Decl & { start: number; open: number; end: number; container: boolean };
  const raw: Raw[] = [];
  let brackets = false;
  for (const m of masked.matchAll(re)) {
    let at = m.index + m[0].length;
    while (/\s/.test(masked[at] ?? "")) at++;
    if (masked[at] === "[") brackets = true;
    const mods = m[2]!.split(".").map((x) => x.trim()).filter(Boolean);
    const curried = mods.some((x) => CURRIED.has(x));
    let open = at;
    let close = -1;
    if (masked[at] === "`" && curried) {
      // test.each`table`(name, fn): the template is the first call
      close = matchTemplate(masked, at);
    } else {
      if (masked[at] !== "(") continue;
      close = matchParen(masked, open);
    }
    if (curried) {
      let j = close + 1;
      while (/\s/.test(masked[j] ?? "")) j++;
      if (close === -1 || masked[j] !== "(") continue;
      open = j;
      close = matchParen(masked, j);
    } else if (masked[at] !== "(") continue;
    if (close === -1) close = masked.length;
    const lit = /^\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/s.exec(code.slice(open + 1, close));
    const name = lit && !(lit[1] === "`" && lit[2]!.includes("${")) ? lit[2]! : null;
    const container = m[1] === "describe" || wrapperNames.includes(m[1]!);
    raw.push({ kind: m[1] === "describe" ? "describe" : "test", name, path: [], active: mods.every((x) => ACTIVE_MODS.has(x)), only: mods.includes("only"), body: normalized(code.slice(open + 1, close), masked.slice(open + 1, close)), start: m.index, open, end: close, container });
  }
  // The brackets still open at the start of each call, to tell a call in a callback body from one in an if or a nested function.
  const stacks = new Map<number, { ch: string; pos: number }[]>();
  const starts = new Set(raw.map((d) => d.start));
  const stack: { ch: string; pos: number }[] = [];
  for (let i = 0; i < masked.length; i++) {
    if (starts.has(i)) stacks.set(i, stack.slice());
    const c = masked[i]!;
    if (c === "(" || c === "[" || c === "{") stack.push({ ch: c, pos: i });
    else if (c === ")" || c === "]" || c === "}") stack.pop();
  }
  /** True when a statement starts at `pos`: after `;`, `{` or `}`, or on a new line that does not continue an expression (no semicolons needed, and not the body of an if or else). */
  const statementStart = (pos: number): boolean => {
    const before = masked.slice(0, pos);
    const head = before.trimEnd();
    if (!head || /[;{}]$/.test(head)) return true;
    if (!before.slice(head.length).includes("\n") || /[=+\-*/%&|^!<>?:,.([~]$/.test(head) || /\b(?:else|do|return|typeof|await|yield|new|in|of|case|delete|void|throw)$/.test(head)) return false;
    if (head.endsWith(")")) {
      let depth = 0;
      for (let i = head.length - 1; i >= 0; i--) {
        if (head[i] === ")") depth++;
        else if (head[i] === "(" && --depth === 0) return !/\b(?:if|for|while|with|switch|catch)\s*$/.test(head.slice(0, i));
      }
    }
    return true;
  };
  /** True when the `{` at `brace` opens the body of a function (an arrow or a function expression), not an if, a loop or an object. */
  const functionBody = (brace: number): boolean => {
    const head = masked.slice(0, brace).trimEnd();
    if (head.endsWith("=>")) return true;
    if (!head.endsWith(")")) return false;
    let depth = 0;
    for (let i = head.length - 1; i >= 0; i--) {
      if (head[i] === ")") depth++;
      else if (head[i] === "(" && --depth === 0) return /\bfunction\b\s*\*?\s*[\w$]*\s*$/.test(head.slice(0, i));
    }
    return false;
  };
  /** True when the text before `at` ends with the head of a `for` loop, so a `{` or a statement there is the loop's body. */
  const afterFor = (at: number): boolean => {
    const head = masked.slice(0, at).trimEnd();
    if (!head.endsWith(")")) return false;
    let depth = 0;
    for (let i = head.length - 1; i >= 0; i--) {
      if (head[i] === ")") depth++;
      else if (head[i] === "(" && --depth === 0) return /\bfor\s*(?:await\s*)?$/.test(head.slice(0, i));
    }
    return false;
  };
  const loopBody = afterFor;
  const loopCall = (paren: number): boolean => /\.\s*(?:forEach|map|flatMap)\s*$/.test(masked.slice(0, paren).trimEnd());
  /**
   * True when the brackets open between a callback body (or the module top level) and a call at `pos` are only loop bodies, so
   * the call runs once, statically: a `for` body, or the callback of a `forEach`, `map` or `flatMap`. `parent` says the call sits in a describe or wrapper.
   */
  const placedIn = (frames: { ch: string; pos: number }[], pos: number, parent: boolean): boolean => {
    let k = 0;
    if (parent) {
      if (!frames.length) return /=>\s*$/.test(masked.slice(0, pos));
      if (!(frames[0]!.ch === "{" && functionBody(frames[0]!.pos))) return false;
      k = 1;
    }
    for (; k < frames.length; k++) {
      const f = frames[k]!;
      if (f.ch === "{" && loopBody(f.pos)) continue;
      if (f.ch === "(" && loopCall(f.pos)) {
        const next = frames[k + 1];
        if (next && next.ch === "{" && functionBody(next.pos)) {
          k++;
          continue;
        }
        return k === frames.length - 1 && /=>\s*$/.test(masked.slice(0, pos));
      }
      return false;
    }
    return afterFor(pos) || statementStart(pos);
  };
  raw.sort((a, b) => a.start - b.start);
  for (const d of raw) {
    const around = raw.filter((a) => a !== d && a.start < d.start && a.end >= d.end);
    const parent = around[around.length - 1];
    d.path = around.map((a) => a.name ?? "").filter(Boolean);
    const open = stacks.get(d.start) ?? [];
    let placed: boolean;
    if (!parent) placed = placedIn(open, d.start, false);
    else {
      const i = open.findIndex((e) => e.pos === parent.open);
      placed = i !== -1 && parent.container && placedIn(open.slice(i + 1), d.start, true);
    }
    d.active = d.active && placed && (parent?.active ?? true);
  }
  return { decls: raw, brackets };
}

/** Why the head's tests are weaker than the base's for this spec, or null. */
function testsProblem(spec: TestSpec, base: Decl[], head: Decl[], file: string): string | null {
  const named = (d: Decl): boolean => {
    const own = [d.name, [...d.path, d.name ?? ""].filter(Boolean).join(" ")];
    return own.some((c) => c !== null && (spec.match === "suffix" ? c.endsWith(spec.name) : c === spec.name));
  };
  const pick = (ds: Decl[]) => ds.filter((d) => d.active && (spec.name === "*" ? d.kind === "test" : named(d)));
  const before = pick(base);
  const after = pick(head);
  if (before.length > after.length) return spec.name === "*" ? `test count dropped from ${before.length} to ${after.length} in ${file}` : `test ${q(spec.name)} is missing from ${file} (removed, renamed or skipped)`;
  if (spec.body_locked) {
    const left = new Map<string, number>();
    for (const d of after) left.set(`${d.name}\0${d.body}`, (left.get(`${d.name}\0${d.body}`) ?? 0) + 1);
    for (const d of before) {
      const key = `${d.name}\0${d.body}`;
      if (!(left.get(key) ?? 0)) return `body of test ${q(d.name ?? spec.name)} changed in ${file}`;
      left.set(key, left.get(key)! - 1);
    }
  }
  return null;
}

function evalTests(rule: Area, changes: Change[], input: GateInput, hit: (path: string, message: string) => Hit): Hit[] {
  const out: Hit[] = [];
  const said = new Set<string>();
  const once = (path: string, message: string) => {
    if (!said.has(`${path}\0${message}`)) out.push(hit(path, message));
    said.add(`${path}\0${message}`);
  };
  for (const spec of rule.tests!) {
    const match = pathMatcher(spec.file);
    if (!match) throw new Error(`tests file ${spec.file} is not a usable path`);
    for (const c of changes.filter((x) => match(x.path))) {
      if (c.special && c.status !== "removed") {
        out.push(hit(c.path, SYMLINK_MESSAGE));
        continue;
      }
      const base = c.status === "added" ? null : input.text(c.path, "base");
      const head = c.status === "removed" ? null : input.text(c.path, "head");
      const before = base === null ? { decls: [] as Decl[], brackets: false } : declarations(base, rule.wrappers);
      const after = head === null ? { decls: [] as Decl[], brackets: false } : declarations(head, rule.wrappers);
      const problem = testsProblem(spec, before.decls, after.decls, c.path);
      if (problem) out.push(hit(c.path, problem));
      // `.only` makes bun skip every test that is not focused, so one added anywhere in the file weakens all of them.
      if (after.decls.filter((d) => d.only).length > before.decls.filter((d) => d.only).length) once(c.path, `test.only disables the other tests in ${c.path}`);
      if (after.brackets && !before.brackets) once(c.path, `a test is reached through brackets in ${c.path}, which cannot be read`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// The command kind: one plain command, run without a shell, with {base} and {head} as checked full shas

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A command as an argv. Quotes group words; shell syntax and an environment prefix are refused, since no shell will run it. */
export function commandArgv(command: string): string[] {
  const shell = (what: string) => new Error(`the command uses ${what}; a command rule is one plain command run without a shell`);
  const out: string[] = [];
  let cur = "";
  let has = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "'") {
      const j = command.indexOf("'", i + 1);
      if (j === -1) throw new Error("the command has an unterminated quote");
      cur += command.slice(i + 1, j);
      has = true;
      i = j;
    } else if (c === '"') {
      has = true;
      for (i++; i < command.length && command[i] !== '"'; i++) {
        if (command[i] === "\\" && /["\\]/.test(command[i + 1] ?? "")) i++;
        cur += command[i];
      }
      if (command[i] !== '"') throw new Error("the command has an unterminated quote");
    } else if (c === "\n" || c === "\r") throw shell("a newline");
    else if (/\s/.test(c)) {
      if (has) out.push(cur);
      cur = "";
      has = false;
    } else if ("|&;<>()$`\\".includes(c)) throw shell(`shell syntax (${JSON.stringify(c)})`);
    else {
      cur += c;
      has = true;
    }
  }
  if (has) out.push(cur);
  if (!out.length) throw new Error("the command is empty");
  if (/^[A-Za-z_]\w*=/.test(out[0]!)) throw shell("an environment assignment");
  return out;
}

/** The argv of a command with `{base}` and `{head}` replaced, after both pass a full-sha check. Nothing else is ever substituted. */
export function substituteCommand(command: string, base: string, head: string): string[] {
  if (!FULL_SHA.test(base) || !FULL_SHA.test(head)) throw new Error("{base} and {head} must be full shas, and they are not");
  return commandArgv(command).map((a) => a.replaceAll("{base}", base).replaceAll("{head}", head));
}

function parseHits(out: string): CommandHit[] {
  let j: unknown;
  try {
    j = JSON.parse(out);
  } catch {
    throw new Error("the command did not print one JSON object");
  }
  if (!isObj(j) || !Array.isArray(j.hits) || !j.hits.every((h) => isObj(h) && typeof h.path === "string" && typeof h.message === "string")) throw new Error('the command must print {"hits":[{"path","message"}]}');
  return (j.hits as CommandHit[]).map((h) => ({ path: h.path, message: h.message }));
}

// ---------------------------------------------------------------------------------------------------------------------
// The closure check: every file a command rule or a proof runs, imports, spawns or reads must be the owner's. It fails
// closed: whatever the trace cannot follow with certainty is a violation, never silently clean.

/** What Bun tries on a path with no extension, in its order (probed against bun: tsx, jsx, mts, ts, mjs, js, cts, cjs, then json). */
const RESOLVE_EXTS = [".tsx", ".jsx", ".mts", ".ts", ".mjs", ".js", ".cts", ".cjs", ".json"];
const JS_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const SCRIPT_EXTS = new Set([".sh", ".bash", ".zsh", ".fish", ".ksh", ".py", ".rb", ".pl", ".php", ".ps1", ".lua"]);
/** Files a runtime reads as data and never runs: an unscanned file of another kind (a symlink, a package, a binary, a file with no extension) is never env-clean. */
const DATA_EXTS = new Set([".json", ".jsonc", ".json5", ".toml", ".yaml", ".yml", ".md", ".txt", ".sql", ".csv", ".tsv", ".lock", ".html", ".css", ".svg", ".xml", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico"]);
/** The shell keywords and builtins that start a command able to set a variable (`for X in .`, `read X`, `export`, `eval`, `printf -v`) or to leave the folder: in a `runs: head` proof's closure any of them takes the form away. */
const SHELL_STATE = new Set(["for", "while", "until", "select", "case", "read", "export", "declare", "typeset", "local", "readonly", "eval", "source", ".", "set", "unset", "let", "printf", "getopts", "mapfile", "readarray", "exec", "command", "builtin", "trap", "alias", "function", "coproc", "cd", "pushd", "popd", "shopt", "enable"]);
/** Files Bun, npm or Node read on their own from the directory they run in, that can change a spawn's environment, options or code: `.env`, `.env.*`, `bunfig.toml`, `.bunfig.toml` and `.npmrc`. */
const RUNTIME_CONFIG = (name: string) => name === ".env" || name.startsWith(".env.") || name === "bunfig.toml" || name === ".bunfig.toml" || name === ".npmrc";
/** Does shell text name `FLOW_PROOF_HEAD_DIR` other than as the plain expansion `$FLOW_PROOF_HEAD_DIR` or `${FLOW_PROOF_HEAD_DIR}`? Then it may set it, in a spelling nobody listed (a named-fd redirect, `printf -v`, `+=`, `${X:=}`). */
function namesHeadDirOtherThanRead(text: string): boolean {
  for (const m of text.matchAll(/FLOW_PROOF_HEAD_DIR/g)) {
    const before = text.slice(Math.max(0, m.index - 2), m.index);
    const after = text[m.index + m[0].length] ?? "";
    if (before.endsWith("$") && !/\w/.test(after)) continue;
    if (before === "${" && after === "}") continue;
    return true;
  }
  return false;
}
/** A read of the variable in JavaScript: `process.env.FLOW_PROOF_HEAD_DIR`, `process.env?.…`, `process.env["…"]` (also `Bun.env`). */
const JS_HEAD_READ = /(?:process|Bun)\s*\.\s*env\s*(?:(?:\?\.|\.)\s*FLOW_PROOF_HEAD_DIR|(?:\?\.)?\s*\[\s*(["'])FLOW_PROOF_HEAD_DIR\1\s*\])/g;
const PLAIN_RUNNERS = new Set(["bun", "bunx", "node", "deno", "tsx", "npm", "npx", "pnpm", "yarn"]);
/** A root command that is one plain runner of a file: `bun|node|deno|tsx [run] <file> [args]`, every word of plain characters, no shell syntax, no flag before the file. */
const PLAIN_ROOT = /^(?:bun|node|deno|tsx)(?: +run)? +[^\s'"`$&|;<>()\\*?!{}#~=-][^\s'"`$&|;<>()\\*?!{}#]*(?: +[^\s'"`$&|;<>()\\*?!{}#=][^\s'"`$&|;<>()\\*?!{}#]*)*$/;
/** The TypeScript twins Bun tries, in order, when a JavaScript path does not exist. */
const SWAPS: Record<string, string[]> = { ".js": [".ts", ".tsx", ".mts"], ".jsx": [".ts", ".tsx", ".mts"], ".mjs": [".mts"], ".cjs": [".cts"] };
const SKIP_DIRS = new Set(["node_modules", ".git"]);
const MAX_TRACED = 2000;
const MAX_DIR_FILES = 500;
const MAX_SCAN_BYTES = 2_000_000;
const BUN_BUILTINS = new Set(["install", "i", "add", "a", "remove", "rm", "update", "test", "build", "x", "pm", "init", "create", "upgrade", "link", "unlink", "outdated", "audit", "publish", "run", "repl", "exec"]);
const CLOSURE_MS = 20_000;
const PROBE_NAME = "__owner_gate_new_file__";

/**
 * Every path Bun may load for the import path `path` (no package, already repo-relative), in the order it tries them: the
 * path, its TypeScript twins when it has a JavaScript extension (every other twin follows, so the list is a superset),
 * each extension appended, then the directory's index files. A file added at any of them could replace the one the gate loads.
 */
export function resolutionCandidates(path: string): string[] {
  const out = [path];
  const ext = extname(path);
  if (ext in SWAPS) {
    const stem = path.slice(0, -ext.length);
    out.push(...SWAPS[ext]!.map((e) => stem + e), ...RESOLVE_EXTS.map((e) => stem + e));
  }
  out.push(...RESOLVE_EXTS.map((e) => path + e), ...RESOLVE_EXTS.map((e) => `${path}/index${e}`));
  return [...new Set(out)];
}

/** Commands that run another command: the trace reads the command after them. */
const WRAPPERS = new Set(["env", "time", "nohup", "exec", "command", "nice", "sudo", "stdbuf", "timeout"]);
/** Command words that change where, or what, later commands run, in ways the trace cannot follow. */
const UNFOLLOWABLE: Record<string, string> = {
  cd: "cd changes the directory the later commands run in",
  pushd: "pushd changes the directory the later commands run in",
  popd: "popd changes the directory the later commands run in",
  chdir: "chdir changes the directory the later commands run in",
  eval: "eval runs code the trace cannot read",
  xargs: "xargs runs a command the trace cannot read",
  trap: "trap runs code the trace cannot read",
  ...Object.fromEntries([
    ...["make", "gmake", "just", "task", "rake", "gradle", "gradlew", "mvn", "ant", "cmake", "ninja", "bazel", "nx", "turbo", "lerna"].map((b) => [b, `${b} runs recipes defined in repo files the trace cannot read`]),
    ...["docker", "docker-compose", "podman"].map((b) => [b, `${b} runs images and compose files the trace cannot read`]),
  ]),
};
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish"]);
const JS_RUNTIMES = new Set(["node", "nodejs", "bun", "deno", "tsx", "ts-node"]);
const OTHER_INTERPRETERS: Record<string, RegExp> = { python: /^-[A-Za-z]*c/, python3: /^-[A-Za-z]*c/, ruby: /^-[A-Za-z]*e/, perl: /^-[A-Za-z]*[eE]/, php: /^-[A-Za-z]*r/, lua: /^-e/ };
const INLINE_JS = /^(?:-e|-p|-pe|-ep|--eval|--print)(?:=|$)/;
const PM_CONTEXT = /^(?:--cwd|--prefix|--filter|--workspace|--workspaces|--dir|-C|-w|-ws|-F)(?:=|$)/;

/** A word the command cannot know: `lit` is its text up to the first computed character, to look for a directory a `gate_files` glob covers. */
type Dynamic = { why: string; lit?: string };
/**
 * What one command (as a list of words) runs: package scripts to follow, shell strings to read, why it cannot be followed
 * (`dynamic`), words that may name repo files, entry files the runtime resolves the way an import is (`bun s/gate` loads
 * `s/gate.ts`), and the paths given to `bun test` (null when it is not `bun test`, empty when it names none).
 */
type Facts = { scripts: string[]; shells: string[]; dynamic: Dynamic[]; paths: string[]; entries: string[]; tests: string[] | null };
const SHELL_KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "esac", "time"]);
/** Flags of `bun test` that take a value in the next word. */
const BUN_TEST_VALUE_FLAGS = new Set(["--timeout", "--preload", "-r", "--test-name-pattern", "-t", "--rerun-each", "--reporter", "--reporter-outfile", "--coverage-reporter", "--coverage-dir", "--max-concurrency", "--seed", "--bail"]);
const isHeadWord = (w: string) => w.includes("\u0002") || /FLOW_PROOF_(?:HEAD_DIR|HEAD_SHA|BASE_SHA)/.test(w);
/** A word the code computes, or a shell would expand or glob. */
const isDynamicWord = (w: string) => !isHeadWord(w) && (w.includes("\u0000") || /[$`*?{]|\[.*\]|^~/.test(w));
const staticPrefix = (w: string) => w.slice(0, w.search(/[\u0000$`*?{[~]/) === -1 ? w.length : w.search(/[\u0000$`*?{[~]/));
const showWord = (w: string) => w.replaceAll("\u0000", "${…}").replaceAll("\u0002", "<head>");

function analyzeCommand(input: string[], isScript: (name: string) => boolean): Facts {
  const f: Facts = { scripts: [], shells: [], dynamic: [], paths: [], entries: [], tests: null };
  let words = input;
  for (;;) {
    // `time` is a keyword for the I11 check but stays a wrapper here, so it keeps its flags (`time -p`)
    while (words.length && ((SHELL_KEYWORDS.has(words[0]!) && words[0] !== "time") || /^[A-Za-z_]\w*=/.test(words[0]!))) words = words.slice(1);
    if (!words.length || !WRAPPERS.has(basename(words[0]!))) break;
    const wrapper = basename(words[0]!);
    words = words.slice(1);
    while (words.length && (words[0]!.startsWith("-") || /^[A-Za-z_]\w*=/.test(words[0]!))) {
      const flag = words[0]!;
      if (wrapper === "env" && /^-[A-Za-z]*S|^--split-string/.test(flag)) {
        // env -S 'cmd args' runs the string as a command line
        const attached = /^-[A-Za-z]*S(.+)$|^--split-string=(.+)$/.exec(flag);
        const text = attached ? (attached[1] ?? attached[2]!) : words[1];
        if (text !== undefined) f.shells.push(text);
        else f.dynamic.push({ why: "env -S has no command string" });
        return f;
      }
      words = words.slice(1);
    }
    if (wrapper === "timeout") words = words.slice(1);
  }
  if (!words.length) return f;
  const first = words[0]!;
  const prog = basename(first);
  const args = words.slice(1);
  if (isHeadWord(first)) return f;
  if (/[$`]/.test(first) || first.includes(MARK)) f.dynamic.push({ why: `the command word ${JSON.stringify(showWord(first))} is computed` });
  else if (UNFOLLOWABLE[prog]) f.dynamic.push({ why: UNFOLLOWABLE[prog]! });
  const beforeScript = (): string[] => {
    // the script is the first argument that looks like one and is not the value of a flag that loads a module
    const end = args.findIndex((a, i) => /\.(?:[cm]?[jt]sx?)$/.test(a) && !(i > 0 && /^(?:-r|--require|--import|--preload|--loader|--experimental-loader)$/.test(args[i - 1]!)));
    return end === -1 ? args : args.slice(0, end);
  };
  if (SHELLS.has(prog)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a)) {
        if (args[i + 1] === undefined) f.dynamic.push({ why: `${prog} ${a} has no command string` });
        else f.shells.push(args[i + 1]!);
        break;
      }
      if (!a.startsWith("-")) break;
    }
  } else if (JS_RUNTIMES.has(prog)) {
    const inline = beforeScript().find((a) => INLINE_JS.test(a));
    if (inline !== undefined) f.dynamic.push({ why: `${prog} ${inline} runs code given inline, which the trace cannot read` });
    if (prog === "deno" && args[0] === "eval") f.dynamic.push({ why: "deno eval runs code given inline, which the trace cannot read" });
    const entry = args.filter((a) => !a.startsWith("-"))[prog === "deno" && args[0] === "run" ? 1 : 0];
    if (prog !== "bun" && entry !== undefined && !isHeadWord(entry)) {
      if (isDynamicWord(entry)) f.dynamic.push({ why: `the entry ${JSON.stringify(showWord(entry))} is computed, or expanded or globbed by a shell`, lit: staticPrefix(entry) });
      else if (/[/.]/.test(entry)) f.entries.push(entry);
    }
  } else if (OTHER_INTERPRETERS[prog]) {
    const flag = beforeScript().find((a) => OTHER_INTERPRETERS[prog]!.test(a));
    if (flag !== undefined) f.dynamic.push({ why: `${prog} ${flag} runs code given inline, which the trace cannot read` });
  }
  const flagged = new Set<string>(f.dynamic.map((d) => d.lit ?? ""));
  if (["bun", "npm", "pnpm", "yarn"].includes(prog)) {
    const context = args.find((a) => PM_CONTEXT.test(a));
    if (context !== undefined) f.dynamic.push({ why: `${prog} ${context} changes where the script runs` });
    const sub = args.find((a) => !a.startsWith("-"));
    const afterSub = args.slice(args.indexOf(sub ?? "") + 1).find((a) => !a.startsWith("-"));
    const queue = (name: string) => {
      if (isHeadWord(name)) return;
      if (isDynamicWord(name)) f.dynamic.push({ why: `the script name ${JSON.stringify(showWord(name))} is computed` });
      else f.scripts.push(name);
    };
    if (sub === "run" || sub === "run-script") {
      if (afterSub !== undefined) queue(afterSub);
    } else if (prog === "bun" && sub === "test") {
      const rest = args.slice(args.indexOf("test") + 1);
      f.tests = [];
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i]!;
        if (a.startsWith("-")) i += !a.includes("=") && BUN_TEST_VALUE_FLAGS.has(a) ? 1 : 0;
        else if (isDynamicWord(a)) f.dynamic.push({ why: `the bun test path ${JSON.stringify(showWord(a))} is computed, or expanded or globbed by a shell`, lit: staticPrefix(a) });
        else if (!isHeadWord(a)) f.tests.push(a);
      }
    } else if (sub !== undefined && prog !== "bun" && ["test", "start", "stop", "restart"].includes(sub)) queue(sub);
    else if (sub !== undefined && prog !== "npm" && !(prog === "bun" && BUN_BUILTINS.has(sub)) && isScript(sub)) queue(sub);
    else if (sub !== undefined && prog === "bun" && !BUN_BUILTINS.has(sub) && !isHeadWord(sub)) {
      if (isDynamicWord(sub)) f.dynamic.push({ why: `the entry ${JSON.stringify(showWord(sub))} is computed, or expanded or globbed by a shell`, lit: staticPrefix(sub) });
      else f.entries.push(sub);
    }
  }
  for (const w of words) {
    const value = w.startsWith("-") ? (w.includes("=") ? w.slice(w.indexOf("=") + 1) : "") : w;
    if (!value || isHeadWord(value) || flagged.has(staticPrefix(value))) continue;
    // a path with a computed tail (`psql -f scripts/${n}.sql`) names the directory it is under
    if (value.includes(MARK) && staticPrefix(value).includes("/")) f.dynamic.push({ why: `the path ${JSON.stringify(showWord(value))} is computed`, lit: staticPrefix(value) });
    else if (!/[{}]/.test(value) && !value.includes(MARK)) f.paths.push(value);
  }
  return f;
}

/** A command line as lists of words, split at `&&`, `||`, `;`, `|`, backticks, parentheses and newlines; a `#` comment is dropped. Lenient: this reads commands, it never runs them. */
function simpleCommands(cmd: string): string[][] {
  const cmds: string[][] = [];
  let words: string[] = [];
  let cur = "";
  let has = false;
  let quote: string | null = null;
  const word = () => {
    if (has) words.push(cur);
    cur = "";
    has = false;
  };
  const end = () => {
    word();
    if (words.length) cmds.push(words);
    words = [];
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (c === "#" && !has) {
      while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++;
    } else if (c === "$" && cmd[i + 1] === "(") {
      end(); // $( starts a command substitution: the command inside is read on its own
    } else if (c === "\n" || ";&|()`".includes(c)) end();
    else if (/\s/.test(c)) word();
    else {
      cur += c;
      has = true;
    }
  }
  end();
  return cmds;
}

/** The repo as the trace sees it: repo-relative paths, files and directories, and text that never leaves the repository. */
type RepoView = {
  root: string;
  rel(p: string): string | null;
  lstat(r: string): Stats | null;
  isFile(r: string): boolean;
  isDir(r: string): boolean;
  readText(r: string): string;
  readJson(r: string, jsonc?: boolean): Record<string, unknown>;
};

function repoView(repoDir: string): RepoView {
  const root = resolve(repoDir);
  const realRoot = realpathSync(root);
  const json = new Map<string, unknown>();
  const view: RepoView = {
    root,
    rel(p) {
      const r = relative(root, resolve(root, p));
      return !r || r.startsWith("..") || isAbsolute(r) ? null : r;
    },
    lstat(r) {
      try {
        return lstatSync(join(root, r));
      } catch {
        return null;
      }
    },
    isFile(r) {
      const st = view.lstat(r);
      return !!st && (st.isFile() || st.isSymbolicLink());
    },
    isDir(r) {
      return !!view.lstat(r)?.isDirectory();
    },
    readText(r) {
      const real = realpathSync(join(root, r));
      if (real !== realRoot && !real.startsWith(`${realRoot}/`)) throw new Error(`${r} resolves outside the repository`);
      return readFileSync(real, "utf8");
    },
    readJson(r, jsonc = false) {
      if (!json.has(r)) {
        const text = view.readText(r);
        let v: unknown;
        try {
          v = JSON.parse(jsonc ? lex(text, false).code.replace(/,(\s*[}\]])/g, "$1") : text);
        } catch (e) {
          throw new Error(`${r} is not valid JSON: ${(e as Error).message}`);
        }
        json.set(r, isObj(v) ? v : {});
      }
      return json.get(r) as Record<string, unknown>;
    },
  };
  return view;
}

type TsConfig = { baseUrl?: string; paths?: Record<string, string[]>; pathsDir: string };
/** What an import specifier names: the files it loads now, the files it could load if one were added (`candidates`), or that it is external (a package or builtin, not followed) or unresolved. */
type Resolved = { kind: "files" | "external" | "unresolved"; files: string[]; candidates: string[] };

const dirOf = (r: string) => (dirname(r) === "." ? "" : dirname(r));
const leaves = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(leaves) : isObj(v) ? Object.values(v).flatMap(leaves) : []);
const patternCapture = (pattern: string, spec: string): string | null => {
  const star = pattern.indexOf("*");
  if (star === -1) return pattern === spec ? "" : null;
  const pre = pattern.slice(0, star);
  const post = pattern.slice(star + 1);
  return spec.length >= pre.length + post.length && spec.startsWith(pre) && spec.endsWith(post) ? spec.slice(pre.length, spec.length - post.length) : null;
};

/**
 * Import resolution the way Bun does it: relative paths, tsconfig and jsconfig `paths`, `baseUrl` and `extends`, package.json
 * `imports`, workspace packages. An internal seam of the closure trace; `onExtends` hears each tsconfig an `extends` reads.
 */
function makeResolver(view: RepoView, onExtends: (file: string) => void) {
  const { rel, isFile, isDir, readJson } = view;
  const configs = new Map<string, TsConfig>();
  let workspaces: { name: string; dir: string }[] | undefined;

  /** The `main` and `module` targets of the package.json in directory `c`, as repo paths. */
  const mainsOf = (c: string): string[] => {
    if (!isFile(`${c}/package.json`)) return [];
    const j = readJson(`${c}/package.json`);
    return [j.module, j.main].filter((m): m is string => typeof m === "string").flatMap((m) => rel(join(c, m)) ?? []);
  };
  /** Every file a path could load: the whole candidate list, and the candidates of the directory's own main. */
  const candidatesFor = (c: string): string[] => (c ? [...resolutionCandidates(c), ...mainsOf(c).flatMap(resolutionCandidates)] : []);

  /** Bun's lookup for an import path with no package: the first candidate that is a file, with a directory's package.json main before its index. */
  const tryFile = (c: string, depth = 0): string | null => {
    if (!c) return null;
    const all = resolutionCandidates(c);
    const firstIndex = all.findIndex((x) => x.startsWith(`${c}/index.`));
    for (const x of all.slice(0, firstIndex)) if (isFile(x)) return x;
    if (depth < 3 && isDir(c)) for (const m of mainsOf(c)) {
      const f = tryFile(m, depth + 1);
      if (f) return f;
    }
    for (const x of all.slice(firstIndex)) if (isFile(x)) return x;
    return null;
  };
  const nearest = (from: string, names: string[]): string | null => {
    for (let d = from; ; d = dirOf(d)) {
      for (const n of names) if (isFile(join(d, n))) return join(d, n);
      if (!d) return null;
    }
  };
  const loadTs = (cfg: string, depth = 0): TsConfig => {
    const cached = configs.get(cfg);
    if (cached) return cached;
    if (depth > 10) throw new Error(`the extends chain of ${cfg} is too deep`);
    const j = readJson(cfg, true);
    const dir = dirOf(cfg);
    let out: TsConfig = { pathsDir: dir };
    const ext = j.extends;
    for (const e of (Array.isArray(ext) ? ext : [ext]).filter((x): x is string => typeof x === "string" && x.startsWith("."))) {
      const target = tryFile(rel(join(dir, e)) ?? "");
      if (target) {
        onExtends(target);
        out = { ...loadTs(target, depth + 1) };
      }
    }
    const co = isObj(j.compilerOptions) ? j.compilerOptions : {};
    if (typeof co.baseUrl === "string") out.baseUrl = rel(join(dir, co.baseUrl)) ?? "";
    if (isObj(co.paths)) {
      out.paths = Object.fromEntries(Object.entries(co.paths).map(([k, v]) => [k, Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : []]));
      out.pathsDir = dir;
    }
    configs.set(cfg, out);
    return out;
  };

  const workspaceList = () =>
    (workspaces ??= (() => {
      if (!isFile("package.json")) return [];
      const w = readJson("package.json").workspaces;
      const globs = Array.isArray(w) ? w : isObj(w) && Array.isArray(w.packages) ? w.packages : [];
      const out: { name: string; dir: string }[] = [];
      for (const g of globs) {
        const n = typeof g === "string" && !g.startsWith("!") ? normalizePathEntry(g) : undefined;
        if (!n) continue;
        for (const f of new Bun.Glob(`${n.replace(/\/+$/, "")}/package.json`).scanSync({ cwd: view.root, onlyFiles: true })) {
          const r = rel(f);
          const name = r ? readJson(r).name : undefined;
          if (r && typeof name === "string" && out.length < 500) out.push({ name, dir: dirOf(r) });
        }
      }
      return out;
    })());
  /** A bare import that names a workspace package: its entry files, or `unresolved` when none loads. */
  const viaWorkspace = (spec: string): Resolved | null => {
    const m = /^(@[^/]+\/[^/]+|[^/@][^/]*)(?:\/(.+))?$/.exec(spec);
    const ws = m && workspaceList().find((w) => w.name === m[1]);
    if (!m || !ws) return null;
    const targets: string[] = [];
    if (m[2]) targets.push(rel(join(ws.dir, m[2])) ?? "");
    else {
      const pj = readJson(join(ws.dir, "package.json"));
      const exp = isObj(pj.exports) ? (pj.exports["."] ?? pj.exports) : pj.exports;
      for (const leaf of [...leaves(exp), ...[pj.module, pj.main].filter((x): x is string => typeof x === "string")]) targets.push(rel(join(ws.dir, leaf)) ?? "");
      targets.push(ws.dir);
    }
    const files = new Set<string>();
    for (const t of targets.filter(Boolean)) {
      const f = tryFile(t);
      if (f) files.add(f);
    }
    return { kind: files.size ? "files" : "unresolved", files: [...files], candidates: targets.flatMap(candidatesFor) };
  };

  const resolveSpec = (from: string, spec: string): Resolved => {
    const none = (kind: Resolved["kind"], candidates: string[] = []): Resolved => ({ kind, files: [], candidates });
    if (/^(?:node|bun|data|https?|file):/.test(spec)) return none("external");
    const dir = dirOf(from);
    if (spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../")) {
      const base = rel(join(dir, spec)) ?? "";
      const f = tryFile(base);
      return f ? { kind: "files", files: [f], candidates: candidatesFor(base) } : none("unresolved", candidatesFor(base));
    }
    if (spec.startsWith("/")) return none("external");
    if (spec.startsWith("#")) {
      const pkg = nearest(dir, ["package.json"]);
      const imports = pkg ? readJson(pkg).imports : undefined;
      if (!pkg || !isObj(imports)) return none("unresolved");
      const found = new Set<string>();
      const candidates: string[] = [];
      for (const [key, target] of Object.entries(imports)) {
        const cap = patternCapture(key, spec);
        if (cap === null) continue;
        for (const leaf of leaves(target).filter((l) => l.startsWith("./"))) {
          const base = rel(join(dirOf(pkg), key.includes("*") ? leaf.replace("*", cap) : leaf)) ?? "";
          candidates.push(...candidatesFor(base));
          const f = tryFile(base);
          if (f) found.add(f);
        }
      }
      return found.size ? { kind: "files", files: [...found], candidates } : none("unresolved", candidates);
    }
    const candidates: string[] = [];
    const cfgFile = nearest(dir, ["tsconfig.json", "jsconfig.json"]);
    if (cfgFile) {
      const cfg = loadTs(cfgFile);
      const base = cfg.baseUrl ?? cfg.pathsDir;
      const matches = Object.entries(cfg.paths ?? {})
        .map(([pattern, targets]) => ({ pattern, targets, cap: patternCapture(pattern, spec) }))
        .filter((m): m is { pattern: string; targets: string[]; cap: string } => m.cap !== null)
        .sort((a, b) => b.pattern.indexOf("*") - a.pattern.indexOf("*"));
      for (const m of matches) for (const t of m.targets) candidates.push(...candidatesFor(rel(join(base, m.pattern.includes("*") ? t.replace("*", m.cap) : t)) ?? ""));
      for (const m of matches)
        for (const t of m.targets) {
          const f = tryFile(rel(join(base, m.pattern.includes("*") ? t.replace("*", m.cap) : t)) ?? "");
          if (f) return { kind: "files", files: [f], candidates };
        }
      if (matches.length) return none("unresolved", candidates);
      if (cfg.baseUrl !== undefined) {
        const b = rel(join(cfg.baseUrl, spec)) ?? "";
        candidates.push(...candidatesFor(b));
        const f = tryFile(b);
        if (f) return { kind: "files", files: [f], candidates };
      }
    }
    return viaWorkspace(spec) ?? none("external", candidates);
  };
  return { resolveSpec, dirOf };
}

// Calls the trace reads: what they read, list or run.
const SPAWN_NAMES = new Set(["spawnSync", "spawn", "execFileSync", "execFile", "execSync", "exec", "fork"]);
const READ_NAMES = new Set(["readFileSync", "readFile", "createReadStream", "copyFileSync", "copyFile", "cpSync", "openSync", "open", "file", "Worker", "fetch"]);
const DIR_NAMES = new Set(["readdirSync", "readdir", "opendirSync", "opendir", "Glob", "globSync"]);
const CALL_NAMES = [...SPAWN_NAMES, ...READ_NAMES, ...DIR_NAMES, "build"];
/** The names an alias can stand for: `const run = Bun.spawnSync`, `import { readFileSync as read }`. */
const CANON = new Set([...CALL_NAMES, "$", "require", "createRequire"]);
const esc = (s: string) => s.replace(/[$]/g, "\\$");
/** A string with an escape in it may spell a path the trace would not recognise, so it counts as computed. */
const plainLiteral = (code: string, masked: string): string | null => {
  const m = new RegExp(`^([\"'\`])${FILL}*\\1$`).exec(masked.trim());
  if (!m) return null;
  const text = code.trim().slice(1, -1);
  return text.includes("\\") ? null : text;
};
type Arg = { code: string; masked: string };
/** The index of the bracket closing the one at `open` (a `(`, `[` or `{`) in lexed text, or -1. */
function matchBracket(masked: string, open: number): number {
  const o = masked[open]!;
  const c = o === "(" ? ")" : o === "[" ? "]" : "}";
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === o) depth++;
    else if (masked[i] === c && --depth === 0) return i;
  }
  return -1;
}
/** The top-level items of the call, array or object whose opening bracket is at `open`, as source text and as lexed text. */
function callArgs(code: string, masked: string, open: number): Arg[] {
  const close = matchBracket(masked, open);
  const end = close === -1 ? masked.length : close;
  const out: Arg[] = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open + 1; i < end; i++) {
    const c = masked[i]!;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) {
      out.push({ code: code.slice(start, i), masked: masked.slice(start, i) });
      start = i + 1;
    }
  }
  const last = { code: code.slice(start, end), masked: masked.slice(start, end) };
  if (last.code.trim() || out.length) out.push(last);
  return out;
}

/** Stands for a `${...}` or any other part of a string the trace cannot know. */
const MARK = "\u0000";
/** Stands for a part that is the PR's own data (`FLOW_PROOF_HEAD_DIR` and friends): never traced, never warned about. */
const HEAD = "\u0002";
/** Stands for the repository root in a path the trace worked out (`import.meta.dir`, `process.cwd()`). */
const ROOT = "\u0003";
const HEAD_NAMES = ["FLOW_PROOF_HEAD_DIR", "FLOW_PROOF_HEAD_SHA", "FLOW_PROOF_BASE_SHA"];
const HEAD_WORD = /FLOW_PROOF_(?:HEAD_DIR|HEAD_SHA|BASE_SHA)/;

type Env = { from: string; consts: Map<string, string | null>; head: RegExp };

/** Offsets of the top-level `+` operators (not `++`, `+=` or a unary plus) in lexed text. */
function plusSplits(masked: string): number[] {
  const out: number[] = [];
  let depth = 0;
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]!;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "+" && depth === 0 && masked[i + 1] !== "+" && masked[i + 1] !== "=" && masked[i - 1] !== "+" && masked.slice(0, i).trim() !== "") out.push(i);
  }
  return out;
}

/** `path.join` over text that may hold MARK, HEAD and a leading ROOT: segments are normalised, `..` never climbs out of the root. */
function joinPath(parts: string[]): string {
  const segs: string[] = [];
  let lead = "";
  parts.forEach((part, i) => {
    if (i === 0 && part.startsWith("/")) lead = "/";
    for (const seg of part.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        const last = segs[segs.length - 1];
        if (last !== undefined && last !== ".." && last !== ROOT && !last.includes(MARK)) segs.pop();
        else if (last === ROOT || lead) continue;
        else segs.push("..");
      } else segs.push(seg);
    }
  });
  const trail = parts.length && parts[parts.length - 1]!.endsWith("/") && segs.length ? "/" : "";
  return lead + segs.join("/") + trail;
}
const dirnameOf = (p: string): string => {
  const t = p.replace(/\/+$/, "");
  if (t === ROOT) return ROOT;
  if (t.includes(MARK) && !t.includes("/")) return MARK; // the folder of a path nobody knows is not `.`: a relative word would be read as the PR's own
  const i = t.lastIndexOf("/");
  return i < 0 ? "." : i === 0 ? "/" : t.slice(0, i);
};

/** The pieces of the template whose backticks are at `open` and `close`: its text and its `${...}` expressions, in order. */
function templateParts(code: string, masked: string, open: number, close: number): ({ lit: string } | { expr: string })[] {
  const out: ({ lit: string } | { expr: string })[] = [];
  let lit = "";
  for (let i = open + 1; i < close; i++) {
    if (masked[i] === "$" && masked[i + 1] === "{") {
      if (lit) out.push({ lit });
      lit = "";
      let depth = 0;
      let j = i + 1;
      for (; j < close; j++) {
        const c = masked[j]!;
        if (c === "`") {
          j = matchTemplate(masked, j);
          if (j === -1) break;
        } else if (c === "{") depth++;
        else if (c === "}" && --depth === 0) break;
      }
      out.push({ expr: code.slice(i + 2, j === -1 ? close : j) });
      i = j === -1 ? close : j;
    } else lit += code[i];
  }
  if (lit) out.push({ lit });
  return out;
}

/**
 * An expression with what only dresses it removed: outer spaces and parentheses, `await`, a trailing `as T`, `satisfies T` or
 * `!`, and (unless `strict`) a trailing `.pathname`, `.href`, `.path` or `.toString()`.
 */
function peel(lexed: { code: string; masked: string }, strict = false): { code: string; masked: string } {
  let { code, masked } = lexed;
  const cutEnd = (re: RegExp): boolean => {
    const r = re.exec(masked);
    if (!r) return false;
    code = code.slice(0, r.index);
    masked = masked.slice(0, r.index);
    return true;
  };
  for (let again = true; again; ) {
    again = false;
    const a = code.length - code.trimStart().length;
    code = code.slice(a).trimEnd();
    masked = masked.slice(a).trimEnd();
    const aw = /^await\s+/.exec(masked);
    if (aw) {
      code = code.slice(aw[0].length);
      masked = masked.slice(aw[0].length);
      again = true;
    } else if (cutEnd(/\s+(?:as|satisfies)\s+[\w$.<>[\]|&]*$/) || cutEnd(/(?<!!)!$/) || (!strict && (cutEnd(/(?<!import\s*\.\s*meta\s*)\s*\.\s*(?:pathname|href|path)$/) || cutEnd(/\s*\.\s*toString\s*\(\s*\)$/)))) again = true;
    else if (masked.startsWith("(") && matchParen(masked, 0) === masked.length - 1) {
      code = code.slice(1, -1);
      masked = masked.slice(1, -1);
      again = true;
    }
  }
  return { code, masked };
}

/**
 * A string expression as text, with MARK for each part the trace cannot know and HEAD when the expression is the PR's own
 * data. It reads literals, templates, `+`, `const` names, `join`/`resolve`/`dirname`, `import.meta.dir`, `__dirname`,
 * `process.cwd()` and `new URL(x, import.meta.url)`; a path it can fully work out starts with ROOT.
 */
function evalExpr(src: string, env: Env, depth = 0): string {
  if (depth > 12) return MARK;
  if (env.head.test(src)) return HEAD;
  const { code, masked } = peel(lex(src));
  if (!masked) return MARK;
  const plus = plusSplits(masked);
  if (plus.length) {
    const cuts = [-1, ...plus, masked.length];
    return cuts.slice(0, -1).map((c, i) => evalExpr(code.slice(c + 1, cuts[i + 1]), env, depth + 1)).join("");
  }
  const lit = plainLiteral(code, masked);
  if (lit !== null) return lit;
  if (masked.startsWith("`")) return matchTemplate(masked, 0) === masked.length - 1 ? templateParts(code, masked, 0, masked.length - 1).map((p) => ("lit" in p ? p.lit : evalExpr(p.expr, env, depth + 1))).join("") : MARK;
  if (/^[\w$]+$/.test(masked)) {
    if (masked === "__dirname") return joinPath([ROOT, dirOf(env.from)]);
    if (masked === "__filename") return joinPath([ROOT, env.from]);
    const rhs = env.consts.get(masked);
    return rhs ? evalExpr(rhs, env, depth + 1) : MARK;
  }
  const meta = /^import\s*\.\s*meta\s*\.\s*(dir|dirname|path|filename|url)$/.exec(masked);
  if (meta) return joinPath([ROOT, meta[1] === "dir" || meta[1] === "dirname" ? dirOf(env.from) : env.from]);
  if (/^process\s*\.\s*cwd\s*\(\s*\)$/.test(masked)) return ROOT;
  if (/^new\s+URL\s*\(/.test(masked)) {
    const open = masked.indexOf("(");
    if (matchParen(masked, open) !== masked.length - 1) return MARK;
    const [first, second] = callArgs(code, masked, open);
    if (!first || !second) return MARK;
    const rel = evalExpr(first.code, env, depth + 1);
    const base = evalExpr(second.code, env, depth + 1);
    if (rel.includes(HEAD) || base.includes(HEAD)) return HEAD;
    if (base.includes(MARK) || /^[a-z][\w+.-]*:/i.test(rel) || rel.startsWith("/")) return MARK;
    return joinPath([dirnameOf(base), rel]);
  }
  const call = /^((?:[\w$]+\s*\.\s*)*)([\w$]+)\s*\(/.exec(masked);
  if (call && matchParen(masked, call[0].length - 1) === masked.length - 1) {
    const vals = callArgs(code, masked, call[0].length - 1).map((a) => evalExpr(a.code, env, depth + 1));
    if (vals.some((v) => v.includes(HEAD))) return HEAD;
    if (call[2] === "join" || call[2] === "normalize") return joinPath(vals);
    if (call[2] === "resolve") return joinPath(vals[0] !== undefined && !vals[0].startsWith(ROOT) && !vals[0].startsWith("/") && !vals[0].includes(MARK) ? [ROOT, ...vals] : vals);
    if (call[2] === "dirname") return vals[0] === undefined ? MARK : dirnameOf(vals[0]);
    if (call[2] === "fileURLToPath" || call[2] === "pathToFileURL" || call[2] === "String") return vals[0] ?? MARK;
  }
  return MARK;
}

/** The end of the expression that starts at `start` in lexed text: the first `;`, `,` or closing bracket at depth 0, or a line end the next line does not continue. */
function exprEnd(masked: string, start: number): number {
  let depth = 0;
  for (let i = start; i < masked.length; i++) {
    const c = masked[i]!;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (--depth < 0) return i;
    } else if (depth === 0 && (c === ";" || c === ",")) return i;
    else if (depth === 0 && c === "\n") {
      const next = /^\s*(\S)/.exec(masked.slice(i + 1));
      if (!next || !"+.?:|&".includes(next[1]!)) return i;
    }
  }
  return masked.length;
}

/** What a file's own declarations say about the names it calls: aliases of the calls the trace reads, the modules its names come from, its `const`s, and which names hold the PR's data. */
type Bindings = {
  /** A local name for a call the trace reads: `run` for `spawnSync`, `read` for `readFileSync`, `sh` for `$`, `r` for `require`. */
  aliases: Map<string, string>;
  /** Name imported (or destructured) from a module: `exec` -> `child_process`. */
  fromModule: Map<string, string>;
  /** Name that stands for a whole module: `cp` -> `child_process`. */
  namespaces: Map<string, string>;
  /** `const x = <expression>`; null when the name is declared twice. */
  consts: Map<string, string | null>;
  head: RegExp;
  /** Like `head`, for the names that hold the head folder itself (`FLOW_PROOF_HEAD_DIR`), not the shas. */
  headDir: RegExp;
  /** The names `headDir` is made of: destructured from `FLOW_PROOF_HEAD_DIR`, or a `const` built from one. */
  dirNames: Set<string>;
  /** `const { FLOW_PROOF_HEAD_DIR: name } = process.env`: the names that hold the head folder itself. */
  headDirs: Set<string>;
  /** Import and alias statements: a name inside one is not a use of the name as a value. */
  spans: [number, number][];
  /** createRequire() results that were bound to a name. */
  captured: number;
};
const moduleName = (m: string) => m.replace(/^node:/, "");

function collectBindings(code: string, masked: string): Bindings {
  const b: Bindings = { aliases: new Map(), fromModule: new Map(), namespaces: new Map(), consts: new Map(), head: /(?!)/, headDir: /(?!)/, dirNames: new Set(), headDirs: new Set(), spans: [], captured: 0 };
  const real = (i: number) => masked[i] === code[i];
  for (const m of code.matchAll(/(?<![\w$.])import\s+(type\s+)?([^;'"`()]*?)\s*from\s*(["'])([^"'\n]+)\3/g)) {
    if (!real(m.index)) continue;
    b.spans.push([m.index, m.index + m[0].length]);
    if (m[1]) continue;
    const module = moduleName(m[4]!);
    const clause = m[2]!;
    const ns = /\*\s*as\s+([\w$]+)/.exec(clause);
    if (ns) b.namespaces.set(ns[1]!, module);
    const def = /^\s*([\w$]+)\s*(?:,|$)/.exec(clause);
    if (def) b.namespaces.set(def[1]!, module);
    const braces = /\{([^}]*)\}/.exec(clause);
    if (braces)
      for (const part of braces[1]!.split(",")) {
        const e = part.trim();
        if (!e || /^type\s/.test(e)) continue;
        const mm = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(e);
        if (!mm) continue;
        const imported = mm[1]!;
        const local = mm[2] ?? imported;
        if (imported === "default") b.namespaces.set(local, module);
        else {
          b.fromModule.set(local, module);
          if (CANON.has(imported) && local !== imported) b.aliases.set(local, imported);
        }
      }
  }
  for (const m of code.matchAll(/(?<![\w$.])import\s+([\w$]+)\s*=\s*require\s*\(\s*(["'])([^"']+)\2\s*\)/g)) if (real(m.index)) b.namespaces.set(m[1]!, moduleName(m[3]!));

  const decls = [...masked.matchAll(/(?<![\w$.])(const|let|var)\s+(?:([\w$]+)|\{([^}]*)\})\s*(?::[^=;{]*)?=(?!=)\s*/g)].map((m) => {
    const start = m.index;
    const at = start + m[0].length;
    const end = exprEnd(masked, at);
    return { kw: m[1]!, name: m[2], pattern: m[3], start, end, rhs: code.slice(at, end), rhsMasked: masked.slice(at, end) };
  });
  const seen = new Map<string, number>();
  const tainted = new Set<string>();
  const dirs = new Set<string>();
  for (const d of decls) {
    if (d.name) {
      seen.set(d.name, (seen.get(d.name) ?? 0) + 1);
      b.consts.set(d.name, seen.get(d.name)! > 1 ? null : d.rhs);
    }
  }
  for (let pass = 0; pass < 3; pass++)
    for (const d of decls) {
      const t = d.rhsMasked.trim();
      const requireOf = /^(?:await\s+)?(?:import\s*\.\s*meta\s*\.\s*require|require|import)\s*\(\s*(["'])([^"']+)\1\s*\)$/.exec(d.rhs.trim());
      if (d.name) {
        const plain = /^(?:[\w$]+\s*\.\s*)*([\w$]+)$/.exec(t);
        const made = /^(?:[\w$]+\s*\.\s*)*([\w$]+)\s*\(/.exec(t);
        const final = plain?.[1];
        if (final && final !== d.name && (CANON.has(final) || b.aliases.has(final))) {
          b.aliases.set(d.name, CANON.has(final) ? final : b.aliases.get(final)!);
          b.spans.push([d.start, d.end]);
        } else if (made && (made[1] === "createRequire" || b.aliases.get(made[1]!) === "createRequire")) {
          if (!b.aliases.has(d.name)) b.captured++;
          b.aliases.set(d.name, "require");
          b.spans.push([d.start, d.end]);
        } else if (requireOf) b.namespaces.set(d.name, moduleName(requireOf[2]!));
      } else if (d.pattern !== undefined) {
        const module = requireOf ? moduleName(requireOf[2]!) : b.namespaces.get(t);
        let any = false;
        for (const part of d.pattern.split(",")) {
          const mm = /^\s*([\w$]+)\s*(?::\s*([\w$]+))?\s*(?:=.*)?$/s.exec(part);
          if (!mm) continue;
          const key = mm[1]!;
          const local = mm[2] ?? key;
          if (HEAD_NAMES.includes(key)) tainted.add(local);
          if (key === "FLOW_PROOF_HEAD_DIR") dirs.add(local);
          if (key === "FLOW_PROOF_HEAD_DIR" && d.kw === "const" && /^(?:process|Bun)\s*\.\s*env$/.test(t)) b.headDirs.add(local);
          if (module !== undefined) b.fromModule.set(local, module);
          if (CANON.has(key) && local !== key) {
            b.aliases.set(local, key);
            any = true;
          }
        }
        if (any) b.spans.push([d.start, d.end]);
      }
    }
  const names = new Set<string>(tainted);
  const headRe = (base: string[], set: Set<string>) => new RegExp(`\\b(?:${base.join("|")})\\b${set.size ? `|(?<![\\w$.])(?:${[...set].map(esc).join("|")})(?![\\w$])` : ""}`);
  b.head = headRe(HEAD_NAMES, names);
  b.headDir = headRe(["FLOW_PROOF_HEAD_DIR"], dirs);
  for (let again = true, pass = 0; again && pass < 8; pass++) {
    again = false;
    for (const [n, rhs] of b.consts) if (rhs && !names.has(n) && b.head.test(rhs)) (names.add(n), (again = true), (b.head = headRe(HEAD_NAMES, names)));
  }
  for (let again = true, pass = 0; again && pass < 8; pass++) {
    again = false;
    // a name for a path built from the head folder; what a call made with it returned (`const r = spawnSync(...)`) is not one
    for (const [n, rhs] of b.consts) if (rhs && !dirs.has(n) && b.headDir.test(rhs) && !/(?<![\w$.])(?!(?:[\w$]+\s*\.\s*)?(?:join|resolve|dirname|normalize|String)\s*\()(?:[\w$]+\s*\.\s*)*[\w$]+\s*\(/.test(lex(rhs).masked)) (dirs.add(n), (again = true), (b.headDir = headRe(["FLOW_PROOF_HEAD_DIR"], dirs)));
  }
  b.dirNames = dirs;
  return b;
}

const LEAVES_HEAD = "a path or cwd built from the head folder holds .., or is more than the head folder or join of it and plain literal segments, so it leaves the head folder";
/**
 * A command a call runs with `cwd` at the head folder may still move itself (I11): `cd`, `pushd`, `env` (it takes `--chdir`/`-C`),
 * `--chdir`, a package manager's `--cwd`, `--prefix`, `--filter` and workspace flags, or an assignment word (`NODE_OPTIONS=...`).
 */
const MOVES_WORD = /(?:^|[\s;&|()`'"/])(?:cd|pushd|popd|chdir|env)(?![\w$./-])|(?:^|[\s'"])--(?:cwd|chdir|prefix|filter|workspaces?|dir)(?![A-Za-z-])|(?:^|[\s;&|()`'"])[A-Za-z_]\w*=/;
/** A package manager, runner, `make`, `git` or `tar` word, then (in the same simple command) one of their short flags: `-C`, `-w`, `-ws`, `-F`. `grep -F` is not one. */
const MOVES_FLAG = /(?:^|[\s;&|()`'"/])(?:bun|bunx|npm|npx|pnpm|pnpx|yarn|corepack|node|deno|make|git|tar)(?![\w$.-])[^;&|()`\n]*?(?:^|[\s'"])-(?:C|w|ws|F)(?![\w-])/;
const movesCommand = (text: string): boolean => MOVES_WORD.test(text) || MOVES_FLAG.test(text);
const PATH_MODULES = new Set(["path", "path/posix"]);

/** Writes to a variable of the environment, as the text after a read of it starts: `=`, `+=`, `??=`, `++`. */
const WRITE_OP = /^\s*(?:(?:\*\*|\?\?|&&|\|\||<<|>>>?|[-+*/%&|^])?=(?!=)|\+\+|--)/;
/** What may follow a read of a variable and still leave it a read: spaces, `)`, a non-null `!`, `as T`, `satisfies T` (all legal before an `=` in TypeScript). */
const COSMETIC = /^(?:\s+|\)|!(?!=)|\b(?:as|satisfies)\s+[^=;\n()]*)*/;
/** Modules a script may import and stay env-clean: none of them gives a way to the environment (`process`, `bun`, `vm`, `worker_threads`, `module`, ... are left out). */
const CLEAN_MODULES = new Set(["path", "path/posix", "fs", "fs/promises", "child_process", "url", "os", "util", "assert", "assert/strict", "crypto", "readline", "readline/promises", "stream", "events", "timers", "timers/promises", "buffer", "string_decoder", "zlib", "bun:test"]);
const CLEAN_BUN_NAMES = new Set(["$", "spawn", "spawnSync", "file", "write", "Glob", "sleep", "sleepSync", "which"]);
/** The only members of `process`, `Bun` and `import.meta` an env-clean file touches besides `.env`. */
const PROCESS_USES = new Set(["cwd", "exit", "exitCode", "argv", "execPath", "platform", "arch", "pid", "version", "versions", "stdout", "stderr"]);
const BUN_USES = new Set(["spawn", "spawnSync", "file", "write", "which", "sleep", "sleepSync", "Glob", "$", "build", "argv", "main", "version", "pathToFileURL", "fileURLToPath"]);
const META_USES = new Set(["dir", "dirname", "file", "filename", "path", "url", "main", "resolve"]);

/**
 * Is the file env-clean (I11)? Only if it cannot change the environment its own or another file's `FLOW_PROOF_HEAD_DIR` is read
 * from. An allow-list, so a new spelling of a write is not clean by default: the only uses of `process`, `Bun` and `import.meta`
 * are `process.env.NAME` and `process.env["NAME"]` read (also `?.`, a `const { NAME } = process.env`), `process.cwd()`, `.exit()`,
 * `.argv`, `.platform` and the few members in `PROCESS_USES`, `BUN_USES` and `META_USES`; the word `env` appears nowhere else (no
 * `env:` option, no alias, no spread, no `import { env }`); the only imports are relative files, `CLEAN_MODULES` and the plain
 * names of `bun`; `require` is only a call with one of those names as a plain string; nothing reaches the global object, runs a string as code (`eval`,
 * `Function`, `vm`, a worker) or reads `.constructor`; every spawn's arguments are strings, arrays, an inline options literal with
 * no spread or computed key, or a function.
 */
function envClean(code: string, masked: string, b: Bindings): boolean {
  const real = (i: number) => masked[i] === code[i];
  if (/(?<![\w$.])(?:eval|Function|Worker|SharedWorker|globalThis|global|self|window|Deno|module|createRequire)(?![\w$])|(?<![\w$])(?:constructor|__proto__)(?![\w$])/.test(masked)) return false;
  // imports: a relative file is traced (and judged itself); a package or builtin must be one that cannot reach the environment
  const bunOk = new Set<number>();
  for (const m of code.matchAll(/(?<![\w$.])import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*(["'])bun\2/g))
    if (real(m.index) && m[1]!.split(",").every((n) => !n.trim() || CLEAN_BUN_NAMES.has(/^(?:type\s+)?([\w$]+)/.exec(n.trim())?.[1] ?? ""))) bunOk.add(m.index + m[0].indexOf("from"));
  for (const m of code.matchAll(/(?<![\w$.])(?:import|require)\s*\(\s*(["'`])([^"'`\n]*)\1|\bfrom\s*(["'])([^"'\n]+)\3|(?<![\w$.])import\s*(["'])([^"'\n]+)\5/g)) {
    if (!real(m.index)) continue;
    const spec = m[2] ?? m[4] ?? m[6]!;
    const relative = /^\.{0,2}\//.test(spec) && !spec.includes("${");
    if (!relative && !CLEAN_MODULES.has(moduleName(spec)) && !(spec === "bun" && bunOk.has(m.index))) return false;
  }
  if (/(?<![\w$.])(?:import|require)\s*\(\s*(?!["'`])/.test(masked) || /(?<![\w$.])require(?![\w$])(?!\s*\()/.test(masked)) return false;

  const words = new Set<number>(); // `env` words and `"env"` strings that are a read of the environment
  const brackets = (at: number) => /^\s*(?:\?\.)?\s*\[\s*(["'`])([\w$]*)\1\s*\]/.exec(code.slice(at));
  /** Is the read at `start..end` the target of an assignment (a destructuring, the head of a `for ... of`)? */
  const assignTarget = (start: number): boolean => {
    const open: number[] = [];
    for (let i = 0; i < start; i++) {
      if ("([{".includes(masked[i]!)) open.push(i);
      else if (")]}".includes(masked[i]!)) open.pop();
    }
    for (const o of open) {
      if (masked[o] === "(") continue;
      const close = matchBracket(masked, o);
      if (close !== -1 && /^\s*(?:=(?![=>])|(?:of|in)(?![\w$]))/.test(masked.slice(close + 1))) return true;
    }
    const top = open[open.length - 1];
    return top !== undefined && masked[top] === "(" && /\bfor\s*(?:await\s*)?$/.test(masked.slice(0, top).trimEnd()) && !masked.slice(top + 1, start).trim();
  };
  /** `<root>.env` read: a named variable (`.NAME`, `["NAME"]`), or the whole of it only as the source of a `const { NAME } = ...`. */
  const envRead = (start: number, at: number): boolean => {
    const dot = /^\s*(?:\?\.|\.)\s*([\w$]+)/.exec(masked.slice(at));
    const br = brackets(at);
    const end = dot ? at + dot[0].length : br && real(at + br[0].indexOf("[")) ? at + br[0].length : -1;
    const before = masked.slice(0, start).trimEnd();
    if (end === -1) {
      const d = /(?<![\w$.])(?:const|let|var)\s*\{([^{}]*)\}\s*(?::[^=;{]*)?=$/.exec(before);
      return !!d && d[1]!.split(",").every((item) => /^\s*(?:[\w$]+\s*(?::\s*[\w$]+)?\s*(?:=[^,]*)?)?\s*$/.test(item)) && /^[ \t]*(?:;|\r?\n|$)/.test(code.slice(at));
    }
    if (/(?<![\w$.])delete\s*$/.test(before) || /(?:\+\+|--)$/.test(before) || assignTarget(start)) return false;
    const after = code.slice(end);
    return !WRITE_OP.test(after.slice(COSMETIC.exec(after)![0].length));
  };
  for (const m of masked.matchAll(/(?<![\w$.])(process|Bun)(?![\w$])|(?<![\w$.])import\s*\.\s*meta(?![\w$])/g)) {
    const root = m[1] ?? "import.meta";
    const at = m.index + m[0].length;
    const dot = /^\s*(?:\?\.|\.)\s*([\w$]+)/.exec(masked.slice(at));
    const br = brackets(at);
    const name = dot ? dot[1]! : br && real(at + br[0].indexOf("[")) ? br[2]! : null;
    if (name === null) return false; // the bare object, or a computed member
    if (name === "env") {
      if (dot) words.add(at + dot[0].length - 3);
      else words.add(at + br![0].indexOf(br![1]!));
      if (!envRead(m.index, at + (dot ?? br!)[0].length)) return false;
    } else if (!(root === "process" ? PROCESS_USES : root === "Bun" ? BUN_USES : META_USES).has(name)) return false;
  }
  for (const m of masked.matchAll(/(?<![\w$])env(?![\w$])/g)) if (!words.has(m.index)) return false;
  for (const m of code.matchAll(/(["'`])env\1/g)) if (real(m.index) && !words.has(m.index)) return false;
  // a string that sets or exports the variable, in a command line that something may run
  for (const m of code.matchAll(/FLOW_PROOF_HEAD_DIR/g))
    if (!real(m.index) && (/(?:export|unset|declare|typeset|set|env)\s+(?:[\w=-]+\s+)*$/.test(code.slice(Math.max(0, m.index - 60), m.index)) || /^["'`]?\s*[=:]/.test(code.slice(m.index + m[0].length)))) return false;

  // a spawn passes the environment on: its arguments must be things that cannot be an options object with an `env` in it
  const spawns = [...SPAWN_NAMES, ...[...b.aliases].filter(([, v]) => SPAWN_NAMES.has(v)).map(([k]) => esc(k))];
  const callRe = new RegExp(`(?<![\\w$])((?:[\\w$]+\\s*(?:\\?\\.|\\.)\\s*)*)(${spawns.join("|")})\\s*\\(`, "g");
  const env: Env = { from: "", consts: b.consts, head: b.head };
  for (const m of masked.matchAll(callRe)) {
    const before = masked.slice(0, m.index).trimEnd();
    if (before.endsWith("function") || before.endsWith("function*")) continue;
    const name = !m[1] && b.aliases.has(m[2]!) ? b.aliases.get(m[2]!)! : m[2]!;
    const last = m[1]!.replace(/\s+/g, "").split(".").filter(Boolean).pop() ?? "";
    if (name === "exec" && !(m[1] ? last === "child_process" || last === "cp" || b.namespaces.get(last) === "child_process" : b.fromModule.get(m[2]!) === "child_process")) continue;
    const open = m.index + m[0].length - 1;
    const close = matchParen(masked, open);
    if (close !== -1 && /^\s*\{/.test(masked.slice(close + 1))) continue; // a method definition
    // node's functions take the command first, never the options; Bun's `spawn` may take them there
    const bunStyle = (name === "spawn" || name === "spawnSync") && (last === "Bun" || b.fromModule.get(m[2]!) === "bun");
    for (const [i, a] of callArgs(code, masked, open).entries()) {
      const t = a.masked.trim();
      if (!t || (i === 0 && !bunStyle)) continue;
      if (t.startsWith("{")) {
        if (matchBracket(t, 0) !== t.length - 1 || callArgs(a.code, a.masked, a.masked.indexOf("{")).some((item) => /^\s*(?:\.\.\.|\[)/.test(item.masked))) return false;
      } else if (/^(?:[\["'`]|undefined$|null$|true$|false$|-?\d)/.test(t) || /^(?:async\s+)?(?:function\b|[\w$]+\s*=>)/.test(t) || (t.startsWith("(") && /^\s*(?::[^=>]*)?=>/.test(t.slice(matchParen(t, 0) + 1)))) continue;
      else if (/^[\w$]+$/.test(t) && /^\s*["'`\[]/.test(b.consts.get(t) ?? "")) continue;
      else if (evalExpr(a.code, env).includes(MARK)) return false;
    }
  }
  return true;
}

/** The places in the file that make `name` a binding of its own: a declaration, a destructuring, a function or class, an import, a parameter, a catch. */
function bindingSites(code: string, masked: string, name: string): { at: number; kw: string; top: number }[] {
  const id = esc(name);
  const ident = new RegExp(`(?<![\\w$.])${id}(?![\\w$])`, "g");
  const sites = new Map<number, { kw: string; top: number }>();
  const add = (at: number, kw: string, top = at) => void (sites.has(at) || sites.set(at, { kw, top }));
  for (const m of masked.matchAll(new RegExp(`(?<![\\w$.])(const|let|var)\\s+(?=${id}(?![\\w$]))`, "g"))) add(m.index + m[0].length, m[1]!, m.index);
  for (const m of masked.matchAll(/(?<![\w$.])(const|let|var)\s*(?=[{[])/g)) {
    const open = m.index + m[0].length;
    const close = matchBracket(masked, open);
    if (close === -1) add(open, m[1]!, m.index);
    else for (const x of masked.slice(open, close).matchAll(ident)) add(open + x.index, m[1]!, m.index);
  }
  for (const m of masked.matchAll(new RegExp(`(?<![\\w$.])(?:function\\s*\\*?|class|enum|namespace|module)\\s+(?=${id}(?![\\w$]))`, "g"))) add(m.index + m[0].length, "decl");
  for (const m of code.matchAll(/(?<![\w$.])import\s+(?:type\s+)?([^;'"`()]*?)\s*from\s*(["'])[^"'\n]+\2|(?<![\w$.])import\s+([\w$]+)\s*=\s*require\s*\(/g)) {
    if (masked[m.index] !== code[m.index]) continue;
    const clause = m[1] ?? m[3] ?? "";
    const base = m.index + m[0].indexOf(clause);
    for (const x of clause.matchAll(ident)) add(base + x.index, "import");
  }
  for (const m of masked.matchAll(new RegExp(`(?<![\\w$.])${id}\\s*=>`, "g"))) add(m.index, "param");
  const occ = [...masked.matchAll(ident)].map((m) => m.index);
  if (occ.length) {
    const CONTROL = new Set(["if", "for", "while", "switch", "with", "await", "return", "typeof", "void", "delete", "in", "of", "new", "yield", "throw", "case", "else", "do"]);
    const groups = new Map<number, boolean>();
    const binds = (open: number): boolean => {
      const known = groups.get(open);
      if (known !== undefined) return known;
      const close = matchBracket(masked, open);
      const before = masked.slice(Math.max(0, open - 200), open).trimEnd();
      const after = close === -1 ? "" : masked.slice(close + 1, close + 400);
      const tok = /([\w$]+)$/.exec(before)?.[1];
      let yes = false;
      if (tok === "catch") yes = true;
      else if (tok !== undefined && CONTROL.has(tok)) yes = false;
      else if (/(?:^|[^\w$.])function\s*\*?\s*[\w$]*$/.test(before)) yes = true;
      else if (/^\s*(?::[^;{}]*?)?=>/.test(after)) yes = true;
      else if (/^\s*(?::[^;={}]*)?\{/.test(after) && (tok !== undefined || /[\]>]$/.test(before))) yes = true;
      groups.set(open, yes);
      return yes;
    };
    const stack: number[] = [];
    let at = 0;
    for (const i of occ) {
      for (; at < i; at++) {
        if (masked[at] === "(") stack.push(at);
        else if (masked[at] === ")") stack.pop();
      }
      const top = stack[stack.length - 1];
      if (top !== undefined && binds(top)) add(i, "param");
    }
  }
  return [...sites].map(([at, v]) => ({ at, ...v })).sort((x, y) => x.at - y.at);
}
/** Brackets still open at `at`: 0 means the top level of the module. */
function depthAt(masked: string, at: number): number {
  let d = 0;
  for (let i = 0; i < at; i++) {
    if ("([{".includes(masked[i]!)) d++;
    else if (")]}".includes(masked[i]!)) d--;
  }
  return d;
}

const SHELL_EXTS = new Set([".sh", ".bash", ".zsh", ".ksh"]);
const TEST_FILE = /[._](?:test|spec)\.[cm]?[jt]sx?$/;
const MAX_TEST_WALK = 20_000;

/**
 * Commands that make the closure check run: the `command` rows of gating areas and the setup, run and verify of the proofs
 * some area names. A review-only command row and a proof no area names are never roots (Q42). `heads` holds, per `runs: head`
 * proof, its setup and run: only code reached from nothing else may use I11's one form, and only when all of that proof's closure
 * is env-clean.
 */
function closureRootSets(rules: Rules): { plain: string[]; heads: string[][] } {
  const named = new Set(rules.areas.flatMap((a) => a.proofs));
  const proofs = Object.values(rules.proofs).filter((p) => named.has(p.name));
  const text = (cmds: (string | undefined)[]) => cmds.filter((c): c is string => typeof c === "string");
  return {
    plain: [...gatingAreas(rules).filter((r) => r.kind === "command").map((r) => r.command!), ...proofs.flatMap((p) => text(p.runs === "head" ? [p.verify] : [p.setup, p.run, p.verify]))],
    heads: proofs.filter((p) => p.runs === "head").map((p) => text([p.setup, p.run])),
  };
}
export function closureRoots(rules: Rules): string[] {
  const { plain, heads } = closureRootSets(rules);
  return [...plain, ...heads.flat()];
}

/**
 * Trace what the commands of `rules` run, from the tree at `repoDir`: `bun|npm run <script>` through package.json, shell
 * strings, listed shell scripts line by line, `bun test` files, imports the way Bun resolves them (`.js` to `.ts`, index
 * files, tsconfig `paths` and `extends`, package.json `imports`, workspaces), a bunfig.toml preload, and the paths that
 * spawn and file-reading calls name, through import renames, `const run = Bun.spawnSync`, `const`s and `join(import.meta.dir, ...)`.
 *
 * Three things are a violation, a defect of the base (`broken`: every PR asks `broken-gate` with no label until fixed, and only a real area match is a hit): a traced literal file outside `gate_files`, a
 * script in a language the trace cannot read that is not listed, and a literal import that does not resolve. Every dynamic
 * form inside gate code the trace can read is `unchecked`, never a hit: a computed spawn, import or read, `docker`, a `cwd`
 * option, `cd`, inline code, an expanded or globbed entry, `bun test <dir>` that no glob covers. A `gate_files` glob over a
 * dynamic form's literal directory clears it. A path built from `FLOW_PROOF_HEAD_DIR`, `FLOW_PROOF_HEAD_SHA` or
 * `FLOW_PROOF_BASE_SHA` is the PR's data: not traced, no warning. A path built from the head folder (`FLOW_PROOF_HEAD_DIR`) is that data
 * only as the head folder, `join` of it and plain literal segments with no `..`, or the head folder followed by text with no `..`; any
 * other path built from it (`dirname`, `resolve`, a computed or `..` segment) leaves the head folder and is unchecked. One spawn form runs
 * the PR's code (I11), read only in a file that only `runs: head` proofs (their setup and run) reach, and only for a proof whose whole
 * closure is env-clean (`envClean`: every file it reaches, every preload, each root command one plain runner of a file with no shell
 * syntax, no traced command with an assignment word, `env`, `sh -c` or a shell builtin that sets a variable, no shell script, no
 * `.env*`, `bunfig.toml`, `.bunfig.toml` or `.npmrc` in the base (the repo root, or any directory from a root command's file up to it), no shell text that names `FLOW_PROOF_HEAD_DIR` other than as a `$` expansion, and no
 * file the trace does not scan: a symlink, a file under node_modules or one with no extension), decided by tracing the proof once with the form on and putting the state back; names in a file
 * bound once: a `spawn`, `spawnSync`, `exec`, `execSync`, `execFile`, `execFileSync`, `Bun.spawn` or
 * `Bun.spawnSync` call whose options literal, at the position the function reads options from, has one `cwd` key, no spread and no
 * computed key, whose value is the head folder (or `join` of it and plain literal segments), and whose command holds no `cd`, `pushd`,
 * `env`, assignment word, `--cwd`, `--chdir`, `--prefix`, `--filter` or short flag that moves a package manager: its package script,
 * `bun test` discovery and relative words are the PR's and not traced; a word naming a base path is, a word with `..` is unchecked, and
 * every other spawn is traced as without a `cwd`. `guarded` lists every path a file could be added at to
 * shadow a traced import. A trace that cannot finish is `failed`, never a violation.
 */
export function closureTrace(repoDir: string, rules: Rules, opts: { budgetMs?: number } = {}): ClosureResult {
  const roots = closureRootSets(rules);
  if (!roots.plain.length && !roots.heads.length) return { files: [], guarded: [], violations: [], unchecked: [] };
  /** I11's one form is read (while a `runs: head` proof is traced, and only when all of its closure is env-clean). */
  let formMode = false;
  /** While the closure of one `runs: head` proof is tried out with the form on: every file it reaches, and whether a command in it can set the environment. */
  let probe: { reached: Set<string>; dirty: boolean } | null = null;
  /** A file's env-clean verdict, from its first scan (a script in another language, or one too big to scan, is never clean). */
  const cleanMemo = new Map<string, boolean>();
  /** The files a bunfig.toml preloads: they run before every script, in its process. */
  const preloads: string[] = [];
  const deadline = Date.now() + (opts.budgetMs ?? CLOSURE_MS);
  const files = new Set<string>();
  const guarded = new Set<string>();
  const violations = new Map<string, { file: string; message: string }>();
  const notes = new Map<string, Unchecked>();
  const seen = new Set<string>();
  const seenScripts = new Set<string>();
  const seenDirs = new Set<string>();
  const covered = matchAny(selfPaths(rules));
  const byFile = <T extends { file: string }>(a: T, b: T) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
  const result = (failed?: string): ClosureResult => ({
    files: [...files].sort(),
    guarded: [...guarded].sort(),
    violations: [...violations.values()].sort(byFile),
    unchecked: [...notes.values()].sort((a, b) => byFile(a, b) || (a.why < b.why ? -1 : a.why > b.why ? 1 : 0)),
    ...(failed === undefined ? {} : { failed }),
  });
  try {
    const view = repoView(repoDir);
    const { rel, lstat, isFile, readText, readJson } = view;
    const violate = (file: string, message: string) => void violations.set(`${file}\0${message}`, { file, message });
    const cannot = (file: string, why: string) => violate(file, `closure: cannot scan ${file}: ${why}`);
    const note = (file: string, why: string) => void notes.set(`${file}\0${why}`, { file, why });
    const tick = () => {
      if (Date.now() > deadline) throw new Error("the closure trace passed its time budget");
      if (files.size > MAX_TRACED) throw new Error(`the closure trace passed ${MAX_TRACED} files`);
    };
    const resolver = makeResolver(view, (f) => addFile(f));
    const guard = (paths: string[]) => paths.forEach((p) => guarded.add(p));
    const show = (w: string) => w.replaceAll(MARK, "${…}").replaceAll(HEAD, "<head>");

    const addDir = (r: string) => {
      let count = 0;
      const walk = (d: string) => {
        for (const e of readdirSync(join(view.root, d), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
          if (SKIP_DIRS.has(e.name)) continue;
          if (++count > MAX_DIR_FILES) return void note(r || ".", `over ${MAX_DIR_FILES} files in ${r || "the repo"}, so what they load is not traced`);
          const child = join(d, e.name);
          if (e.isDirectory()) walk(child);
          else addFile(child);
        }
      };
      walk(r);
    };
    /** A directory the gate lists: every file in it is traced, and a glob must cover the directory itself, or a file added to it would go unnoticed. */
    const readDir = (r: string) => {
      if (seenDirs.has(r)) return;
      seenDirs.add(r);
      addDir(r);
      if (!covered(join(r, PROBE_NAME))) cannot(r || ".", `gate_files has no glob covering the directory itself (add "${r ? `${r}/` : ""}**"), so a file added there would go unnoticed`);
    };
    /** A word from a command or a worked-out path that may name a repo file (or, for a directory read, a directory). True when it names something. */
    const named = (word: string, from: string, dirs: boolean): boolean => {
      const rooted = word.startsWith(ROOT);
      const w = rooted ? word.slice(1).replace(/^\/+/, "") : word;
      if (rooted && !w) {
        if (!dirs) return false;
        readDir("");
        return true;
      }
      if (!w || w.startsWith("-") || /[{}*$?\n\\]|:\/\//.test(w) || /[\u0000\u0002]/.test(w) || w.length > 300) return false;
      if (!rooted && dirs && (w === "." || w === "./")) {
        readDir("");
        return true;
      }
      if (w === "." || w === "..") return false;
      for (const r of rooted ? [rel(w)] : [rel(join(dirOf(from), w)), rel(w)]) {
        if (r === null) continue;
        const st = lstat(r);
        if (!st) continue;
        if (st.isDirectory()) {
          if (!dirs) return false;
          readDir(r);
        } else addFile(r);
        return true;
      }
      return false;
    };
    /** The directory a glob pattern lists: its leading segments with no glob character. */
    const globDir = (pattern: string): string => {
      const segs = pattern.split("/");
      const i = segs.findIndex((s) => /[*?[\]{}!()]/.test(s));
      return (i === -1 ? segs.slice(0, -1) : segs.slice(0, i)).filter((s) => s && s !== ".").join("/");
    };
    const coveredDirs = new Set<string>();
    /**
     * A computed path whose literal start names a directory: cleared when `gate_files` has a glob over that directory (its
     * files are then traced). Otherwise says which directory a glob would have to cover, if the start names one.
     */
    const coverPrefix = (from: string, prefix: string): { cleared: boolean; dir: string | null } => {
      const rooted = prefix.startsWith(ROOT);
      const p = rooted ? prefix.slice(1).replace(/^\/+/, "") : prefix;
      const dir = p.endsWith("/") ? p.slice(0, -1) : p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
      let found: string | null = null;
      for (const c of rooted ? [dir === "" ? "" : rel(dir)] : [rel(join(dirOf(from), dir)) ?? (dirOf(from) === "" && dir === "" ? "" : null), rel(dir)]) {
        if (c === null || !view.isDir(c)) continue;
        found ??= c;
        if (covered(join(c, PROBE_NAME))) {
          if (!coveredDirs.has(c)) {
            coveredDirs.add(c);
            addDir(c);
          }
          return { cleared: true, dir: c };
        }
      }
      return { cleared: false, dir: found };
    };
    const globHint = (dir: string | null) => (dir === null ? "" : `; a gate_files glob over ${dir ? `${dir}/` : "the repo"} ("${dir ? `${dir}/` : ""}**") would cover it`);
    /** A computed path or word: nothing to say when it is head data or a gate_files glob covers its directory, else it is unchecked. */
    const dynamicPath = (from: string, text: string, why: string) => {
      if (text.includes(HEAD)) return;
      const cut = text.indexOf(MARK);
      const prefix = cut === -1 ? text : text.slice(0, cut);
      const c = prefix ? coverPrefix(from, prefix) : { cleared: false, dir: null };
      if (!c.cleared) note(from, `${why}${globHint(c.dir)}`);
    };

    /**
     * A file a runtime is told to run: found the way Bun finds an import, with every path it could run guarded. One that does
     * not exist yet is not a violation (the command just fails), but a PR that adds it is the owner's.
     */
    const traceEntry = (word: string): boolean => {
      const w = word.startsWith(ROOT) ? word.slice(1).replace(/^\/+/, "") : word;
      if (w.startsWith("/") || !w) return true;
      const r = resolver.resolveSpec("", w.startsWith(".") ? w : `./${w}`);
      guard(r.candidates);
      for (const f of r.files) addFile(f);
      return r.kind === "files";
    };
    /** `bun test [path]`: the test files found there are traced, and the directory is unchecked unless a glob covers it. */
    const traceTests = (arg: string | null, origin: string) => {
      const label = arg === null ? "bun test" : `bun test ${arg}`;
      if (arg !== null) for (const r of [rel(arg), rel(join(dirOf(origin), arg))]) if (r && isFile(r) && !view.isDir(r)) return void addFile(r);
      const clean = arg === null ? "" : (rel(arg.replace(/^\.\//, "").replace(/\/+$/, "")) ?? null);
      const dir = arg === null ? "" : clean !== null && view.isDir(clean) ? clean : null;
      const found: string[] = [];
      let walked = 0;
      const walk = (d: string) => {
        for (const e of readdirSync(join(view.root, d), { withFileTypes: true })) {
          if (SKIP_DIRS.has(e.name)) continue;
          if (++walked > MAX_TEST_WALK) throw new Error(`${label} walked over ${MAX_TEST_WALK} files looking for tests`);
          const child = join(d, e.name);
          if (e.isDirectory()) walk(child);
          else if (TEST_FILE.test(e.name) && (dir !== null || child.includes(arg!.replace(/^\.\//, "")))) found.push(child);
        }
      };
      walk(dir ?? "");
      for (const f of found.sort()) addFile(f, true);
      if (dir !== null && covered(join(dir, `${PROBE_NAME}.test.ts`))) return;
      note(origin, dir !== null ? `${label} runs every test file under ${dir || "the repo"}; add "${dir ? `${dir}/` : ""}**" to gate_files to cover them` : `${label} picks test files by name, so the files it runs are not known`);
    };
    const dynamicWord = (origin: string, d: { why: string; lit?: string }) => {
      const c = d.lit ? coverPrefix(origin, d.lit) : { cleared: false, dir: null };
      if (!c.cleared) note(origin, `${d.why}${globHint(c.dir)}`);
    };
    /**
     * `inHead`: the command runs with its `cwd` at the head folder (I11), so a package script, `bun test`'s discovery and a
     * relative word are the PR's own and are not traced; a word that names a base path (absolute, or built from the root) still is.
     */
    const traceWords = (words: string[], depth: number, origin: string, inHead = false) => {
      if (depth > 20) return;
      const facts = analyzeCommand(words, (n) => scripts()[n] !== undefined);
      // a command that sets a variable for what it starts, runs another shell or is not known: the process it starts may read another FLOW_PROOF_HEAD_DIR
      // a shell keyword or builtin that sets a variable (`for X in .`, `read X`, `export`) can set it for what follows, with no assignment word
      if (probe && (words.some((w) => /^[A-Za-z_]\w*=/.test(w) || basename(w) === "env") || (depth === 0 && facts.shells.length) || words[0]?.includes(MARK) || words.slice(0, 1 + words.findIndex((w) => !SHELL_KEYWORDS.has(w))).some((w) => SHELL_STATE.has(w)))) probe.dirty = true;
      const mine = (w: string) => !inHead || w.startsWith(ROOT) || w.startsWith("/");
      for (const d of facts.dynamic) dynamicWord(origin, d);
      for (const name of facts.scripts) if (mine(name)) traceScript(name, depth, origin);
      for (const e of facts.entries) if (mine(e)) traceEntry(e);
      for (const s of facts.shells) traceCommand(s, depth + 1, origin, inHead);
      if (facts.tests !== null) {
        if (!facts.tests.length && !inHead) traceTests(null, origin);
        for (const t of facts.tests) if (mine(t)) traceTests(t, origin);
      }
      for (const p of facts.paths) if (mine(p)) for (const r of new Set([rel(p), rel(join(dirOf(origin), p))])) if (r && isFile(r)) addFile(r);
    };
    const traceCommand = (cmd: string, depth: number, origin: string, inHead = false) => {
      // shell text that names the variable other than by reading it may set it (I11): the proof being tried out gets no form
      if (probe && namesHeadDirOtherThanRead(cmd)) probe.dirty = true;
      for (const words of simpleCommands(cmd)) traceWords(words, depth, origin, inHead);
    };
    const scripts = (): Record<string, string> => {
      if (!isFile("package.json")) return {};
      const s = readJson("package.json").scripts;
      return isObj(s) ? Object.fromEntries(Object.entries(s).filter((e): e is [string, string] => typeof e[1] === "string")) : {};
    };
    const traceScript = (name: string, depth: number, origin: string) => {
      if (seenScripts.has(name)) return;
      seenScripts.add(name);
      const all = scripts();
      if (all[name] === undefined) {
        if (!traceEntry(name)) note("package.json", `no script named ${q(name)} (a command of that name runs whatever it finds)`);
        return;
      }
      for (const k of [`pre${name}`, name, `post${name}`]) if (all[k] !== undefined) traceCommand(all[k]!, depth + 1, "package.json");
    };
    /** A listed shell script: each line is a command, read the way a package script is. */
    const traceShell = (file: string, text: string) => {
      for (const line of text.replace(/\\\r?\n/g, " ").split(/\r?\n/)) if (line.trim() && !line.trim().startsWith("#")) traceCommand(line, 1, file);
    };

    const scanJs = (from: string, text: string) => {
      const { code, masked } = lex(text);
      const real = (index: number) => masked[index] === code[index]; // not inside a string or a comment
      const b = collectBindings(code, masked);
      const env: Env = { from, consts: b.consts, head: b.head };
      const ev = (src: string) => evalExpr(src, env);
      const inSpan = (i: number) => b.spans.some(([s, e]) => i >= s && i < e);
      // I11's one form is read only in code that runs solely as a `runs: head` proof, and only where the names it uses mean what they seem to.
      const formOn = formMode;
      if (roots.heads.length) cleanMemo.set(from, envClean(code, masked, b));
      const siteCache = new Map<string, { at: number; kw: string; top: number }[]>();
      const sitesOf = (name: string) => {
        let sites = siteCache.get(name);
        if (!sites) siteCache.set(name, (sites = bindingSites(code, masked, name)));
        return sites;
      };
      /** A name that is bound once in the whole file: by a module-level `const` (`const` true) or that or an import. */
      const boundOnce = (name: string, isConst: boolean): boolean => {
        const sites = sitesOf(name);
        const s = sites[0];
        return sites.length === 1 && s !== undefined && ((s.kw === "const" && depthAt(masked, s.top) === 0) || (!isConst && s.kw === "import"));
      };
      /** `join` as `path.join` is: imported from node:path (or a namespace of it), and bound nowhere else. */
      const isPathJoin = (chain: string, strict: boolean): boolean => {
        const name = chain === "" ? "join" : chain.split(".").pop()!;
        const module = chain === "" ? b.fromModule.get("join") : b.namespaces.get(name);
        return PATH_MODULES.has(module ?? "") && (!strict || boundOnce(name, false));
      };
      /**
       * The head folder (I11 b): `process.env.FLOW_PROOF_HEAD_DIR`, a `const` of it, with a literal fallback, or `join` of it and plain
       * literal segments with no `..`. `strict` also asks that every name in it is bound once, at the top of the module.
       */
      const headExpr = (src: string, strict: boolean, depth = 0): boolean => {
        if (depth > 6) return false;
        const { code: c, masked: m } = peel(lex(src), true);
        if (!m) return false;
        if (/^(?:process|Bun)\s*\.\s*env\s*\.\s*FLOW_PROOF_HEAD_DIR$/.test(m) || /^(?:process|Bun)\s*\.\s*env\s*\[\s*(["'])FLOW_PROOF_HEAD_DIR\1\s*\]$/.test(c)) return true;
        if (/^[\w$]+$/.test(m)) {
          const rhs = b.consts.get(m);
          if (strict) return boundOnce(m, true) && (b.headDirs.has(m) || (!!rhs && headExpr(rhs, true, depth + 1)));
          return b.dirNames.has(m) && (!rhs || headExpr(rhs, false, depth + 1));
        }
        let split = -1;
        for (let i = 0, d = 0; i < m.length - 1; i++) {
          const ch = m[i]!;
          if ("([{".includes(ch)) d++;
          else if (")]}".includes(ch)) d--;
          else if (d === 0 && (m.startsWith("??", i) || m.startsWith("||", i))) split = i;
        }
        if (split !== -1) {
          const tail = plainLiteral(c.slice(split + 2).trim(), m.slice(split + 2).trim());
          return tail !== null && !tail.includes("..") && headExpr(c.slice(0, split), strict, depth + 1);
        }
        if (!strict) {
          // Text put after the head folder (`${head}/x`, `head + "/x"`) stays the PR's data when it holds no `..`; the form's own `cwd` does not take it.
          const plus = plusSplits(m);
          const cuts = [-1, ...plus, m.length];
          const pieces: ({ lit: string } | { expr: string })[] | null = plus.length
            ? cuts.slice(0, -1).map((cut, i) => ({ expr: c.slice(cut + 1, cuts[i + 1]) }))
            : m.startsWith("`") && matchTemplate(m, 0) === m.length - 1
              ? templateParts(c, m, 0, m.length - 1)
              : null;
          if (pieces) {
            let text = "";
            for (const piece of pieces) {
              if ("lit" in piece) text += piece.lit;
              else if (b.headDir.test(piece.expr)) {
                if (!headExpr(piece.expr, false, depth + 1)) return false;
                text += "<head>";
              } else text += ev(piece.expr);
            }
            return !text.includes("..");
          }
        }
        const call = /^((?:[\w$]+\s*\.\s*)*)join\s*\(/.exec(m);
        if (!call || matchParen(m, call[0].length - 1) !== m.length - 1 || !isPathJoin(call[1]!.replace(/\s+/g, "").replace(/\.$/, ""), strict)) return false;
        const [first, ...segments] = callArgs(c, m, call[0].length - 1);
        // The form's own `cwd` takes plain literals only; to tell what else leaves the head folder, a segment worked out to a `..` (a const, `"." + "."`) does, and one that cannot be known (a file name read from the head folder) is data.
        return first !== undefined && headExpr(first.code, strict, depth + 1) && segments.every((seg) => {
          const lit = plainLiteral(seg.code.trim(), seg.masked.trim());
          return lit !== null ? !lit.includes("..") : !strict && !ev(seg.code).includes("..");
        });
      };
      /** Does the argument build a path from the head folder in any way but the head folder itself or `join` of it and plain literal segments? A list or object is read item by item. */
      const leavesHead = (a: Arg, depth = 0): boolean => {
        const at = a.masked.search(/\S/);
        const open = at === -1 ? "" : a.masked[at]!;
        if (depth < 4 && (open === "[" || open === "{") && matchBracket(a.masked, at) === a.masked.trimEnd().length - 1) return callArgs(a.code, a.masked, at).some((item) => leavesHead(item, depth + 1));
        if (!b.headDir.test(a.masked) && !/\[\s*["'`]FLOW_PROOF_HEAD_DIR["'`]\s*\]/.test(a.code)) return false;
        const value = a.code.replace(/^\s*(?:\.\.\.|(?:[\w$]+|"[^"\n]*"|'[^'\n]*')\s*:)/, "");
        return !headExpr(value, false);
      };
      const follow = (spec: string) => {
        const r = spec.includes("\\") ? null : resolver.resolveSpec(from, spec);
        if (r === null) return note(from, `a specifier with an escape in it (${q(spec)}) cannot be followed`);
        guard(r.candidates);
        if (r.kind === "unresolved") cannot(from, `cannot resolve ${q(spec)}`);
        else for (const f of r.files) addFile(f);
      };
      /** `import type` and `export type ... from` load nothing at run time. */
      const typeOnly = (at: number): boolean => {
        const from0 = Math.max(0, at - 4000);
        let kw: RegExpMatchArray | undefined;
        for (const k of masked.slice(from0, at).matchAll(/(?<![\w$.])(?:import|export)(?![\w$])/g)) kw = k;
        if (!kw) return false;
        const between = code.slice(from0 + kw.index! + kw[0].length, at);
        return /^\s+type\b/.test(between) && between.trim() !== "type";
      };
      for (const m of code.matchAll(/\bfrom\s*(["'])([^"'\n]+)\1/g)) if (real(m.index) && !typeOnly(m.index)) follow(m[2]!);
      for (const m of code.matchAll(/\bimport\s*(["'])([^"'\n]+)\1/g)) if (real(m.index)) follow(m[2]!);

      const requireNames = [...b.aliases].filter(([, v]) => v === "require").map(([k]) => esc(k));
      const importCall = new RegExp(`(?<![\\w$.])(import\\s*\\.\\s*meta\\s*\\.\\s*(?:resolve|require)|require\\s*\\.\\s*resolve|require|import${requireNames.map((n) => `|${n}`).join("")})\\s*\\(`, "g");
      for (const m of masked.matchAll(importCall)) {
        if (masked.slice(0, m.index).trimEnd().endsWith("function")) continue;
        const open = m.index + m[0].length - 1;
        const first = callArgs(code, masked, open)[0];
        const label = `${m[1]!.replace(/\s+/g, "")}()`;
        const sk = first ? ev(first.code) : MARK;
        if (first && leavesHead(first)) note(from, LEAVES_HEAD);
        if (sk.includes(HEAD)) continue;
        if (sk.includes(MARK)) dynamicPath(from, sk, `a computed ${label} cannot be followed`);
        else if (sk.startsWith(ROOT)) traceEntry(sk);
        else follow(sk);
      }
      const makers = ["createRequire", ...[...b.aliases].filter(([, v]) => v === "createRequire").map(([k]) => esc(k))];
      const made = [...masked.matchAll(new RegExp(`(?<![\\w$])(?:[\\w$]+\\s*\\.\\s*)*(?:${makers.join("|")})\\s*\\(`, "g"))].filter((m) => !masked.slice(0, m.index).trimEnd().endsWith("function")).length;
      if (made > b.captured) note(from, "createRequire() makes require calls the trace cannot follow");
      if (/(?<![\w$.])eval\s*\(|(?<![\w$.])(?:new\s+)?Function\s*\(/.test(masked)) note(from, "eval() or Function() runs code the trace cannot read");
      if (/(?<![\w$])chdir\s*\(/.test(masked)) note(from, "chdir() changes the directory later reads and commands use");

      const names = [...CALL_NAMES, ...[...b.aliases].filter(([k, v]) => v !== "$" && v !== "require" && v !== "createRequire" && CANON.has(v) && !CALL_NAMES.includes(k)).map(([k]) => esc(k))];
      const callRe = new RegExp(`(?<![\\w$])((?:[\\w$]+\\s*(?:\\?\\.|\\.)\\s*)*)(${names.join("|")})\\s*\\(`, "g");
      const cpNs = (last: string) => last === "child_process" || last === "cp" || b.namespaces.get(last) === "child_process";
      const fsNs = (last: string) => ["fs", "fsp", "promises"].includes(last) || ["fs", "fs/promises"].includes(b.namespaces.get(last) ?? "");
      const readOf = (a: Arg | undefined): string => (a ? ev(a.code) : MARK);
      /** The words of an array literal (or a const holding one), each worked out; null when the argument is not an array. */
      const arrayWords = (a: Arg | undefined, hops = 0): string[] | null => {
        if (!a) return null;
        const t = a.masked.trim();
        if (/^[\w$]+$/.test(t) && hops < 3) {
          const rhs = b.consts.get(t);
          if (!rhs) return null;
          const lx = lex(rhs);
          return arrayWords({ code: lx.code, masked: lx.masked }, hops + 1);
        }
        if (!t.startsWith("[") || matchBracket(t, 0) !== t.length - 1) return null;
        const lead = a.masked.indexOf("[");
        return callArgs(a.code, a.masked, lead).map((item) => (item.masked.trim().startsWith("...") ? MARK : ev(item.code)));
      };
      /** The value that starts at `at` in an object argument: a name, or a bracketed list. */
      const valueSlice = (a: Arg, at: number): Arg => {
        const ident = /^[\w$]+/.exec(a.masked.slice(at));
        const end = ident ? at + ident[0].length : "([{".includes(a.masked[at] ?? "") ? matchBracket(a.masked, at) + 1 : at;
        return { code: a.code.slice(at, end), masked: a.masked.slice(at, end) };
      };
      /** Is the argument an object literal written in the call? */
      const literal = (a: Arg | undefined): a is Arg => {
        const t = a?.masked.trim() ?? "";
        return t.startsWith("{") && matchBracket(t, 0) === t.length - 1;
      };
      /** The argument each function reads its options from, when it is an object literal written in the call; any other object literal in the call is not the options, and rules the form out. */
      const optionsArg = (name: string, args: Arg[]): Arg | null => {
        const [a0, a1, a2] = args;
        let opts: Arg | undefined;
        if (a0 && literal(a0)) opts = name === "spawn" || name === "spawnSync" ? a0 : undefined; // Bun's `{ cmd, ...options }`
        else if (a0 && arrayWords(a0)) opts = name === "spawn" || name === "spawnSync" ? a1 : undefined; // Bun's `(cmd[], options)`
        else if (name === "exec" || name === "execSync") opts = a1;
        else if (name === "spawn" || name === "spawnSync" || name === "execFile" || name === "execFileSync") opts = arrayWords(a1) ? a2 : a1;
        if (!opts || !literal(opts) || args.some((a) => a !== opts && literal(a))) return null;
        return opts;
      };
      /**
       * I11 (a) and (b): the options literal sits where the function reads its options from and has exactly one `cwd` key, no spread
       * and no computed key, and the whole `cwd` value is the head folder. Everything else about the call is checked by the caller.
       */
      const headCwdCall = (name: string, args: Arg[]): boolean => {
        if (name === "fork") return false;
        const lit = optionsArg(name, args);
        if (!lit || /npm_config_/i.test(lit.code)) return false; // npm reads its project folder from `npm_config_prefix`, as it does from --prefix
        let value: string | null = null;
        for (const item of callArgs(lit.code, lit.masked, lit.masked.indexOf("{"))) {
          const text = item.code.trim();
          if (text.startsWith("...") || text.startsWith("[") || /^[^:]*\\/.test(text)) return false;
          const key = /^(?:(?:get|set|async)\s+)?\*?\s*(["'`]?)cwd\1\s*(:|\(|$)/.exec(text);
          if (!key) continue;
          if (key[2] !== ":" || value !== null) return false;
          value = text.slice(key[0].length);
        }
        return value !== null && headExpr(value, true);
      };
      const spawnCall = (name: string, args: Arg[]) => {
        const cwd = /\bcwd\s*:\s*([^,}\n]+)/.exec(args.map((a) => a.code).join(","));
        if (cwd && !b.head.test(cwd[1]!)) note(from, "a spawn with a cwd option runs somewhere the trace cannot follow");
        const a0 = args[0];
        let words: string[] | null = null;
        let line: string | null = null;
        if (a0 && /^\s*\{/.test(a0.masked)) {
          const cmd = /\bcmd\s*:\s*/.exec(a0.masked);
          if (cmd) words = arrayWords(valueSlice(a0, cmd.index + cmd[0].length));
        } else if (a0) {
          const own = arrayWords(a0);
          const second = arrayWords(args[1]);
          if (own) words = own;
          else if (second) words = [ev(a0.code), ...second];
          else line = ev(a0.code);
        }
        if (name === "fork" && words) words = ["node", ...words];
        const headCwd = (words !== null || line !== null) && headCwdCall(name, args); // the call's shape; the form is read (below) only when `formOn`
        const text = (words ? words.join(" ") : line) ?? "";
        if (headCwd && text.replace(/['"\\]/g, "").includes("..")) note(from, LEAVES_HEAD); // a shell that joins `'.''.'` still reads `..`
        const inHead = formOn && headCwd && !movesCommand(text);
        // a command string or word that names the variable other than by reading it is evaluated as head data below and never reaches the shell-text check: look at its source (I11)
        if (probe && args.some((a) => namesHeadDirOtherThanRead(a.code.replace(JS_HEAD_READ, "")))) probe.dirty = true;
        if (words) traceWords(words, 1, from, inHead);
        else if (line !== null) traceCommand(line, 1, from, inHead);
        else note(from, `${name}() has a command the trace cannot read`);
      };
      for (const m of masked.matchAll(callRe)) {
        const chain = m[1]!.replace(/\s+/g, "");
        const local = m[2]!;
        const open = m.index + m[0].length - 1;
        const before = masked.slice(0, m.index).trimEnd();
        const member = chain !== "" || before.endsWith(".");
        if (before.endsWith("function") || before.endsWith("function*")) continue; // a definition
        if (member && !CALL_NAMES.includes(local)) continue; // obj.run(): not the alias
        const name = !member && b.aliases.has(local) ? b.aliases.get(local)! : local;
        if (!CALL_NAMES.includes(name)) continue;
        const last = chain.split(".").filter(Boolean).pop() ?? "";
        const module = b.fromModule.get(local);
        if ((name === "Glob" || name === "Worker") && !/\bnew$/.test(before)) continue;
        if (name === "file" && !(chain === "Bun." || (!member && module === "bun"))) continue;
        if (name === "build" && chain !== "Bun.") continue;
        if (name === "exec" && !(member ? cpNs(last) : module === "child_process")) continue;
        if (name === "open" && !(member ? fsNs(last) : module === "fs" || module === "fs/promises")) continue;
        if (name === "fetch" && member) continue;
        const close = matchParen(masked, open);
        if (close !== -1 && /^\s*\{/.test(masked.slice(close + 1))) continue; // a method definition
        const args = callArgs(code, masked, open);
        const a0 = args[0];
        if (args.some((a) => leavesHead(a))) note(from, LEAVES_HEAD);
        if (SPAWN_NAMES.has(name)) spawnCall(name, args);
        else if (name === "build") {
          const eps = a0 && /\bentrypoints\s*:\s*/.exec(a0.masked);
          const list = eps && a0 ? arrayWords(valueSlice(a0, eps.index + eps[0].length)) : null;
          if (!list) note(from, "Bun.build() entrypoints cannot be read");
          else for (const w of list) (w.includes(HEAD) ? undefined : w.includes(MARK) ? dynamicPath(from, w, "Bun.build() has a computed entrypoint") : traceEntry(w));
        } else if (DIR_NAMES.has(name)) {
          const sk = readOf(a0);
          if (sk.includes(HEAD)) continue;
          if (sk.includes(MARK)) dynamicPath(from, sk, `${name}() lists a computed path`);
          else if (name === "Glob" || name === "globSync") {
            const rooted = sk.startsWith(ROOT);
            const dir = globDir(rooted ? sk.slice(1).replace(/^\/+/, "") : sk);
            const target = (rooted ? [rel(dir)] : [rel(join(dirOf(from), dir)), rel(dir)]).find((r) => r !== null && view.isDir(r));
            if (target !== undefined && target !== null) readDir(target);
            else if (!dir) readDir("");
          } else named(sk, from, true);
        } else if (READ_NAMES.has(name)) {
          if (!a0 || /^\s*\d+\s*$/.test(a0.code)) continue; // a file descriptor
          if (name === "fetch" && !/import\s*\.\s*meta\s*\.\s*url|["'`]file:/.test(a0.code)) continue; // an http fetch
          const sk = ev(a0.code);
          if (sk.includes(HEAD)) continue;
          if (sk.includes(MARK)) dynamicPath(from, sk, `${name}() reads a computed path`);
          else named(sk.replace(/^file:\/\//, ""), from, false);
          if (name === "copyFile" || name === "copyFileSync" || name === "cpSync") for (const a of args.slice(1)) named(ev(a.code), from, false);
        }
      }
      for (const m of masked.matchAll(new RegExp(`(?<![\\w$])(?:\\$${[...b.aliases].filter(([, v]) => v === "$").map(([k]) => `|${esc(k)}`).join("")})\\s*\``, "g"))) {
        const open = masked.indexOf("`", m.index);
        const close = matchTemplate(masked, open);
        if (close === -1) continue;
        const parts = templateParts(code, masked, open, close);
        const heads = parts.filter((p): p is { expr: string } => "expr" in p && b.headDir.test(p.expr));
        if (heads.some((p) => !headExpr(p.expr, false)) || (heads.length && parts.some((p) => "lit" in p && p.lit.includes("..")))) note(from, LEAVES_HEAD);
        traceCommand(parts.map((p) => ("lit" in p ? p.lit : ev(p.expr))).join(""), 1, from);
      }
      // A call the trace reads, used as a value rather than called: it cannot see what it runs.
      const valueUse = (re: RegExp, what: string) => {
        for (const m of masked.matchAll(re)) {
          if (!real(m.index) || inSpan(m.index) || /^\s*[:=]/.test(masked.slice(m.index + m[0].length)) || /\b(?:typeof|function)\s*$/.test(masked.slice(0, m.index))) continue;
          note(from, `${what} is used as a value, so what it runs cannot be followed`);
          return;
        }
      };
      valueUse(/(?<![\w$.])Bun\s*\.\s*(?:spawnSync|spawn|\$|file)(?![\w$])(?!\s*[(`])/g, "Bun.spawn, Bun.$ or Bun.file");
      valueUse(/(?<![\w$.])(?:import\s*\.\s*meta\s*\.\s*)?require(?![\w$.])(?!\s*\()/g, "require");
      for (const local of [...b.aliases.keys(), ...[...b.fromModule.keys()].filter((k) => CANON.has(k))].filter((k) => k !== "$")) valueUse(new RegExp(`(?<![\\w$.])${esc(local)}(?![\\w$])(?!\\s*[(\`])`, "g"), local);
    };
    function addFile(r: string, viaGlob = false) {
      probe?.reached.add(r);
      if (seen.has(r)) return;
      seen.add(r);
      tick();
      const st = lstat(r);
      if (!st) return;
      files.add(r);
      const listed = covered(r) || basename(r) === "package.json";
      if (!listed && !viaGlob) violate(r, `closure: ${r} is not in gate_files`);
      if (!st.isFile() || /(^|\/)node_modules\//.test(r)) return void cleanMemo.set(r, false); // a symlink is never followed, and packages are not read: what they run is unknown, so never env-clean
      const ext = extname(r);
      let js = JS_EXTS.includes(ext);
      let script = SCRIPT_EXTS.has(ext);
      let shell = SHELL_EXTS.has(ext);
      let text: string | undefined;
      if (!ext) {
        text = readText(r);
        const shebang = /^#!.*/.exec(text)?.[0];
        if (shebang) {
          if (/\b(?:bun|node|deno|tsx)\b/.test(shebang)) js = true;
          else {
            script = true;
            shell = /\b(?:ba|z|da|k|a)?sh\b/.test(shebang);
          }
        }
      }
      if (script || (!js && !DATA_EXTS.has(ext))) cleanMemo.set(r, false); // a file the trace does not scan and does not know to be data is never env-clean
      if (script && !listed) cannot(r, "not a JavaScript or TypeScript file");
      else if (script && shell) traceShell(r, text ?? readText(r));
      else if (script) note(r, "a listed script in a language the trace cannot read, so what it runs is not traced");
      if (js) {
        if (st.size > MAX_SCAN_BYTES) (cleanMemo.set(r, false), note(r, `over ${MAX_SCAN_BYTES} bytes, so it is not scanned`));
        else scanJs(r, text ?? readText(r));
      }
    }

    // Bun reads bunfig.toml from the directory it runs in and loads every preload before the script.
    if (isFile("bunfig.toml")) {
      const toml = readText("bunfig.toml");
      for (const m of toml.matchAll(/^[ \t]*preload[ \t]*=[ \t]*(\[[^\]]*\]|"[^"\n]*"|'[^'\n]*')/gm))
        for (const lit of m[1]!.matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)) {
          const spec = lit[1] ?? lit[2] ?? "";
          const r = resolver.resolveSpec("bunfig.toml", spec);
          guard(r.candidates);
          if (r.kind === "unresolved") cannot("bunfig.toml", `cannot resolve ${q(spec)}`);
          else
            for (const f of r.files) {
              preloads.push(f);
              addFile(f);
            }
        }
    }
    /** Is a runtime config file in the repo root or in a directory from a root command's file up to it? A file that cannot be placed counts as one. */
    const runtimeConfigIn = (cmds: string[]): boolean => {
      const dirs = new Set([""]);
      for (const c of cmds) {
        const w = c.replace(/\{(?:base|head)\}/g, HEAD).trim().split(/\s+/);
        const file = w[1] === "run" ? w[2] : w[1];
        if (file === undefined) return true;
        if (file.includes(HEAD)) continue;
        const norm = posix.normalize(file.replace(/^\.\//, ""));
        if (norm.startsWith("/") || norm.startsWith("..")) return true;
        for (let d = posix.dirname(norm); d !== "."; d = posix.dirname(d)) dirs.add(d);
      }
      for (const d of dirs) {
        let names: string[] = [];
        try {
          names = readdirSync(join(view.root, d));
        } catch {
          continue;
        }
        if (names.some(RUNTIME_CONFIG)) return true;
      }
      return false;
    };
    const run = (cmds: string[]) => {
      for (const cmd of cmds) traceCommand(cmd.replace(/\{(?:base|head)\}/g, HEAD), 0, RULES_PATH);
    };
    // A file reached by a command area, a proof that is not `runs: head` or any verify is traced first, so it is never read as the PR's code.
    run(roots.plain);
    // Whether a `runs: head` proof may use the form is decided over everything it reaches: trace it once with the form on and the state put back after,
    // and the form stays on only when every file reached (and every preload) is env-clean and no command in it sets the environment.
    const judge = (cmds: string[]): boolean => {
      const saved = { files: new Set(files), guarded: new Set(guarded), violations: new Map(violations), notes: new Map(notes), seen: new Set(seen), seenScripts: new Set(seenScripts), seenDirs: new Set(seenDirs), coveredDirs: new Set(coveredDirs) };
      const mine = (probe = { reached: new Set<string>(), dirty: false });
      formMode = true;

      // the proof's whole closure is walked with its own seen sets: a file a plain root traced first is walked again, with what it imports
      for (const k of [files, guarded, seen, seenScripts, seenDirs, coveredDirs]) k.clear();
      try {
        // `.env*`, `bunfig.toml` and `.npmrc` in the base, where the proof's roots start, change what Bun runs with and are never parsed: their presence turns the form off
        if (!cmds.every((c) => PLAIN_ROOT.test(c.replace(/\{(?:base|head)\}/g, HEAD).trim())) || runtimeConfigIn(cmds)) return false;
        run(cmds);
        return !mine.dirty && [...mine.reached, ...preloads].every((f) => cleanMemo.get(f) !== false);
      } finally {
        formMode = false;
        probe = null;
        for (const [k, v] of [[files, saved.files], [guarded, saved.guarded], [seen, saved.seen], [seenScripts, saved.seenScripts], [seenDirs, saved.seenDirs], [coveredDirs, saved.coveredDirs]] as [Set<string>, Set<string>][]) (k.clear(), v.forEach((x) => k.add(x)));
        for (const [k, v] of [[violations, saved.violations], [notes, saved.notes]] as [Map<string, never>, Map<string, never>][]) (k.clear(), v.forEach((x, y) => k.set(y, x)));
      }
    };
    const verdicts = roots.heads.map(judge);
    // a file two proofs reach is traced by the first: the proofs that may not use the form go first, so it is never read as the PR's code
    for (const on of [false, true])
      roots.heads.forEach((cmds, i) => {
        if (verdicts[i] !== on) return;
        formMode = on;
        run(cmds);
        formMode = false;
      });
    return result();
  } catch (e) {
    return result(`the closure trace failed: ${(e as Error).message}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The CLI

const BUDGET_MS = 60_000;
/** The headroom on top of the command rules' own time: the closure trace, git and the judging itself (I3). */
const BUDGET_HEADROOM_MS = 20_000;
/** What a command rule gets from the merging machine: a fixed baseline and nothing else, so a secret in the environment never reaches repo code. */
const BASELINE_ENV = ["PATH", "HOME", "TMPDIR", "LANG"] as const;
const baselineEnv = (): Record<string, string> => Object.fromEntries(BASELINE_ENV.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]!]])));
const GIT_MS = 20_000;
const COMMAND_MS = 40_000;

/**
 * The detector's whole budget: 60 s or, if larger, 20 s plus the sum of the timeouts of the `command` rules that run in that
 * mode (a gating row; a review-only row too with `runReviewCommands`), a rule with no `timeout` counting 40 s (I3, Q11).
 */
export function budgetMs(rules: Rules, o: { runReviewCommands?: boolean } = {}): number {
  const sum = rules.areas
    .filter((a) => a.kind === "command" && (isGating(a) || o.runReviewCommands))
    .reduce((n, a) => n + ((a.timeout === undefined ? null : areaTimeoutMs(a.timeout)) ?? COMMAND_MS), 0);
  return Math.max(BUDGET_MS, BUDGET_HEADROOM_MS + sum);
}

type Deps = {
  /** `--pr` mode's fetch, so tests run without a network. */
  fetch?: typeof fetch;
  /** `--pr` mode's environment (`GH_TOKEN`, `REPO`). */
  env?: Record<string, string | undefined>;
  /** How long one command rule may run when its area sets no `timeout` (40 s). */
  commandTimeoutMs?: number;
  /** The whole run's budget, in place of `budgetMs`. */
  budgetMs?: number;
  /** Run a review-only `command` row too (`GateInput.runReviewCommands`): `flow-config risk` sets it, a merge never does. */
  runReviewCommands?: boolean;
};

type Git = (args: string[]) => { code: number | null; out: string; err: string };

function gitRunner(cwd: string, deadline: number, budget = BUDGET_MS): Git {
  return (args) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`the ${budget / 1000}s budget is spent`);
    const p = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe", timeout: Math.min(GIT_MS, left), env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    if (p.exitCode === null) throw new Error(`git ${args[0]} timed out`);
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
}

const MISSING = /does not exist in|exists on disk, but not in|Not a valid object name|path .* does not exist/;
const STATUS_OF: Record<string, ChangeStatus> = { A: "added", M: "modified", T: "modified", D: "removed" };

/**
 * The PR's changes (`mergeBase..head`, with renames detected: a rename carries its `previousPath`) and its file text, read
 * through git. `mergeBase` and `headSha` are the full shas a command rule's `{base}` and `{head}` become.
 */
export function gitInput(cwd: string, base: string, head: string, deadline = Date.now() + BUDGET_MS, budget = BUDGET_MS): GateInput & { mergeBase: string; headSha: string } {
  const git = gitRunner(cwd, deadline, budget);
  const mb = git(["merge-base", base, head]);
  if (mb.code !== 0 || !mb.out.trim()) throw new Error(`git merge-base ${base} ${head} failed: ${mb.err.trim() || "no common ancestor"}`);
  const mergeBase = mb.out.trim();
  const tip = git(["rev-parse", "--verify", `${head}^{commit}`]);
  if (tip.code !== 0 || !tip.out.trim()) throw new Error(`git rev-parse ${head} failed: ${tip.err.trim()}`);
  const headSha = tip.out.trim();
  const diff = git(["diff", "--raw", "-z", "-M", "--no-ext-diff", mergeBase, headSha, "--"]);
  if (diff.code !== 0) throw new Error(`git diff failed: ${diff.err.trim()}`);
  // `:<old mode> <new mode> <old sha> <new sha> <status>` NUL path NUL per file; a rename (R<score>) has the old path, then the new one
  const parts = diff.out.split("\0");
  const files: FileChange[] = [];
  for (let i = 0; i < parts.length && parts[i]; ) {
    const m = /^:(\d{6}) (\d{6}) \S+ \S+ ([A-Z])\d*$/.exec(parts[i]!);
    const letter = m?.[3];
    const status = letter && STATUS_OF[letter];
    if (!m || !(status || letter === "R")) throw new Error(`git diff reported ${JSON.stringify(parts[i])} for ${parts[i + 1]}`);
    const renamed = letter === "R";
    const path = parts[i + (renamed ? 2 : 1)]!;
    if (!path || (renamed && !parts[i + 1])) throw new Error(`git diff reported ${JSON.stringify(parts[i])} with a missing path`);
    const special = letter !== "D" && [m[1], m[2]].some((mode) => mode === "120000" || mode === "160000");
    files.push({ path, status: status || "modified", ...(renamed ? { previousPath: parts[i + 1]! } : {}), ...(special ? { special: true as const } : {}) });
    i += renamed ? 3 : 2;
  }
  const cache = new Map<string, string | null>();
  return {
    files,
    mergeBase,
    headSha,
    text(path, side) {
      const rev = side === "base" ? mergeBase : headSha;
      const key = `${rev}:${path}`;
      if (cache.has(key)) return cache.get(key)!;
      const r = git(["cat-file", "blob", key]);
      if (r.code !== 0 && !MISSING.test(r.err)) throw new Error(`git cat-file ${key} failed: ${r.err.trim()}`);
      const text = r.code === 0 ? r.out : null;
      cache.set(key, text);
      return text;
    },
  };
}

type Args = { base?: string; head?: string; pr?: string; rules: string; json: boolean };

function parseArgs(argv: string[]): Args | string {
  const a: Args = { rules: RULES_PATH, json: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === "--json") a.json = true;
    else if (flag === "--base" || flag === "--head" || flag === "--pr" || flag === "--rules") {
      const v = argv[++i];
      if (v === undefined || v.startsWith("-")) return `${flag} needs a value (got ${v === undefined ? "nothing" : JSON.stringify(v)})`;
      if (flag === "--rules") a.rules = v;
      else a[flag.slice(2) as "base" | "head" | "pr"] = v;
    } else return `unknown argument ${JSON.stringify(flag)}`;
  }
  if (a.pr !== undefined) {
    if (!/^[1-9]\d*$/.test(a.pr)) return `--pr needs a PR number (got ${JSON.stringify(a.pr)})`;
    if (a.base !== undefined || a.head !== undefined) return "--pr cannot be combined with --base or --head";
    return a;
  }
  if (a.base === undefined || a.head === undefined) return a.base === undefined ? "--base <ref> and --head <sha> are required (or --pr <n>)" : "--head <sha> is required with --base";
  return a;
}

/**
 * The rules file in use as git names it: relative to the repo top level, whatever directory this runs from. Both the path as
 * given (its directory made real) and the file it resolves to are listed, so a symlinked rules file is covered by either name.
 */
function rulesPaths(root: string, cwd: string, rulesFile: string): string[] {
  const named = join(realpathSync(dirname(resolve(cwd, rulesFile))), basename(rulesFile));
  return [...new Set([named, realpathSync(named)].map((p) => relative(root, p)))];
}

/** Whether the base tree (`cwd`) has the owner policy: with it, even a full-send (`areas: []`) base keeps the self rule. */
const hasPolicy = (cwd: string): boolean => existsSync(join(cwd, ".flow", "owner-policy.md"));

/** Judge a change in a git checkout: the base tree is `cwd`, the head is read as data through git, command rules run from the base tree. */
function judgeGit(cwd: string, args: Args, rules: Rules, rulesFile: string, deps: Deps): GateResult {
  const budget = deps.budgetMs ?? budgetMs(rules, deps.runReviewCommands ? { runReviewCommands: true } : {});
  const deadline = Date.now() + budget;
  const git = gitRunner(cwd, deadline, budget);
  const top = git(["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || !top.out.trim()) throw new Error(`git rev-parse --show-toplevel failed: ${top.err.trim() || "not a git repository"}`);
  const root = realpathSync(top.out.trim());
  const input = gitInput(cwd, args.base!, args.head!, deadline, budget);
  const policy = hasPolicy(cwd);
  const trace = isGated(rules, policy) ? closureTrace(root, rules, { budgetMs: Math.min(CLOSURE_MS, Math.max(deadline - Date.now(), 0)) }) : undefined;
  const command = (cmd: string, timeoutMs?: number): CommandHit[] => {
    const argv = substituteCommand(cmd, input.mergeBase, input.headSha);
    const left = deadline - Date.now();
    // Bun reads a timeout of 0 as none, so a non-positive value is the spent budget, never a spawn.
    if (left <= 0) throw new Error(`the ${budget / 1000}s budget is spent`);
    const timeout = Math.min(timeoutMs ?? deps.commandTimeoutMs ?? COMMAND_MS, left);
    if (!(timeout > 0)) throw new Error(`the ${budget / 1000}s budget is spent`);
    const p = Bun.spawnSync({ cmd: argv, cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: timeout, killSignal: "SIGKILL", maxBuffer: 4_000_000, env: baselineEnv() });
    if (p.exitCode === null) throw new Error(`${argv[0]} timed out after ${Math.round(timeout / 100) / 10}s (or printed more than 4 MB)`);
    if (p.exitCode !== 0) throw new Error(`${argv[0]} exited ${p.exitCode}: ${p.stderr.toString().trim().slice(-300)}`);
    return parseHits(p.stdout.toString());
  };
  return ownerGate({ files: input.files, text: input.text, command, ...(trace ? { closure: trace } : {}), ...(deps.runReviewCommands ? { runReviewCommands: true } : {}) }, rules, rulesPaths(root, cwd, rulesFile), { policy });
}

const PR_FETCH_AT_ONCE = 6;

function prChange(f: PrFile): FileChange {
  switch (f.status) {
    case "added":
    case "copied":
      return { path: f.filename, status: "added" };
    case "removed":
      return { path: f.filename, status: "removed" };
    case "modified":
    case "changed":
    case "unchanged":
      return { path: f.filename, status: "modified" };
    case "renamed":
      if (!f.previous_filename) throw new Error(`${f.filename} is renamed but the API gave no previous name`);
      return { path: f.filename, previousPath: f.previous_filename, status: "modified" };
    default:
      throw new Error(`unknown file status ${JSON.stringify(f.status)} for ${f.filename}`);
  }
}

/** Judge a PR through the API, never a checkout: the data kinds only, with `command` rules and the closure check listed as skipped. */
async function judgePr(prNumber: string, rules: Rules, rulesArg: string, deps: Deps, cwd: string): Promise<GateResult> {
  const env = deps.env ?? process.env;
  const need = (name: string): string => {
    const v = env[name];
    if (!v) throw new Error(`${name} is not set (--pr reads the PR through the GitHub API)`);
    return v;
  };
  const token = need("GH_TOKEN");
  const repo = need("REPO");
  const penv: PrEnv = { gh: createGithub({ token, ...(deps.fetch ? { fetch: deps.fetch } : {}) }), repo, prNumber };
  const pr = await getPr(penv);
  const prFiles = await getPrFiles(penv);
  assertFilesComplete(prFiles);
  const mergeBase = await getMergeBase(penv, pr.baseSha, pr.headSha);
  const files = prFiles.map(prChange);
  const extra = rulesArg.startsWith("/") ? [] : [normalizePathEntry(rulesArg)].filter((p): p is string => !!p);
  const skip = "judged at merge";
  const policy = hasPolicy(cwd);
  const shell = { skipCommands: skip, ...(isGated(rules, policy) && closureRoots(rules).length ? { closure: { skipped: skip } } : {}) };
  // The rules read text synchronously, the API is async: a dry run lists what they ask for, those are fetched, then the real run.
  const wanted = new Map<string, { path: string; side: "base" | "head" }>();
  const opts = { policy };
  ownerGate({ files, text: (path, side) => (wanted.set(`${side}\0${path}`, { path, side }), null), ...shell }, rules, extra, opts);
  const fetched = new Map<string, string | null | Error>();
  const list = [...wanted.entries()];
  for (let i = 0; i < list.length; i += PR_FETCH_AT_ONCE)
    await Promise.all(
      list.slice(i, i + PR_FETCH_AT_ONCE).map(async ([key, { path, side }]) => {
        try {
          fetched.set(key, await getFileText(penv, path, side === "base" ? mergeBase : pr.headSha));
        } catch (e) {
          fetched.set(key, e as Error);
        }
      }),
    );
  const text = (path: string, side: "base" | "head"): string | null => {
    const v = fetched.get(`${side}\0${path}`);
    if (v === undefined) throw new Error(`${path} (${side}) was not fetched`);
    if (v instanceof Error) throw v;
    return v;
  };
  return ownerGate({ files, text, ...shell }, rules, extra, opts);
}

/** The whole CLI, returning what it prints and its exit code (exit 0 whenever it printed a result, failed or not). */
export async function run(argv: string[], cwd = process.cwd(), deps: Deps = {}): Promise<{ out: string; err: string; code: number }> {
  const args = parseArgs(argv);
  if (typeof args === "string") return { out: "", err: `owner-gate: ${args}\n`, code: 1 };
  const emit = (r: GateResult) => ({ out: args.json ? `${JSON.stringify(r)}\n` : humanText(r), err: "", code: 0 });
  const rulesFile = args.rules.startsWith("/") ? args.rules : `${cwd}/${args.rules}`;
  // Only ENOENT is "not found": an unreadable file or folder (EACCES, EISDIR) is never taken for absent (Q24, D17).
  let parsed: ReturnType<typeof parseRules>;
  try {
    parsed = parseRules(readFileSync(rulesFile, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return emit(brokenResult(args.rules, `rules file ${args.rules} not found`));
    return emit(failedResult("rules", `rules file ${args.rules} could not be read: ${(e as Error).message}`));
  }
  if (!parsed.ok) return emit(brokenResult(args.rules, parsed.errors.join("; ")));
  if (!parsed.rules.areas.length && !hasPolicy(cwd)) return emit(ownerGate({ files: [], text: () => null }, parsed.rules));
  try {
    return emit(args.pr !== undefined ? await judgePr(args.pr, parsed.rules, args.rules, deps, cwd) : judgeGit(cwd, args, parsed.rules, rulesFile, deps));
  } catch (e) {
    return emit(failedResult(args.pr !== undefined ? "pr" : "git", (e as Error).message));
  }
}

function humanText(r: GateResult): string {
  const lines = [`decision: ${r.decision}`, ...r.reasons.map((x) => `  ${x.rule}: ${x.path}: ${x.message}${x.review ? ` (review: ${x.review})` : ""}`)];
  lines.push(`hit: ${r.hit}`);
  if (r.proofs.length) lines.push(`proofs: ${r.proofs.join(", ")}`);
  if (r.review) lines.push(`review: ${r.review}`);
  for (const b of r.broken) lines.push(`broken: ${b.file}: ${b.message}`);
  for (const f of r.failed ?? []) lines.push(`failed: ${f.rule}: ${f.cause}`);
  for (const k of r.skipped ?? []) lines.push(`skipped: ${k.rule}: ${k.reason}`);
  for (const u of r.unchecked ?? []) lines.push(`unchecked: ${u.file}: ${u.why}`);
  return `${lines.join("\n")}\n`;
}

if (import.meta.main) {
  const r = await run(process.argv.slice(2));
  if (r.out) process.stdout.write(r.out);
  if (r.err) process.stderr.write(r.err);
  process.exit(r.code);
}
