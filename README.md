# The Desk

The Desk is a fantasy football dashboard for people who run several dynasty (and
redraft) leagues on Sleeper and want one place to see all of them at once —
rosters, lineups, trades, draft capital, player exposure, playoff odds — instead
of clicking into each league one at a time.

It reads the public [Sleeper API](https://docs.sleeper.com/). There is no auth,
no API key, and no server-side database: you give it a Sleeper username and it
fetches everything live in the browser.

## Running it

```sh
npm install
npm run dev      # Vite dev server, bound to 0.0.0.0 so other devices on the LAN can load it
npm run build    # static build into dist/
npm run preview
```

Vite here is only a static dev server and bundler for a single page — there is no
framework and no component system. `index.html` is the whole application:
markup, CSS, and all of the JavaScript in one inline `<script>`. It is currently
about 32,000 lines. The only external runtime dependency is `html2canvas`,
loaded from a CDN for the Trade History image export.

## Layout of the repo

| Path | What it is |
|---|---|
| `index.html` | The entire app — styles, markup, and logic |
| `api/avatar.js` | Serverless function: a same-origin image proxy, locked to `sleepercdn.com`, so `html2canvas` can draw Sleeper headshots onto a canvas for the Trade History export (Sleeper's CDN sends no CORS headers) |
| `calibration/fit.cjs` | Fits a variance-aware win-probability model from hand-collected real Sleeper win% readings paired with full game state |
| `calibration/winprob-samples.json` | Those samples |
| `calibration/pickcurve.cjs` | Fits `PP_SLOT_CURVE`, the draft-slot value curve, in "Base 1s" (a 1st in a vacuum = 1.00 by definition) |

The calibration scripts are offline tools, run by hand with `node`. They produce
constants that get pasted into `index.html`; nothing in the app calls them at
runtime.

## Navigation

Six sections across the top, with the pages inside the open section on a second
row beneath it.

| Section | Pages |
|---|---|
| **Front Desk** | Front Desk (the landing view) |
| **Front Office** | Leagues · The Wire · On the Clock · Trade Desk · Trade Ideas |
| **The Book** | My Guys · The Receipts · Record · Tanking Tracker · Playoff Picture · Trade Builder · The Ledger · The Margin |
| **Game Day** | The Slate · Press Box · Weekly Sweats |
| **Price Guide** | The Board · Movers · Trade Desk |
| **Settings** | Settings |

Trade Desk is filed under two sections deliberately — it's the tool you reach for
mid-trade and the tool you reach for while reading the board.

## Sleeper endpoints used

`/state/nfl`, `/players/nfl`, `/players/nfl/trending/add`, `/user/{name}`,
`/user/{id}/leagues/nfl/{season}`, `/league/{id}`, `/league/{id}/rosters`,
`/league/{id}/users`, `/league/{id}/matchups/{week}`,
`/league/{id}/transactions/{week}`, `/league/{id}/traded_picks`,
`/league/{id}/drafts`, `/league/{id}/winners_bracket`, `/draft/{id}`,
`/draft/{id}/picks`.

Only the Sleeper username and a co-managed-leagues preference are persisted, in
`localStorage` (`dynastyToolSleeperUser`, `dynastyToolIncludeCoManaged`).

## Design direction

Retro Sports Card — warm cardstock and navy ink, deliberately single-theme (no
dark mode). The tokens live in `:root` at the top of `index.html`:

- **Palette**: vintage-paper background `#f2e9d5`, cream card surface `#fff9ea`,
  deep navy ink `#1d3557`, jersey red `#c8322d` as primary accent, gold
  `#b07a12` as secondary.
- **Type**: `Anton` for display/headings, `Source Sans 3` for UI text,
  `Source Serif 4` for editorial headings.
- **Shape**: chunky radii, thick navy borders, small hard drop-shadows — a
  sticker/trading-card feel rather than soft SaaS.

Known compromise: `--faint` clears about 3.3:1 on its background, under WCAG's
4.5 for small text. That's carried forward knowingly, not by accident.

## Not built yet

Three things the UI currently advertises but doesn't do:

- **WAR** (a sub-tab of On the Clock) — placeholder, "Wins Above Replacement
  scoring is being built".
- **My ADP** (also under On the Clock) — placeholder asking you to connect a
  Sleeper account.
- **Trade Desk scoring profile** — the sliders render but aren't wired into the
  values yet.

## Asking Claude Code (owner only, no API cost)

Claude Code on your own computer can drive The Desk in Chrome and answer
questions with the site's own numbers, on your Claude subscription.

1. Install Claude Code (`npm install -g @anthropic-ai/claude-code`) and
   sign in with your Claude account.
2. Install the Claude in Chrome extension and sign in with the same account.
3. Open The Desk in Chrome and let your leagues load.
4. In a terminal: `cd Dynasty-Tool && claude --chrome`, then ask, e.g.
   "who should I start in Blitz?" or "find me a WR trade in a league I'm contending in".

The page exposes `window.desk` (see `.claude/skills/desk/SKILL.md`), which
runs the same tools as the in-site Advisor.

## Backlog (parked, agreed with the owner)

- **Trade review** in the season update: each trade this season and the points per week it has added or cost since.
- **End-of-season recap**, with year-over-year comparisons.
- **Playoff odds over the season** as a graph per league in Playoff Picture (the recap shows only this week's change). History is recorded from week 15 of 2026 on (`deskOddsHistory_v1`).
- **Desk Projection grading** stays internal (Settings button), not in the recap.
- **Manager activity ratings** with Scout links; **rookie draft board** with exposure (yours, the manager on the clock, any manager).
- **Team-adjusted value** (rest-of-season value plus an age/production decline curve), **consensus market**.
- **Phone alerts**: about 60 minutes before each kickoff window, every inactive player starting for or against you, from Sleeper's injury status.

## Server engine (for the MCP server)

`api/_engine/sim.generated.js` is **generated** from `index.html` by
`scripts/build-engine.mjs` on every `npm run build`: it pulls out
`ppSimulateSeason`, `ppTeamOdds`, the projection and win-probability
functions and everything they reach, so the server runs the page's own
maths. Never edit it by hand; change `index.html` and rebuild.
`api/_engine/desk.js` supplies what the browser normally would (Sleeper
requests, caches, a stand-in `window`) and exposes `leagues(username)` and
`odds(entry)`. Checked identical to the page's numbers on synthetic
leagues (plain, median, with an injured starter). Not yet replicated on
the server: the Vegas-lines projection source for the live week and ESPN
live game data, so mid-game and live-week numbers can differ slightly.
