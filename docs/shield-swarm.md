# Shield mission swarm

Brave Shield Agents can run a transfer check as a coordinated mission. The brand stays **Brave Shield Agents**. The roster uses original callsigns.

## Roster

| Callsign | Role | What they check | AgentCap scope |
| --- | --- | --- | --- |
| Vale | Director | Coordinates the mission, fans work out, merges the verdict, never signs | `READ_MEMORY` to dispatch |
| Wren | Name and identity operative | ENS / SuiNS resolution, homoglyph and mixed-script name checks | `READ_MEMORY` |
| Ives | Threat analyst | Address poisoning, known-bad lists, Walrus memory recall | `READ_MEMORY` |
| Mora | Tech specialist | Gasless USDC decode and a Sui dry-run when transaction bytes are present | `READ_MEMORY` |
| Pritchard | Memory handler | Writes the mission findings to Walrus-backed Shield memory | `APPEND_MEMORY` |
| Quinn | Communications | Optional Workers AI briefing. Advisory only; cannot override a deterministic verdict | `READ_MEMORY` |

## How a mission runs

1. `POST /api/shield/mission` or MCP `shield_mission` accepts a brief such as `check this transfer to alice.eth for 50 USDC on Sui`, or explicit `recipient` / `amount` / `sender` fields.
2. Director Vale (a SQLite Durable Object when `SHIELD_DIRECTOR` is bound, otherwise an in-memory store) parses the brief.
3. Wren runs first so later specialists share a resolved address. Ives and Mora then run in parallel. Pritchard and Quinn run after the verdict is merged.
4. The Director merges only the deterministic specialist evidence into `allow`, `warn`, or `block`. Quinn's briefing is recorded in the trace and is ignored for the verdict.
5. The response includes each agent's status, findings, and evidence, plus `autoSign: false` and a human-approval requirement. Nothing is signed or sent.

Public landing missions do not require an AgentCap. Memory recall and memory writes run only when the matching scope is presented. Workers AI briefing is opt-in (`reason: true`) and stays ToS-compliant: it summarizes already-computed evidence and never proxies a consumer subscription.

## HTTP

- `GET /api/shield/roster` — static roster
- `POST /api/shield/mission` — start a mission
- `GET /api/shield/mission/:id` — read the stored trace
