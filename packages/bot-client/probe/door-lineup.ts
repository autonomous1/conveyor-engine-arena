// 308 fixture: the door approach's stall rule. The stand is fixed, so the metric
// is DISTANCE CLOSURE over 6 s (a 0.5 m improvement); the wall slide at ~0.3 m/s
// (307-match10: cbake-wall-24/25/27, x -23..-31, z 23..30) never improves.
import { approachStalled } from "../src/brain.ts";

type D = { d: number; at: number };
const trail = (ds: number[], stepMs = 600): D[] => ds.map((d, i) => ({ d, at: i * stepMs }));

const cases: Array<{ name: string; samples: D[]; want: boolean }> = [
  {
    name: "door-corner-slide",
    samples: trail([3.0, 3.1, 2.9, 3.05, 2.95, 3.1, 3.0, 3.02, 2.98, 3.04, 3.0]),
    want: true,
  },
  {
    name: "straight-approach",
    samples: trail([8.0, 7.4, 6.9, 6.1, 5.2, 4.4, 3.6, 2.8, 2.1, 1.6, 1.2]),
    want: false,
  },
  {
    name: "close-jamb",
    samples: trail([0.4, 0.45, 0.38, 0.42, 0.4, 0.44, 0.39, 0.41, 0.42, 0.4, 0.41]),
    want: false,
  },
  {
    name: "short-window",
    samples: trail([3.0, 3.1, 2.9]),
    want: false,
  },
];

let fails = 0;
for (const c of cases) {
  const now = c.samples[c.samples.length - 1]!.at;
  const got = approachStalled(c.samples, now, 6000, 0.5);
  const ok = got === c.want;
  if (!ok) fails += 1;
  console.log(`DOOR ${ok ? "ok" : "FAIL"} case=${c.name} stalled=${got} want=${c.want}`);
}
console.log(`DOOR result ${fails === 0 ? "PASS" : "FAIL"} cases=${cases.length} fails=${fails}`);
process.exit(fails === 0 ? 0 : 1);
