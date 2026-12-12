// The Desk's read-only tools, shared by the MCP endpoint. Each takes a
// Desk (from desk.js) and plain arguments and returns plain JSON. No
// Sleeper writes, ever: Sleeper's API is read-only and so are these.

const pct = (x) => (x == null ? null : Math.round(x * 1000) / 10);
const teamName = (entry, rosterId) => {
  const r = entry.allRosters.find(x => x.roster_id === rosterId);
  const u = r && entry.users.find(x => x.user_id === r.owner_id);
  return (u && ((u.metadata && u.metadata.team_name) || u.display_name)) || ('Team ' + rosterId);
};
const manager = (entry, rosterId) => {
  const r = entry.allRosters.find(x => x.roster_id === rosterId);
  const u = r && entry.users.find(x => x.user_id === r.owner_id);
  return u ? u.display_name : null;
};

// Finds one league by id or by (part of) its name.
function pickLeague(entries, league) {
  if (!league) return null;
  const q = String(league).toLowerCase();
  return entries.find(e => e.league.league_id === league)
    || entries.find(e => e.league.name.toLowerCase() === q)
    || entries.find(e => e.league.name.toLowerCase().includes(q)) || null;
}
function needLeague(entries, league) {
  const e = pickLeague(entries, league);
  if (!e) throw new Error(`No league matching "${league}". Leagues: ${entries.map(x => x.league.name).join('; ')}`);
  return e;
}

function oddsRow(entry, o, rosterId) {
  const t = o && o.teams[rosterId];
  const m = o && o.current.model && o.current.model[rosterId];
  return {
    team: teamName(entry, rosterId), manager: manager(entry, rosterId), roster_id: rosterId,
    record: m && m.record ? `${m.record.w}-${m.record.l}${m.record.t ? '-' + m.record.t : ''}` : null,
    playoffs_pct: t ? pct(t.playoff) : null,
    bye_pct: t && o.current.byeSlots ? pct(t.bye) : null,
    top_seed_pct: t ? pct(t.topSeedOdds) : null,
    likely_seed: t ? t.likelySeed : null,
    final_pct: t ? pct(t.reachFinal) : null,
    title_pct: t ? pct(t.title) : null,
    projected_wins: t && t.projWins != null ? Math.round(t.projWins * 10) / 10 : null,
  };
}

// This week's game and every other game in the league, each with what it
// does to your odds -- read off the same simulated seasons, not guessed.
function weekView(entry, o) {
  const cur = o.current, me = entry.roster.roster_id;
  const g0 = cur.games && cur.games[0];
  if (!g0) return { note: 'No regular-season games left.' };
  const mineIdx = g0.games.findIndex(g => g.a === me || g.b === me);
  const sideOdds = (idx, side, key) => {
    let n = 0, h = 0;
    (cur.nextCombos || []).forEach(c => { if (c.sides[idx] === side) { n += c.n; h += c.n * ((c[key] || {})[me] || 0); } });
    return n ? h / n : null;
  };
  let mine = null;
  if (mineIdx >= 0) {
    const g = g0.games[mineIdx], side = g.a === me ? 0 : 1, opp = side ? g.a : g.b;
    const winP = g.probA == null ? null : (side === 0 ? g.probA : 1 - g.probA);
    mine = {
      week: g0.week, opponent: teamName(entry, opp), opponent_manager: manager(entry, opp),
      win_pct: pct(winP),
      playoffs_if_win_pct: pct(side === 0 ? g.playoffIfA && g.playoffIfA[me] : g.playoffIfB && g.playoffIfB[me]),
      playoffs_if_loss_pct: pct(side === 0 ? g.playoffIfB && g.playoffIfB[me] : g.playoffIfA && g.playoffIfA[me]),
      bye_if_win_pct: cur.byeSlots ? pct(sideOdds(mineIdx, side, 'bye')) : null,
      bye_if_loss_pct: cur.byeSlots ? pct(sideOdds(mineIdx, 1 - side, 'bye')) : null,
    };
  }
  // Every other game, by how much it moves your playoff and bye odds
  // (bye counted at half, the way the site's Scenarios tab weighs it).
  // Games that move nothing are left out rather than listed at 0.
  const rooting = g0.games.map((g, i) => {
    if (i === mineIdx) return null;
    // Playoffs from the simulation's per-game answer, which counts every
    // season both ways (as played and flipped) -- less noise than
    // splitting the seasons by result. The bye has no such answer, so it
    // comes from the outcome combinations.
    if (!g.playoffIfA || !g.playoffIfB) return null;
    const pA = g.playoffIfA[me], pB = g.playoffIfB[me];
    const bA = cur.byeSlots ? sideOdds(i, 0, 'bye') : null, bB = cur.byeSlots ? sideOdds(i, 1, 'bye') : null;
    const score = (pA - pB) + (bA != null ? (bA - bB) / 2 : 0);
    const aSide = score >= 0;
    const row = {
      game: `${teamName(entry, g.a)} vs ${teamName(entry, g.b)}`,
      root_for: teamName(entry, aSide ? g.a : g.b),
      your_playoffs_if_they_win_pct: pct(aSide ? pA : pB),
      your_playoffs_if_they_lose_pct: pct(aSide ? pB : pA),
      swing_pct: Math.round(Math.abs(score) * 1000) / 10,
    };
    if (bA != null) { row.your_bye_if_they_win_pct = pct(aSide ? bA : bB); row.your_bye_if_they_lose_pct = pct(aSide ? bB : bA); }
    return row;
  }).filter(r => r && r.swing_pct >= 0.5).sort((a, b) => b.swing_pct - a.swing_pct);
  if (!rooting.length) rooting.push({ note: 'No other game this week moves your playoff or bye odds.' });
  return { your_game: mine, other_games_ranked: rooting };
}

export const TOOLS = {
  list_leagues: {
    description: "List a Sleeper user's fantasy football leagues this season with their team, record and the current week. Call this first to learn league names.",
    input: { username: 'string' },
    async run(desk, { username }) {
      const { season, week, entries } = await desk.leagues(username);
      return {
        season, week,
        leagues: entries.map(e => {
          const s = e.roster.settings || {};
          return {
            league: e.league.name, league_id: e.league.league_id, team: teamName(e, e.roster.roster_id),
            record: `${s.wins || 0}-${s.losses || 0}${s.ties ? '-' + s.ties : ''}`,
            teams: e.allRosters.length,
            playoff_teams: (e.league.settings && e.league.settings.playoff_teams) || null,
            best_ball: !!(e.league.settings && e.league.settings.best_ball),
          };
        }),
      };
    },
  },
  playoff_odds: {
    description: "Playoff, bye, #1 seed, final and title odds from The Desk's 10,000-season simulation. With a league: every team in that league. Without: the user's own odds in each league.",
    input: { username: 'string', league: 'string?' },
    async run(desk, { username, league }) {
      const { entries } = await desk.leagues(username);
      if (league) {
        const e = needLeague(entries, league), o = await desk.odds(e);
        if (!o) return { league: e.league.name, note: 'Not enough results yet to simulate.' };
        const rows = e.allRosters.map(r => oddsRow(e, o, r.roster_id)).sort((a, b) => (b.playoffs_pct || 0) - (a.playoffs_pct || 0));
        return { league: e.league.name, you: oddsRow(e, o, e.roster.roster_id), standings_by_odds: rows };
      }
      const out = [];
      for (const e of entries) {
        const o = await desk.odds(e);
        out.push(Object.assign({ league: e.league.name }, o ? oddsRow(e, o, e.roster.roster_id) : { note: 'Not enough results yet.' }));
      }
      return { leagues: out.sort((a, b) => (b.title_pct || 0) - (a.title_pct || 0)) };
    },
  },
  this_week: {
    description: "This week's scenarios in one league: the user's opponent, win chance, playoff/bye odds with a win vs a loss, and every other game ranked by how much it moves the user's playoff odds (who to root for).",
    input: { username: 'string', league: 'string' },
    async run(desk, { username, league }) {
      const { entries } = await desk.leagues(username);
      const e = needLeague(entries, league), o = await desk.odds(e);
      if (!o) return { league: e.league.name, note: 'Not enough results yet to simulate.' };
      return Object.assign({ league: e.league.name, you: oddsRow(e, o, e.roster.roster_id) }, weekView(e, o));
    },
  },
  biggest_games: {
    description: "Across all the user's leagues: which of their games this week matter most (largest swing in playoff odds between a win and a loss).",
    input: { username: 'string' },
    async run(desk, { username }) {
      const { entries } = await desk.leagues(username);
      const out = [];
      for (const e of entries) {
        const o = await desk.odds(e);
        if (!o) continue;
        const v = weekView(e, o).your_game;
        if (!v || v.playoffs_if_win_pct == null) continue;
        out.push({ league: e.league.name, opponent: v.opponent, win_pct: v.win_pct,
          playoffs_if_win_pct: v.playoffs_if_win_pct, playoffs_if_loss_pct: v.playoffs_if_loss_pct,
          bye_if_win_pct: v.bye_if_win_pct, bye_if_loss_pct: v.bye_if_loss_pct,
          swing_pct: Math.round(((v.playoffs_if_win_pct - v.playoffs_if_loss_pct) + (v.bye_if_win_pct != null ? (v.bye_if_win_pct - v.bye_if_loss_pct) / 2 : 0)) * 10) / 10 });
      }
      return { games: out.sort((a, b) => b.swing_pct - a.swing_pct) };
    },
  },
};
