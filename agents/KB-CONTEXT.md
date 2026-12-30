# Context & scope

> The arena in one page: what surrounds it, what crosses each boundary, and where
> authority sits. The layers own the state and the flows; this view only names
> the edges.

*Last verified: 2026-12-30 @ 4be44fa.*

## External boundaries

| Boundary | What it is | Crosses in | Crosses out |
|---|---|---|---|
| Kernel (`conveyor-engine-*`) | The engine packages the host and client build on: world store, replication, interpolation | Host commits and replicated poses; client interpolation (`shared §13.1`) | Snapshots and commits; the kernel owns no gameplay rule |
| Browser client (`src/client/`) | The Three.js page that renders the host's snapshots and predicts its own pawn | Snapshots, health, claims, `msg` batches (`shared §2`) | Input, use, fire and grenade frames (`client §2`) |
| Host (`src/server/`) | The authoritative 20 Hz plant: movement, doors, health, pickups, snapshots; the 494 first-class NPC seat and the 495 launcher | Client/bot frames; manifest and bake inputs (`host §2`) | Snapshots and health/claims/msg frames (`host §10`); the launcher spawns the 8 NPC `ce-bot` children |
| Bot client (`packages/bot-client/`) | The headless seat driven by the brain, the command host and the live probes; the 495 launcher runs 8 of these instances as the host NPCs | Welcome and snapshots; `CE_TOKEN`/`CE_BRAIN` (`bot §1`) | Input, use, fire, claim frames (`bot §5`) |
| blueprint-scene | The scene bake that turns the Inkscape sources into runtime placements | GLBs and baked placements (`shared §13.2`) | `web/game/*.placements.json`, bounds, spawn points |
| dsh web | The agent harness this KB is written for — a developer surface, not a runtime participant | Tasks, prompts, repository edits | Reports and commits; no socket in the match |

The runtime is **server-authoritative**: the host owns movement, doors, health and
pickups; the client predicts only the camera and its own visual step; the shared
contract is `src/shared/` (`shared §13`). The host's 8 NPCs are the 495 launcher's
`ce-bot` children (the same bot-client stack, not a second host brain). The kernel
is named, not modeled: its types are the boundary, not a layer in this KB.

## Trust boundary

Inbound client→host frames are **untrusted** and parsed once by
`parseArenaFrame` (`shared §2`); host→client snapshots are **trusted but not
validated** — `asSnapshot` is the client's only gate. Scopes gate the privileged
paths (`scene-graph`, `qa`, `teleport`). The QA token opens the browser QA seat;
the 495 NPC launcher uses `ARENA_NPC_TOKEN_FILE` (the bot-role NPC token), and
the host's auth-claim role wins over the hello role; the two seats are distinct.

## Context and containers

The authoring tools (blueprint-scene, dsh web) are outside the runtime; the host,
the browser and the bot share one WebSocket protocol, and the host is the only
process that commits to the kernel.

```mermaid
flowchart LR
  subgraph Authoring["authoring"]
    BP["blueprint-scene bake"]
    DSH["dsh web (agents)"]
  end
  subgraph Runtime["runtime"]
    H["host (node, 20 Hz)"]
    B["browser client"]
    BOT["bot client"]
    K["kernel: EngineWsServer / EngineClient"]
  end
  BP -->|"web/game placements, bounds, GLBs"| H
  H -->|"dist/web static"| B
  H <-->|"snapshots / input, use, fire"| B
  H <-->|"snapshots / input, use, claim"| BOT
  H -->|"spawns 8 ce-bot NPC instances"| BOT
  H -->|"commit + replication envelopes"| K
  K -->|"interpolated poses"| B
  DSH -.->|"tasks, repo edits"| H
```

Read next: `KB-DEPLOYMENT.md` for the processes and ports; `KB-INDEX.md` for the
layer halves; the matrix in `KB-TRACE.md` for the row-level links.
