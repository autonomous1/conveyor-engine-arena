// 307 fixture: the pursuit no-progress rule on recorded trails.
// The live wedge (306-aggr3, seat 5): ~1 m/s sliding between walls 49.19 and 55.89
// at z -20..-22 — path large, net tiny. A real approach has both large; a jamb
// squeeze walks too little to count.
import { pursuitStalled } from "../src/brain.ts";

type P = { x: number; z: number; at: number };
const trail = (pts: Array<[number, number]>, stepMs = 1000): P[] =>
  pts.map(([x, z], i) => ({ x, z, at: i * stepMs }));

const cases: Array<{ name: string; samples: P[]; want: boolean }> = [
  {
    name: "corner-slide-6s",
    samples: trail([[49.2, -21.9], [52.0, -21.9], [49.4, -21.9], [52.3, -21.9], [49.6, -22.0], [52.5, -22.0], [49.9, -21.9]]),
    want: true,
  },
  {
    name: "corner-6m-amplitude",
    samples: trail([[49.2, -21.9], [55.9, -21.9], [49.3, -22.0], [55.7, -21.8], [49.5, -21.9], [55.8, -22.0], [52.0, -21.9]]),
    want: true,
  },
  {
    name: "approach-6s",
    samples: trail([[49, -21], [50, -21], [51, -20.5], [52.5, -20], [54, -19.6], [55, -19.4], [56, -19.3]]),
    want: false,
  },
  {
    name: "jamb-squeeze-1m",
    samples: trail([[49.2, -21.9], [49.5, -21.9], [49.2, -22.0], [49.6, -22.0], [49.3, -21.9], [49.5, -21.9], [49.4, -21.9]]),
    want: false,
  },
  {
    name: "too-short-window",
    samples: trail([[49.2, -21.9], [52.0, -21.9], [49.4, -21.9]]),
    want: false,
  },
];

let fails = 0;
for (const c of cases) {
  const now = c.samples[c.samples.length - 1]!.at;
  const got = pursuitStalled(c.samples, now, 6000, 3, 0.5);
  const ok = got === c.want;
  if (!ok) fails += 1;
  console.log(`WEDGE ${ok ? "ok" : "FAIL"} case=${c.name} stalled=${got} want=${c.want}`);
}
console.log(`WEDGE result ${fails === 0 ? "PASS" : "FAIL"} cases=${cases.length} fails=${fails}`);
process.exit(fails === 0 ? 0 : 1);
