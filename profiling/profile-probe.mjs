#!/usr/bin/env node
// 514: profile the 512 8-worker/child command-suite parent + workers against
// the operator's host. Spawns the combined --npc --teams a,b shell, waits for
// SHELL seats=, drives a stage through stdin, and records:
//   - every stdout/console row and byte (514-console-<stage>-<stamp>.log)
//   - per-process CPU of the command-suite parent and its worker children
//     (514-profile-<stage>-<stamp>.log; /proc utime+stime)
//   - one Node CPU profile per process in --cpu-dir (NODE_OPTIONS=--cpu-prof)
// It never starts, stops, or touches the host (operator-owned, --attach).
//
// node profiling/profile-probe.mjs --stage wander --duration 30 --url ws://127.0.0.1:4173
//   [--stage idle|wander|hunt] [--label 514-before-wander] [--cpu-dir ...]
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, appendFileSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "./lib/util.mjs";

const args = parseArgs(process.argv.slice(2), { stage: "wander", duration: 30, url: "ws://127.0.0.1:4173" });
const stage = String(args.stage);
const durationMs = Math.max(1, Number(args.duration)) * 1000;
const url = String(args.url);
const label = String(args.label ?? `514-${stage}`);
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const root = process.cwd();
const logDir = join(root, "plan", "dsh-tasks", "logs");
const cpuDir = resolve(args.cpuDir ?? join(logDir, "514-cpu", `${label}-${stamp}`));
const consolePath = join(logDir, `514-console-${stage}-${stamp}.log`);
const profilePath = join(logDir, `514-profile-${stage}-${stamp}.log`);
mkdirSync(cpuDir, { recursive: true });
mkdirSync(logDir, { recursive: true });
const qa = process.env.CE_TOKEN?.trim() || (existsSync(join(homedir(), ".config", "ce-arena", "qa-token.pem"))
  ? readFileSync(join(homedir(), ".config", "ce-arena", "qa-token.pem"), "utf8").trim() : "");
const npcFile = process.env.ARENA_NPC_TOKEN_FILE?.trim()
  || (existsSync(join(root, "plan", "dsh-tasks", "logs", "npc-token.pem")) ? join(root, "plan", "dsh-tasks", "logs", "npc-token.pem") : "")
  || (existsSync(join(homedir(), ".config", "ce-arena", "npc-token.pem")) ? join(homedir(), ".config", "ce-arena", "npc-token.pem") : "");
if (!qa) { console.error("no QA token"); process.exit(2); }
const child = spawn(process.execPath, [
  "--import", "./scripts/probe-register.mjs",
  "packages/bot-client/probe/command-suite.ts",
  "--shell", "--attach", url,
  "--npc", "--teams", "a,b",
  "--label", label,
], {
  cwd: root,
  env: {
    ...process.env,
    BOT_CLIENT_TREE: "proto",
    CE_TOKEN: qa,
    ...(npcFile ? { ARENA_NPC_TOKEN_FILE: npcFile } : {}),
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --cpu-prof --cpu-prof-dir=${cpuDir}`.trim(),
    CE_WORKER_SHUTDOWN_MS: "3000",
  },
  stdio: ["pipe", "pipe", "pipe"],
});
console.log(`[profile-probe] label=${label} stage=${stage} url=${url} pid=${child.pid} cpu=${cpuDir}`);
const HZ = 100;
const readProcCpu = (pid) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/);
    return { ppid: Number(rest[1]), ticks: Number(rest[11]) + Number(rest[12]) };
  } catch { return undefined; }
};
const family = (line) => {
  if (/ SEND seat=/.test(line)) return "SEND";
  if (/ OBS t=/.test(line)) return "OBS";
  if (/SHELL /.test(line)) return "SHELL";
  if (/shell\[\d+\]/.test(line)) return "shell[worker]";
  if (/ COLLIDE /.test(line)) return "COLLIDE";
  if (/ CONTACT /.test(line)) return "CONTACT";
  if (/ FOLLOWER /.test(line)) return "FOLLOWER";
  if (/ WALL /.test(line)) return "WALL";
  if (/ STUCK /.test(line)) return "STUCK";
  return "other";
};
const counts = {};
let consoleLines = 0, consoleBytes = 0;
let ready = false;
let buffer = "";
let stageStart = 0, stageEnd = 0;
const samples = new Map();
const snapshot = async (phase) => {
  const out = [];
  const pids = new Set([child.pid]);
  // direct children of the command-suite parent (the worker children)
  try {
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      const row = readProcCpu(Number(name));
      if (row?.ppid === child.pid) pids.add(Number(name));
    }
  } catch { /* /proc unavailable */ }
  for (const pid of pids) {
    const row = readProcCpu(pid);
    if (!row) continue;
    const prev = samples.get(pid);
    samples.set(pid, { ticks: row.ticks, at: Date.now() });
    out.push({ pid, ticks: row.ticks, delta: prev ? row.ticks - prev.ticks : 0, at: Date.now() });
  }
  const line = `phase=${phase} at=${new Date().toISOString()} ` + out.map((r) => `pid=${r.pid}:ticks=${r.ticks}:delta=${r.delta}`).join(" ");
  appendFileSync(profilePath, `${line}\n`);
  console.log(`[profile-probe] ${line}`);
};
const send = (text) => {
  child.stdin?.write(`${text}\n`);
  console.log(`[profile-probe] send ${text}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const parseLine = (line) => {
  buffer += line;
  consoleLines += 1;
  consoleBytes += Buffer.byteLength(line, "utf8");
  const fam = family(line);
  counts[fam] = (counts[fam] ?? 0) + 1;
  if (!ready && line.includes("SHELL seats=")) {
    ready = true;
    stageStart = Date.now();
    void runStage();
  }
};
child.stdout?.on("data", (chunk) => {
  const text = chunk.toString("utf8");
  appendFileSync(consolePath, text);
  for (const line of text.split("\n")) if (line.length > 0) parseLine(line);
});
child.stderr?.on("data", (chunk) => {
  const text = chunk.toString("utf8");
  if (text.trim().length > 0) appendFileSync(consolePath, `[stderr] ${text}`);
});
child.on("exit", (code) => {
  console.log(`[profile-probe] console lines=${consoleLines} bytes=${consoleBytes} families=${JSON.stringify(counts)}`);
  console.log(`[profile-probe] console=${consolePath}`);
  console.log(`[profile-probe] profile=${profilePath} cpu=${cpuDir}`);
  console.log(`[profile-probe] exit=${code}`);
});
async function runStage() {
  await wait(1000);
  await snapshot("stage-start");
  if (stage === "idle") {
    await wait(durationMs);
  } else if (stage === "wander") {
    send("team npc wander 2");
    await wait(durationMs);
  } else if (stage === "hunt" || stage === "combined") {
    send("team npc wander 2");
    send("team a arm");
    send("team b arm");
    await wait(20_000);
    send("team a reload");
    send("team b reload");
    await wait(10_000);
    send("team a hunt 1");
    send("team b hunt 1");
    await wait(durationMs);
  } else {
    console.error(`unknown stage ${stage}`);
  }
  stageEnd = Date.now();
  await snapshot("stage-end");
  send("status");
  await wait(2000);
  send("q");
  // The shell may linger while the operator observer is connected; give it
  // time to leave the host, then end the driver's child.
  await wait(20_000);
  if (child.exitCode === null) {
    console.log("[profile-probe] force-kill after q timeout");
    child.kill();
  }
  const families = Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(" ");
  console.log(`[profile-probe] stage=${stage} ms=${stageEnd - stageStart} console lines=${consoleLines} bytes=${consoleBytes} families ${families}`);
}
child.on("error", (err) => { console.error(`[profile-probe] spawn error ${err.message}`); process.exit(1); });
child.on("close", () => { /* exit handler prints */ });
