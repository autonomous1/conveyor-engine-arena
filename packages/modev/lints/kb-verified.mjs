// ARCHITECTURE: every KB content file carries a `Last verified` anchor (date +
// commit) so staleness is visible; a file older than the window is a finding.
// Wiring: check.mjs; the KB files themselves carry the line.
// Invariants: the marker is `*Last verified: YYYY-MM-DD @ <commit>.*`; the age
// window is MAX_AGE_DAYS and only it moves.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export const id = "kb-verified";
export const description = "every KB content file has a recent `Last verified` anchor";

const MAX_AGE_DAYS = 120;
const MARKER = /\*Last verified: (\d{4})-(\d{2})-(\d{2}) @ ([0-9a-f]{7,40})\.\*/;

export function run(root) {
  const dir = path.join(root, "agents");
  const files = readdirSync(dir)
    .filter(
      (file) =>
        /^(host|shared|client)-(?:flow|model)\.md$/.test(file) ||
        file === "bot-kb.md" ||
        (/^KB-.*\.md$/.test(file) && file !== "KB-TRACE.md"),
    )
    .sort();
  const findings = [];
  const now = Date.now();
  for (const file of files) {
    const text = readFileSync(path.join(dir, file), "utf8");
    const match = MARKER.exec(text);
    if (!match) {
      findings.push({ file: `agents/${file}`, line: 1, message: "no `*Last verified: YYYY-MM-DD @ <commit>.*` anchor" });
      continue;
    }
    const at = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    const days = Math.floor((now - at) / 86_400_000);
    if (days > MAX_AGE_DAYS) {
      findings.push({ file: `agents/${file}`, line: 1, message: `last verified ${days} days ago (> ${MAX_AGE_DAYS}); re-run the KB audit` });
    }
  }
  return findings;
}
