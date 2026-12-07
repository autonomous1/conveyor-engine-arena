// The production brain-inheritance tools: `resolve <file>` prints the chain, the
// canonical hash and the resolved brain; `check` resolves every brain the role
// map and `brains/` name. The 289 prototype (`probe/brain-inherit.ts`) is the
// reference; this is the tracked surface `brains/README.md` documents.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, loadRoles, resolveBrainFile } from "../packages/bot-client/src/brain-json.ts";

const [mode, file] = process.argv.slice(2);
if (mode !== "resolve" && mode !== "check") {
  console.error("usage: scripts/brains.ts resolve <brain.json> | check");
  process.exit(2);
}

if (mode === "resolve") {
  if (!file) {
    console.error("usage: scripts/brains.ts resolve <brain.json>");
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
for (const row of Object.values(loadRoles().brains)) checkOne(row.path);
for (const name of readdirSync("brains").filter((n) => n.endsWith(".json") && n !== "roles.json").sort()) checkOne(join("brains", name));
console.log(`checked=${seen.size} failed=${failed}`);
process.exit(failed === 0 ? 0 : 1);
