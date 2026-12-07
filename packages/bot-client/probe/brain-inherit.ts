// 289: brain-inheritance probe. Resolves the fork's `extends` brains and checks
// every brain in brains/ (the coder's 290 owns the production tooling).
// Run: npm run probe -- --tree proto brain-inherit.ts resolve brains/soldier-default.json
//      npm run probe -- --tree proto brain-inherit.ts check
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, resolveBrainFile } from "../src/brain-json.ts";

const [mode, file] = process.argv.slice(2);
if (mode !== "resolve" && mode !== "check") {
  console.error("usage: brain-inherit.ts resolve <brain.json> | check");
  process.exit(2);
}

if (mode === "resolve") {
  if (!file) {
    console.error("usage: brain-inherit.ts resolve <brain.json>");
    process.exit(2);
  }
  const resolved = resolveBrainFile(file);
  console.log(`# sources: ${resolved.sources.join(" -> ")}`);
  console.log(`# resolved: ${resolved.hash}`);
  console.log(canonicalJson(resolved.brain));
  process.exit(0);
}

// check: every brain named by roles.json and every brains/*.json.
let failed = 0;
const seen = new Set<string>();
const checkOne = (path: string): void => {
  if (seen.has(path)) return;
  seen.add(path);
  try {
    const resolved = resolveBrainFile(path);
    console.log(`OK   ${path} id=${resolved.brain.id} sources=${resolved.sources.length} resolved=${resolved.hash.slice(0, 12)}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
};
const roles = JSON.parse(readFileSync("brains/roles.json", "utf8")) as Record<string, unknown>;
const walk = (value: unknown): void => {
  if (typeof value === "string" && value.endsWith(".json")) checkOne(join("brains", value.replace(/^brains\//, "")));
  else if (value !== null && typeof value === "object") for (const v of Object.values(value as Record<string, unknown>)) walk(v);
};
walk(roles);
for (const name of readdirSync("brains").filter((n) => n.endsWith(".json") && n !== "roles.json").sort()) checkOne(join("brains", name));
console.log(`checked=${seen.size} failed=${failed}`);
process.exit(failed === 0 ? 0 : 1);
