# Deployment view

> The processes, ports, environment and static trees a running arena needs, and
> which of them the agent harness touches. Text only: no server is started here.

*Last verified: 2026-12-05 @ a5d6c6b.*

## Processes and trees

| Process / tree | Entry | Port / path | Environment | Lifetime |
|---|---|---|---|---|
| Host | `node dist/server/main.js` (built by `npm run build`; `npm start`) | `127.0.0.1:4173`, `PORT` overrides | `PORT` | Operator-owned; restarts between trials |
| Browser | `dist/web/client.js` served by the host, same-origin WS | `dist/web/` | none | One page per player; no re-boot path (`client §1`) |
| Bot | `packages/bot-client` CLI and probes (`npm run probe`) | repo-root cwd (`bot §1`) | `CE_TOKEN` or `~/.config/ce-arena/qa-token.pem`; `CE_BRAIN`; `--role qa` | One seat per run; clean `close()` |
| dsh web | The agent GUI | local harness port (e.g. `127.0.0.1:3080`); no match traffic | harness session id | The development session, not a runtime participant |
| Static arena | Hand-edited manifest + baked placements | `web/game/`, `web/assets/models` | none | Boot-only; `loadArena()` (`host §1`) |
| Served web | Build output | `dist/web/`, `dist/web/brains/` (shipped from `brains/`) | none | Rebuilt by the operator/coder, never by the bot lane (D19) |
| Auth | `src/server/auth/` tokens; `/arena.json` | same host | token file, scopes | Per connection; revocation list 5 s throttle (`host §13.2`) |
| CI | `npm test` + `modev:check` | repo | — | Push/PR and every two hours |

The bot lane never builds `dist/` (D19): it attaches to the operator's host or
uses `--no-build`, because the coder's scoped tests read the same directory.
The scene bake is an authoring step (`npm run bake:scene` → blueprint-scene); it
writes `web/game/*.placements.json` and is not part of a live trial.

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
  P <-->|"WS + qa token"| S
```

The host is the only process that listens; the browser and the bot connect to
the operator's host. A dead host is a stop, not a retry loop (`bot §1`).

Read next: `KB-CONTEXT.md` for the boundaries; `shared §2` for the wire; the
`host §10` snapshot path for the backpressure rules.
