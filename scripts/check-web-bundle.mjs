import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const which = process.argv[2];
const failures = [];

if (which === "web") checkWeb();
else if (which === "solo") checkSolo();
else {
  console.error("usage: node scripts/check-web-bundle.mjs <web|solo>");
  process.exit(1);
}

if (failures.length) {
  for (const line of failures) console.error(line);
  process.exit(1);
}
console.log(`check:${which} ok`);

function checkWeb() {
  checkSharedSources();
  checkBrains();
  const js = readFileSync("dist/web/client.js", "utf8");
  const meta = JSON.parse(readFileSync("dist/web/meta.json", "utf8"));
  for (const name of ["createArenaHost", "EngineWsServer", "memoryPair", "compileGame", "preloadGameFiles"]) {
    if (js.includes(name)) failures.push(`web client.js contains ${name}`);
  }
  for (const input of Object.keys(meta.inputs ?? {})) {
    if (input.includes("src/server/") || input.includes("conveyor-engine-transport-ws") || input.includes("conveyor-engine-world") || input.includes("conveyor-engine-assets")) {
      failures.push(`web bundle input ${input}`);
    }
  }
}

/**
 * The deployed tree carries every `brains/*.json` byte-identically; the default
 * brain must also carry the P1 policy (a doctrine-only copy cannot plan).
 * @why The host serves dist/web and the bot loads brains/<file> from its cwd;
 *      a build that omits or staleness-copies the directory is a silent
 *      "seat cannot start" deployment.
 */
function checkBrains() {
  const dir = "brains";
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const src = readFileSync(join(dir, name), "utf8");
    const built = join("dist/web/brains", name);
    if (!existsSync(built)) {
      failures.push(`${built}: missing (npm run build)`);
      continue;
    }
    if (readFileSync(built, "utf8") !== src) failures.push(`${built}: stale copy (npm run build)`);
  }
  const defaultBrain = "dist/web/brains/soldier-default.json";
  if (!existsSync(defaultBrain)) return;
  let brain;
  try {
    brain = JSON.parse(readFileSync(defaultBrain, "utf8"));
  } catch (err) {
    failures.push(`${defaultBrain}: invalid JSON (${err instanceof Error ? err.message : String(err)})`);
    return;
  }
  if (brain.v !== 1) failures.push(`${defaultBrain}: v must be 1`);
  if (!brain.policy?.actions?.length || !brain.policy?.goals?.length) {
    failures.push(`${defaultBrain}: no policy (a doctrine-only brain cannot plan)`);
  }
}

function checkSharedSources() {
  for (const file of ["src/shared/wire.ts", "src/shared/bot-protocol.ts"]) {
    const text = readFileSync(file, "utf8");
    if (text.includes("node:")) failures.push(`${file} contains a node: specifier`);
    if (text.includes("require(")) failures.push(`${file} contains require(`);
    if (text.includes("readFileSync")) failures.push(`${file} contains readFileSync`);
    if (text.includes('from "ws"') || text.includes("from 'ws'")) failures.push(`${file} imports ws`);
  }
}

function checkSolo() {
  checkSharedSources();
  const js = readFileSync("dist/solo/client.js", "utf8");
  const html = readFileSync("dist/solo/index.html", "utf8");
  const meta = JSON.parse(readFileSync("dist/solo/meta.json", "utf8"));
  if (js.includes("node:")) failures.push("solo client.js contains a node: specifier");
  if (js.includes("require(")) failures.push("solo client.js contains require(");
  if (js.includes("process.env")) failures.push("solo client.js contains process.env");
  // ArrayBuffer.isView contains the letters Buffer. A word boundary keeps that
  // and still rejects Node's Buffer.from / Buffer.alloc.
  if (/(?<![A-Za-z0-9_$])Buffer\./.test(js)) failures.push("solo client.js contains Buffer.");
  if (js.includes("readFileSync")) failures.push("solo client.js contains readFileSync");
  if (js.includes("new WebSocket(")) failures.push("solo client.js contains new WebSocket(");
  if (js.includes('"/assets/') || js.includes('"/arena.json"')) failures.push("solo client.js contains an absolute asset or arena.json path");
  if (html.includes('"/assets/') || html.includes('"/arena.json"')) failures.push("solo index.html contains an absolute asset or arena.json path");
  for (const input of Object.keys(meta.inputs ?? {})) {
    if (input.includes("src/server/auth/")) failures.push(`solo bundle input ${input}`);
  }
}
