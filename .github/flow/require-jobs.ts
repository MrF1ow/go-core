#!/usr/bin/env bun
// The `policy` job's aggregation: the one required check, which waits for the other policy jobs. Replaces the shell loop
// in Foodable's policy.yml (MrF1ow/foodable, PR #230) with a testable script. Dependency-free (node:* and Bun only);
// flow's setup copies it into a repo as `.github/flow/require-jobs.ts`. Don't edit the copy: setup overwrites it.
//
//   NEEDS='<toJSON(needs)>' bun require-jobs.ts <job> [<job>…]
//
// A required job that is missing, skipped, failed or cancelled fails the check: a required check that is skipped counts
// as passing, so `policy` must not let a skipped dependency through.

export type Needs = Record<string, { result?: string }>;

export function requireJobs(needs: Needs, required: readonly string[]): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  for (const name of required) {
    const result = needs[name]?.result ?? "missing";
    if (result !== "success") lines.push(`::error::${name} finished as '${result}', not 'success'`);
  }
  return { ok: lines.length === 0, lines };
}

if (import.meta.main) {
  const required = process.argv.slice(2);
  let needs: Needs;
  try {
    needs = JSON.parse(process.env.NEEDS ?? "") as Needs;
    if (needs === null || typeof needs !== "object" || Array.isArray(needs)) throw new Error("not an object");
  } catch {
    console.error("::error::NEEDS is not set to the JSON of the job's needs (${{ toJSON(needs) }})");
    process.exit(1);
  }
  if (required.length === 0) {
    console.error("::error::usage: require-jobs.ts <job> [<job>…]");
    process.exit(1);
  }
  const r = requireJobs(needs, required);
  for (const l of r.lines) console.log(l);
  if (r.ok) console.log(`ok: ${required.join(", ")} finished as 'success'`);
  process.exit(r.ok ? 0 : 1);
}
