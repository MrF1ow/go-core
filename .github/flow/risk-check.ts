#!/usr/bin/env bun
// risk-check: does the PR's risk label match its diff against the base blueprint's review areas?
// A changed file under a `review: council` path row needs risk:high, one under `review: raised` at least risk:medium.
// Dependency-free (node:* and Bun only). Flow's setup copies this into a repo as `.github/flow/risk-check.ts`
// (github.ts and owner-gate.ts beside it: the blueprint's parser is the detector's), run by `.github/workflows/policy.yml`
// under `pull_request_target` from the BASE checkout.
//
//   bun risk-check.ts
//
// With GH_TOKEN, REPO and PR_NUMBER set, reads the PR through the API only (injectable fetch for tests).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { changedPaths, getPr, getPrFiles, hasPrEnv, readPrEnv, type PrEnv } from "./github.ts";
import { normalizePathEntry, parseRules, pathMatcher, RULES_PATH } from "./owner-gate.ts";

export { normalizePathEntry, pathMatcher };

export const RISK_LABELS = ["risk:low", "risk:medium", "risk:high"] as const;
export type RiskLabel = (typeof RISK_LABELS)[number];

/** A path row's glob and the globs it excepts. */
export type ReviewRow = { glob: string; except: string[] };
/** The base blueprint's path rows by review level. */
export type ReviewPaths = { council: ReviewRow[]; raised: ReviewRow[] };

/**
 * The path rows' globs of a blueprint by review level, with each row's `except`. `status` and `content` are ignored, so the check
 * can only over-match; a `json_key`, `tests` or `command` row has no paths to read. An invalid blueprint is its first error.
 */
export function reviewPathsFromBlueprint(text: string): ReviewPaths | { error: string } {
  const parsed = parseRules(text);
  if (!parsed.ok) return { error: parsed.errors[0]! };
  const out: ReviewPaths = { council: [], raised: [] };
  for (const a of parsed.rules.areas) {
    if (!a.review || (a.kind !== "paths" && a.kind !== "content")) continue;
    for (const glob of a.paths) out[a.review].push({ glob, except: a.except });
  }
  return out;
}

/** The blueprint of the base checkout `root`, as its review paths; or why there are none (no file, or an invalid one). */
export function readBlueprintReview(root: string): { ok: true; review: ReviewPaths } | { ok: false; message: string } {
  const file = join(root, RULES_PATH);
  if (!existsSync(file)) return { ok: false, message: `no ${RULES_PATH} on the base: run /flow-engineering:setup` };
  const read = reviewPathsFromBlueprint(readFileSync(file, "utf8"));
  return "error" in read ? { ok: false, message: `${RULES_PATH} on the base is invalid: ${read.error}` } : { ok: true, review: read };
}

export function pickRiskLabel(labels: readonly string[]): { ok: true; label: RiskLabel } | { ok: false; message: string } {
  const hits = labels.filter((l): l is RiskLabel => (RISK_LABELS as readonly string[]).includes(l));
  if (!hits.length) return { ok: false, message: "the PR has no risk:low, risk:medium or risk:high label; the deliver skill sets one from the final risk log" };
  if (hits.length > 1) return { ok: false, message: `the PR has more than one risk label (${hits.join(", ")}); keep exactly one` };
  return { ok: true, label: hits[0]! };
}

/** Changed files that fall under any of `rows` (a row's `except` lifts a file), each with the glob that took it. */
export function filesUnderReview(files: readonly string[], rows: readonly ReviewRow[]): { file: string; glob: string }[] {
  const matchers = rows.map((r) => ({ glob: r.glob, match: pathMatcher(r.glob), except: r.except.map(pathMatcher).filter((m): m is (f: string) => boolean => m !== null) }));
  const out: { file: string; glob: string }[] = [];
  for (const file of files) {
    const hit = matchers.find((m) => m.match?.(file) && !m.except.some((e) => e(file)));
    if (hit) out.push({ file, glob: hit.glob });
  }
  return out;
}

/**
 * A filled `## Council` section: a score table cell (`n/10` or `no score`) and an `Ended:` line that is not still
 * template placeholders (`<…>`).
 */
export function councilSectionFilled(body: string): boolean {
  const start = body.search(/^## Council\b/m);
  if (start < 0) return false;
  const tail = body.slice(start);
  const next = tail.slice(1).search(/^## /m);
  const section = next >= 0 ? tail.slice(0, next + 1) : tail;
  if (!/(^|\|)\s*(\d+\/10|no score)\b/im.test(section)) return false;
  const ended = section.match(/^Ended:\s*(.+)$/m);
  if (!ended) return false;
  return !/<[^>]+>/.test(ended[1]!);
}

export interface RiskRuleResult {
  name: string;
  pass: boolean;
  detail?: string;
}

export function evaluateRiskRules(o: {
  review: ReviewPaths;
  labels: readonly string[];
  changed: readonly string[];
  body: string;
}): RiskRuleResult[] {
  const rules: RiskRuleResult[] = [];
  const label = pickRiskLabel(o.labels);
  rules.push({
    name: "risk label",
    pass: label.ok,
    detail: label.ok ? undefined : label.message,
  });
  if (!label.ok) return rules;

  const council = filesUnderReview(o.changed, o.review.council)[0];
  const raised = filesUnderReview(o.changed, o.review.raised)[0];
  const need = council ? ("high" as const) : raised ? ("medium" as const) : undefined;
  const labelOk = need === undefined || label.label === "risk:high" || (need === "medium" && label.label === "risk:medium");
  const hit = council ?? raised;
  rules.push({
    name: "review areas",
    pass: labelOk,
    detail: labelOk
      ? undefined
      : `changed file ${hit!.file} is under a review: ${need === "high" ? "council" : "raised"} path (${hit!.glob}); the label must be ${need === "high" ? "risk:high" : "risk:medium or risk:high"}, not ${label.label}`,
  });

  if (label.label === "risk:high") {
    const filled = councilSectionFilled(o.body);
    rules.push({
      name: "Council section",
      pass: filled,
      detail: filled ? undefined : "risk:high PRs need a filled ## Council section in the body (scores and a real Ended: line)",
    });
  }

  return rules;
}

/** Whole PR check: `root` is the base checkout. Never throws on rule failures; the exit code is in the result. */
export async function prRiskCheck(opts: { root: string; env: PrEnv }): Promise<{ code: 0 | 1; lines: string[] }> {
  const read = readBlueprintReview(opts.root);
  if (!read.ok) return { code: 1, lines: [`FAIL review areas: ${read.message}`] };
  const pr = await getPr(opts.env);
  const changed = changedPaths(await getPrFiles(opts.env));
  const rules = evaluateRiskRules({ review: read.review, labels: pr.labels, changed, body: pr.body });
  const lines = rules.map((r) => `${r.pass ? "PASS" : "FAIL"} ${r.name}${r.detail ? `: ${r.detail}` : ""}`);
  const code = rules.every((r) => r.pass) ? 0 : 1;
  return { code, lines };
}

if (import.meta.main) {
  if (!hasPrEnv()) {
    console.error("risk-check: GH_TOKEN, REPO and PR_NUMBER are required");
    process.exit(1);
  }
  try {
    const r = await prRiskCheck({ root: process.cwd(), env: readPrEnv() });
    for (const l of r.lines) console.log(l);
    process.exit(r.code);
  } catch (e) {
    console.error(`risk-check: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
