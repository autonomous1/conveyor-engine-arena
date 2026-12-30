# Deployment view

> The processes, ports, environment and static trees a running arena needs, and
> which of them the agent harness touches. Text only: no server is started here.

*Last verified: 2026-12-30 @ 4be44fa.*

## Processes and trees

| Process / tree | Entry | Port / path | Environment | Lifetime |
|---|---|---|---|---|
| Host | `node dist/server/main.js` (built by `npm run build`; `npm start`) | `127.0.0.1:4173`, `PORT` overrides | `PORT`; `ARENA_NPC_TOKEN_FILE`; `ARENA_NO_NPCS`/`--no-npcs`; `ARENA_NPC_LOG_FILE`; `ARENA_LIVE_BLOCKED` | Operator-owned; restarts between trials; launches 8 NPC `ce-bot` children by default |
| Browser | `dist/web/client.js` served by the host, same-origin WS | `dist/web/` | none | One page per player; no re-boot path (`client §1`) |
| Bot | `packages/bot-client` CLI/probes (`npm run probe`); the host's 8 NPC `ce-bot` children | repo-root cwd (`bot §1`); `packages/bot-client/dist/ce-bot.mjs` for the launcher | `CE_TOKEN`/`~/.config/ce-arena/qa-token.pem`; the NPC token; `CE_BRAIN`; `--role qa`/`bot` | One seat per run; clean `close()`; the host launcher restarts a child that exits |
| dsh web | The agent GUI | local harness port (e.g. `127.0.0.1:3080`); no match traffic | harness session id | The development session, not a runtime participant |
| Static arena | Hand-edited manifest + baked placements | `web/game/`, `web/assets/models` | none | Boot-only; `loadArena()` (`host §1`) |
| Served web | Build output | `dist/web/`, `dist/web/brains/` (shipped from `brains/`) | none | Rebuilt by the operator/coder, never by the bot lane (D19) |
| Auth | `src/server/auth/` tokens; `/arena.json` | same host | token file, scopes | Per connection; revocation list 5 s throttle (`host §13.2`) |
| CI | `npm test` + `modev:check` | repo | — | Push/PR and every two hours |

The bot lane never builds `dist/` (D19): it attaches to the operator's host or
uses `--no-build`, because the coder's scoped tests read the same directory. The
host's `npm run build` now includes `build:bot` (495), so the operator/coder
builds `packages/bot-client/dist/ce-bot.mjs` before the launcher starts the 8 NPC
children. The full build currently reaches build:server/build:bot/build:client
then stops at the pre-existing `check:web` default-brain gate (brains/soldier-default.json
is a doctrine-only extends:base overlay); build:bot/build:server pass. The scene
bake is an authoring step (`npm run bake:scene` → blueprint-scene); it writes
`web/game/*.placements.json` and is not part of a live trial.

## Deployment

```mermaid
flowchart LR
  subgraph Dev["developer"]
    DSH["dsh web"]
  end
  subgraph Host["host :4173 / PORT"]
    S["dist/server/main.js"]
    W["dist/web (client.js, brains/)"]
    G["web/game + assets"]
  end
  subgraph Clients["clients"]
    B["browser"]
    P["bot (packages/bot-client)"]
  end
  DSH -.->|"edits, tasks"| S
  S -->|"serves"| W
  S -->|"loads"| G
  B <-->|"WS: snapshots / input"| S
  P <-->|"WS + qa/NPC token"| S
  S -->|"spawns 8 ce-bot NPC-role children"| P
```

The host is the only process that listens; the browser and the bot connect to
the operator's host. The 495 launcher spawns the 8 NPC `ce-bot` children as
clients; `--no-npcs`/`ARENA_NO_NPCS` leaves the seats idle and a missing NPC token
halts the launcher with the host still up. A dead host is a stop, not a retry
loop (`bot §1`).

Read next: `KB-CONTEXT.md` for the boundaries; `shared §2` for the wire; the
`host §10` snapshot path for the backpressure rules.
