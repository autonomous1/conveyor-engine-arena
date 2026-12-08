# `teams/` — the team JSON files

One file per team. A team names its identity, its friends/foes and its members; each
member names the seat it plays, the arena model and the brain that seat connects with.
The host still owns the pads and the roster team frame — this file is the **authoring
unit** over them (the schema/loader is the coder's, `src/team-json.ts`, D25; the tuned
files are the operator's commit).

## The shape

```jsonc
{
  "v": 1,
  "id": "a",                      // the host roster's team id (= the spawn pad's team)
  "name": "Alpha",
  "spawn": "a",                   // the playerSpawns[].team the members spawn on
  "friends": ["a"],
  "foes": ["b"],
  "objective": { "kind": "eliminate" },
  "members": [
    {
      "seat": 1,                  // the shell/CLI seat index (1-based, unique in the file)
      "name": "alpha-1",
      "model": "grok-bot",        // an arena modelChoices id (the pawn's character)
      "brain": { "path": "brains/soldier-default.json" }   // or {"role":"soldier","risk":"medium"}
    }
  ]
}
```

## Rules the loader enforces

- the keys are closed (`v,id,name,spawn,friends,foes,objective,members`; a member
  `seat,name,model,brain,role,risk`; a brain `path,role,risk`; an objective `kind`);
- `v` is 1, `id`/`name`/`spawn` are non-empty, `members` is non-empty;
- `seat` is a positive integer and unique; `name`/`model` are non-empty;
- `brain` has a `path` or a `role`; a path must load through `loadBrain`, a role must
  resolve through `brains/roles.json` (`resolveBrainChoice`);
- when the loader is given the arena view: `model` ∈ `modelChoices`, and
  `spawn`/`friends`/`foes` name teams the arena pads carry;
- an error names its JSON path (e.g. `team teams/team-a.json members[1].model: not in
  modelChoices (grok-bot,player-1)`).

## Using a team

```bash
# the resolved member for a seat (no host needed)
node --import ./scripts/ts-ext-register.mjs packages/bot-client/src/cli.ts \
  connect --team packages/bot-client/teams/team-a.json --seat 2 --dry-run

# a run: the member's model + brain, unless --model/--brain/--brain-role is given
ce-bot run --url <ws://host> --token-file <token> --team packages/bot-client/teams/team-a.json --seat 1 --goal reach:outside
```

The probe shell maps each opened seat to the member
(`--shell --seats 4 --team packages/bot-client/teams/team-a.json`), logs
`SHELL member seat=… name=… model=… brain=…`, and creates the seat's command host with
the member's doctrine/policy. The existing roster-driven shell `team <id> <verb>` is
unchanged; this file is the authoring/seat-map layer over it.

The data is the operator's commit; the loader/validation is the coder's. The bot lane
tunes the member brains (a `brains/*.json` path or a role/risk), not the schema.
