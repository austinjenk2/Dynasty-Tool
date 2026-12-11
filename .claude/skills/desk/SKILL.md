---
name: desk
description: Answer the owner's fantasy football questions (start/sit, trades, playoff odds, scenarios, who to target) by driving The Desk open in Chrome through the Claude in Chrome extension. Use whenever the owner asks about their leagues, players, lineups or trades rather than about the code.
---

# Advising from The Desk

The owner runs The Desk in Chrome and asks questions here. Every number
comes from the page itself: its rankings, Desk Projection (Vegas-line
based), season simulation and trade engine. Never invent numbers; if a
tool cannot answer, say so.

## Connecting

1. Use the Claude in Chrome tools. Find the tab on The Desk (the Vercel
   site, test or production, or `localhost:5173` when running `npm run dev`).
   If none is open, ask the owner to open it and sign in with Sleeper.
2. Wait until leagues have loaded: `desk.leagues().length > 0`.

## Calling the page

Run JavaScript in that tab. Every tool is async and returns JSON:

```js
JSON.stringify(await desk.run('start_sit', { league_id: '...' }))
```

| Tool | Input | Gives |
|---|---|---|
| `desk.leagues()` | none | every league: id, name, record, the owner's username |
| `get_team_context` | `league_id` | roster with values, record, playoff/bye/title odds, other teams |
| `search_players` | `query`, `league_id` | id, position, team, value, who owns him |
| `start_sit` | `league_id`, optional `player_ids` | Desk Projection, Sleeper's, Vegas props, matchup, implied total, weather, best lineup |
| `evaluate_trade` | `give`, `get` (player ids), `give_picks`, `get_picks`, `partner_roster_id`, `league_id` | value both ways, odds before/after for both teams |
| `find_trades` | `league_id`, optional `sell_player_id` / `buy_player_id` / `goal` / `partner_roster_id` | up to three offers from the trade engine, with reasons |
| `grade` | `weeks` (array) or `week` | Desk Projection vs Hybrid vs Sleeper against actual scores, by position |
| `scenarios` | none | Playoff Picture's Scenarios tab: what has to happen in every league |
| `screen` | none | the text of whatever page is showing |
| `list_picks` | `league_id`, optional `roster_id` | draft picks a team owns (season, round, original owner, value) |
| `load_trade` | `give`, `get` (player ids), `give_picks`, `get_picks` (`[{season, round, original_roster_id}]`), `partner_roster_id` (needed if you only receive picks), `league_id` | lays the trade out in Trade Builder (sends nothing to Sleeper) |
| `open_page` | `page` (dashboard, lineups, decisions, playoff, builder, rankings, waiver, ...) | switches page |
| `open_league` | `league_id`, `view: 'detail' \| 'matchup'` | opens a league |

Resolve player names with `search_players` first; the other tools take ids.
Without `league_id` a tool uses the selected league, so pass it whenever
the owner names one (match by name from `desk.leagues()`).

## How to answer

- Lead with the call, then the two or three numbers that decide it, then
  what would change your mind. Short.
- Put it on screen: open the page that shows it, and load any trade you
  recommend into Trade Builder with `load_trade`.
- Start/sit: Desk Projection first, then props, implied total, injury,
  weather. Under about a point is a coin flip; say so.
- Values are in Base 1s (1.00 = one first-round pick). Odds come from
  10,000 simulated seasons and move a point or so run to run.
- Percent changes in odds are percentage points ("+12% playoff odds" is
  50% → 62%).
- Name other managers by their Sleeper username.
- Scoring outside one league uses the house line in CLAUDE.md; inside a
  league, that league's scoring is already applied by the tools.
- Trades must be realistic, not just fair. Each find_trades offer has a
  `likelihood` (likely / possible / long shot). A team in the playoff hunt gives up
  at most about 3 starting pts/wk early in the season, sliding to about half
  a point by the last regular-season week. Lead with likely
  offers; mention a long shot only if the owner named that player, and say why.
  Suggest a spread of values (a star, a mid-range piece, a cheaper upgrade),
  not three of the hardest players in the league to get.
- Never send, propose or accept anything in Sleeper. Read and display only.
