/**
 * Task 329 R1 — the typed navigation failures.
 *
 * The seam's failures are data, not branches: the brain gets one of these
 * reasons and decides to retry the step once or return to the planner. The
 * names are the research §4 vocabulary (`no-path`, `blocked`, `busy`, `timeout`,
 * `door-shut`, `token-timeout`).
 */
// ARCHITECTURE: The navigation seam's failure vocabulary.
// Wiring: `nav/navigate.ts` returns a step whose `failure` is one of these; the brain's step loop logs it and applies the one-retry policy.
// Order: no state; the reason is assigned at the seam's failure point.
// Invariants: a failed crossing releases its portal token before the failure is reported (the seam's `fail` does both).
export type NavFailureReason =
  | "no-path"
  | "blocked"
  | "busy"
  | "timeout"
  | "door-shut"
  | "token-timeout";

/** One seam failure: the typed reason plus the optional phase detail for the log. */
export type NavFailure = {
  reason: NavFailureReason;
  /** The phase the seam was in; for the log, not for control flow. */
  detail?: string;
};

/** One constructor for the seam's failure log line. */
export function failureLine(seat: number | undefined, doorId: string, failure: NavFailure): string {
  const detail = failure.detail === undefined ? "" : ` phase=${failure.detail}`;
  return `NAV fail seat=${seat ?? "?"} door=${doorId} reason=${failure.reason}${detail}`;
}
