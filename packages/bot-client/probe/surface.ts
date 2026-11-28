// The command module a probe dispatches: exactly one, the proto fork.
//
// The pre-P1 probe command copy is retired (task 244): it called `runMission`
// without a `policy`, so on the P1 brain every dispatch threw `brain policy
// missing: the combat vocabulary is JSON (P1)`. A retired name is refused with a
// message that names the replacement; it never silently falls back.
//
// The module is loaded by path, so `surface=proto` is the branch's `commands.ts`
// whatever the plumbing tree is; the tree switch (`--tree`) picks the plumbing.
import type { CommandHost, CreateCommandHostOptions, CommandResult } from "../src/commands.ts";

export type { CommandHost, CreateCommandHostOptions, CommandResult };

export const SURFACES = {
  proto: "packages/bot-client/proto/commands.ts",
} as const;

export type SurfaceName = keyof typeof SURFACES;

/** Names that used to be surfaces and now fail loudly instead of running. */
export const RETIRED_SURFACES = ["probe"] as const;

/** `--surface` values the help text offers. */
export const SURFACE_USAGE = "proto";

/**
 * The refusal for a retired surface name, or undefined for a name that was never
 * a surface.
 * @post The message names the retirement and the replacement.
 */
export function retiredSurface(name: string): string | undefined {
  if (name !== "probe") return undefined;
  return "surface \"probe\" is retired: the pre-P1 probe command copy had no policy (-> "
    + "\"brain policy missing: the combat vocabulary is JSON (P1)\"); use --surface proto (task 244)";
}

/** Both surfaces expose the same command-host factory. */
export type SurfaceModule = { createCommandHost: (options: CreateCommandHostOptions) => CommandHost };

/**
 * Load the one named surface lazily.
 * @post A retired name throws the retirement message; an unknown name throws
 *       naming the valid set; the module path is the fork's `commands.ts`.
 */
export async function loadSurface(name: string): Promise<{ path: string; mod: SurfaceModule }> {
  const retired = retiredSurface(name);
  if (retired) throw new Error(retired);
  const path = SURFACES[name as SurfaceName];
  if (!path) throw new Error(`unknown surface: ${name} (${SURFACE_USAGE})`);
  const rel = `../${path.replace("packages/bot-client/", "")}`;
  return { path, mod: (await import(rel)) as SurfaceModule };
}
