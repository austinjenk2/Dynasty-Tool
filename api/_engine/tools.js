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


// Final regular-season standings and the first playoff round, built
// straight from the results rather than the simulation: wins (plus the
// median game where the league plays one), then points for. Once Sleeper
// has drawn the league's real bracket, that bracket is the answer -- it
// knows rules this can't (divisions, a points-for wildcard, re-seeding).
async function playoffPicture(desk, entry) {
  const league = entry.league, id = league.league_id, S = league.settings || {};
  const start = Number(S.playoff_week_start) || 15, regular = Math.max(1, start - 1);
  const nTeams = Math.min(entry.allRosters.length, Number(S.playoff_teams) || 6);
  const live = Number(entry.week) || 0;
  const liveFinal = !!desk.window.__ppLiveWeekFinal[league.season + '_' + live];
  const median = !!S.league_average_match;
  const rec = {};
  entry.allRosters.forEach(r => { rec[r.roster_id] = { w: 0, l: 0, t: 0, pf: 0 }; });
  let weeksDone = 0;
  for (let w = 1; w <= regular; w++) {
    const done = !live || w < live || (w === live && liveFinal);
    if (!done) continue;
    const ms = await desk.window.sleeperFetch(`/league/${id}/matchups/${w}`).catch(() => []);
    if (!Array.isArray(ms) || !ms.some(m => desk.engine.ppMatchupPoints(league, m) > 0)) continue;
    weeksDone++;
    const byM = {};
    ms.forEach(m => {
      const p = desk.engine.ppMatchupPoints(league, m);
      if (rec[m.roster_id]) rec[m.roster_id].pf += p;
      if (m.matchup_id != null) (byM[m.matchup_id] = byM[m.matchup_id] || []).push({ id: m.roster_id, p });
    });
    Object.values(byM).forEach(pair => {
      if (pair.length !== 2 || !rec[pair[0].id] || !rec[pair[1].id]) return;
      const [a, b] = pair;
      if (a.p > b.p) { rec[a.id].w++; rec[b.id].l++; } else if (b.p > a.p) { rec[b.id].w++; rec[a.id].l++; } else { rec[a.id].t++; rec[b.id].t++; }
    });
    if (median) {
      const pts = ms.filter(m => rec[m.roster_id]).map(m => ({ id: m.roster_id, p: desk.engine.ppMatchupPoints(league, m) })).sort((x, y) => y.p - x.p);
      const half = Math.floor(pts.length / 2);
      pts.forEach((x, k) => { if (k < half) rec[x.id].w++; else rec[x.id].l++; });
    }
  }
  const complete = weeksDone >= regular;
  const order = Object.keys(rec).map(Number).sort((a, b) => {
    const A = rec[a], B = rec[b];
    return (B.w + B.t / 2) - (A.w + A.t / 2) || B.pf - A.pf;
  });
  const row = (rid, seed) => ({ seed, team: teamName(entry, rid), manager: manager(entry, rid), roster_id: rid,
    record: `${rec[rid].w}-${rec[rid].l}${rec[rid].t ? '-' + rec[rid].t : ''}`, points_for: Math.round(rec[rid].pf * 100) / 100 });
  const standings = order.map((rid, i) => row(rid, i + 1));

  // Sleeper's own bracket, once it has teams in it.
  let bracket = null;
  try { bracket = await desk.window.sleeperFetch(`/league/${id}/winners_bracket`); } catch (e) { bracket = null; }
  const r1 = Array.isArray(bracket) ? bracket.filter(m => m.r === 1) : [];
  if (r1.length && r1.every(m => typeof m.t1 === 'number' && typeof m.t2 === 'number')) {
    const inR1 = new Set(r1.flatMap(m => [m.t1, m.t2]));
    const byes = bracket.filter(m => m.r === 2).flatMap(m => [m.t1, m.t2]).filter(t => typeof t === 'number' && !inR1.has(t));
    return { source: 'sleeper_bracket', complete, standings,
      byes: byes.map(rid => ({ team: teamName(entry, rid), roster_id: rid })),
      first_round: r1.map(m => ({ a: teamName(entry, m.t1), a_roster_id: m.t1, b: teamName(entry, m.t2), b_roster_id: m.t2 })) };
  }
  // Not drawn yet: the usual bracket off the standings -- the top seeds
  // rest, then best left plays worst left (3 v 6, 4 v 5 in a six-team field).
  const byeCount = Math.max(0, Math.pow(2, Math.ceil(Math.log2(nTeams))) - nTeams);
  const field = order.slice(0, nTeams);
  const rest = field.slice(byeCount), first_round = [];
  for (let i = 0; i < rest.length / 2; i++) {
    const a = rest[i], b = rest[rest.length - 1 - i];
    first_round.push({ a: teamName(entry, a), a_seed: byeCount + i + 1, a_roster_id: a, b: teamName(entry, b), b_seed: nTeams - i, b_roster_id: b });
  }
  return { source: complete ? 'final_standings' : 'standings_so_far', complete, standings,
    byes: field.slice(0, byeCount).map((rid, i) => ({ seed: i + 1, team: teamName(entry, rid), roster_id: rid })), first_round,
    note: 'Seeded by wins then points for. Divisions or league-specific seeding rules are not known until Sleeper draws the bracket.' };
}

// Sleeper keeps the deadline as a week number in league settings; 99 (or
// none set) means trades never lock. Trades stay open through that week.
function tradeDeadline(e, week) {
  const d = Number(e.league.settings && e.league.settings.trade_deadline);
  if (!d || d >= 99) return { trade_deadline_week: null, trades_open: true, trade_deadline: 'none' };
  const open = Number(week) <= d;
  return { trade_deadline_week: d, trades_open: open, trade_deadline: open ? `week ${d}` : `passed (week ${d})` };
}

export const TOOLS = {
  list_leagues: {
    description: "List a Sleeper user's fantasy football leagues this season with their team, record, the current week and each league's trade deadline. Call this first to learn league names.",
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
            ...tradeDeadline(e, week),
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
  playoff_matchups: {
    description: "Who the user plays in the first playoff round in each league (or one league), or whether they have a bye or missed the playoffs. Uses Sleeper's real bracket once it is drawn; before that, the final standings (wins, then points for) with the usual bracket. Not a simulation.",
    input: { username: 'string', league: 'string?' },
    async run(desk, { username, league }) {
      const { entries } = await desk.leagues(username);
      const list = league ? [needLeague(entries, league)] : entries;
      const out = [];
      for (const e of list) {
        const pic = await playoffPicture(desk, e), me = e.roster.roster_id;
        const g = pic.first_round.find(m => m.a_roster_id === me || m.b_roster_id === me);
        const seed = (pic.standings.find(r => r.roster_id === me) || {}).seed;
        const status = pic.byes.some(b => b.roster_id === me) ? 'bye'
          : g ? 'playing ' + (g.a_roster_id === me ? g.b : g.a) : 'out';
        out.push(Object.assign({ league: e.league.name, you: status, your_seed_by_standings: seed, source: pic.source, regular_season_complete: pic.complete },
          league ? { byes: pic.byes, first_round: pic.first_round, standings: pic.standings, note: pic.note } : {}));
      }
      return league ? out[0] : { leagues: out };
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
  matchup: {
    description: "The user's current matchup in one league, regular season or playoffs: both rosters with each player's projection for this week (Desk Projection, Vegas-adjusted where lines exist), points scored so far, who is in the lineup, injury status, and the win chance the site shows. In best ball, also how often each player makes the best lineup in the simulation.",
    input: { username: 'string', league: 'string' },
    async run(desk, { username, league }) {
      const { entries, season, week } = await desk.leagues(username);
      const e = needLeague(entries, league), L = e.league, me = e.roster.roster_id;
      const dict = await desk.players();
      const ms = await desk.engine.sleeperGetWeekMatchups(L.league_id, week).catch(() => []);
      const mine = (ms || []).find(m => m.roster_id === me);
      if (!mine || mine.matchup_id == null) return { league: L.name, week, note: 'No game for you this week (a bye, or out of the bracket).' };
      const opp = ms.find(m => m.matchup_id === mine.matchup_id && m.roster_id !== me);
      const projMap = await desk.window.sleeperGetWeekProjections(season, week).catch(() => null);
      const bb = !!(L.settings && L.settings.best_ball);
      const side = (m) => {
        if (!m) return null;
        const pp = m.players_points || {}, starters = new Set(m.starters || []);
        let sim = null;
        if (bb) { try { sim = desk.engine.sbBestBallSimulate ? desk.engine.sbBestBallSimulate(m, L, projMap, null, week) : null; } catch (x) { sim = null; } }
        const players = (m.players || []).filter(id => id && id !== '0' && dict[id]).map(id => {
          const p = dict[id];
          let proj = null;
          try { proj = desk.engine.sbProjectionFor(id, projMap, L); } catch (x) { proj = null; }
          const r = { name: [p.first_name, p.last_name].join(' '), pos: p.position, nfl: p.team || null,
            proj: proj == null ? null : Math.round(Number(proj) * 10) / 10,
            scored: pp[id] != null ? Math.round(Number(pp[id]) * 10) / 10 : null,
            status: p.injury_status || null };
          if (bb) r.in_best_lineup_pct = sim && sim.share && sim.share[id] != null ? Math.round(sim.share[id] * 100) : null;
          else r.starter = starters.has(id);
          return r;
        }).sort((a, b) => (b.proj || 0) - (a.proj || 0));
        return { team: teamName(e, m.roster_id), manager: manager(e, m.roster_id), points_now: Math.round((desk.engine.ppMatchupPoints(L, m) || 0) * 10) / 10,
          expected_finish: sim ? Math.round(sim.mean * 10) / 10 : null, players };
      };
      let win = null;
      try { win = opp ? desk.engine.sbMatchupWinPct(mine, opp, L, projMap, null, week) : null; } catch (x) { win = null; }
      return { league: L.name, week, best_ball: bb, playoffs: week >= (Number(L.settings && L.settings.playoff_week_start) || 15),
        win_pct: win, you: side(mine), opponent: side(opp),
        sub_settings: Object.fromEntries(Object.entries(L.settings || {}).filter(([k]) => /sub|swap|lock|bench/i.test(k))),
        raw_keys: { matchup: opp && Object.keys(opp), matchup_extra: opp && Object.fromEntries(Object.entries(opp).filter(([k]) => !/^(players|starters|players_points|starters_points|points|roster_id|matchup_id|custom_points)$/.test(k))),
          roster_meta: (() => { const r = (e.allRosters || []).find(x => opp && x.roster_id === opp.roster_id); return r ? { keys: Object.keys(r), metadata: Object.fromEntries(Object.entries(r.metadata || {}).filter(([k]) => /sub|swap|auto/i.test(k))), settings: r.settings } : null; })() },
        raw_starters: { you: mine.starters, opponent: opp && opp.starters, opponent_points: opp && opp.points, opponent_starters_points: opp && opp.starters_points },
        note: 'proj is this week in this league\'s scoring. Game state (who has finished) is not applied here, so a game under way is priced as if not started.' };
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

// ---- Trades -------------------------------------------------------------
// Values, pick values, lineups and ideas all come from the page's own code
// (sim.generated.js), so a trade reads the same here as in the Trade
// Builder: Pure Potential player values, simulated pick values, and the
// season simulation re-run with the rosters swapped.

const ORD = (n) => n + (['th', 'st', 'nd', 'rd'][((n % 100) - 20) % 10] || ['th', 'st', 'nd', 'rd'][n % 100] || 'th');
const norm = (t) => String(t || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim()
  .replace(/ (jr|sr|ii|iii|iv|v)$/, '');
const pName = (p) => (p && (p.full_name || [p.first_name, p.last_name].filter(Boolean).join(' '))) || '?';

function findTeam(entry, q) {
  if (q == null || q === '') return null;
  const s = norm(q);
  const rows = entry.allRosters.map(r => ({ r, team: norm(teamName(entry, r.roster_id)), mgr: norm(manager(entry, r.roster_id)) }));
  const hit = rows.find(x => String(x.r.roster_id) === String(q)) || rows.find(x => x.team === s || x.mgr === s)
    || rows.find(x => x.team.includes(s) || x.mgr.includes(s));
  if (!hit) throw new Error(`No team matching "${q}" in ${entry.league.name}. Teams: ${entry.allRosters.map(r => teamName(entry, r.roster_id)).join('; ')}`);
  return hit.r;
}
// A player by name on one roster (or any roster when none is given).
function findPlayer(entry, dict, q, roster) {
  const s = norm(q);
  const pool = roster ? [roster] : entry.allRosters;
  const cands = [];
  pool.forEach(r => (r.players || []).forEach(id => {
    const n = norm(pName(dict[id]));
    if (n === s) cands.push({ id, r, exact: true });
    else if (n.includes(s) || (s.split(' ').length === 1 && n.split(' ').includes(s))) cands.push({ id, r, exact: false });
  }));
  const exact = cands.filter(c => c.exact);
  const list = exact.length ? exact : cands;
  if (!list.length) throw new Error(`No player matching "${q}"${roster ? ' on ' + teamName(entry, roster.roster_id) : ' in ' + entry.league.name}.`);
  if (list.length > 1) throw new Error(`"${q}" matches ${list.map(c => pName(dict[c.id]) + ' (' + teamName(entry, c.r.roster_id) + ')').join(', ')}. Be more specific.`);
  return list[0];
}
// "2027 1st", "2027 2nd (Team X)", "2028 round 1 from Team X".
function findPick(desk, entry, rosterId, q) {
  const s = String(q).toLowerCase();
  const season = Number((s.match(/20\d\d/) || [])[0]);
  const round = Number((s.match(/\b(\d)(?:st|nd|rd|th)\b/) || s.match(/round\s*(\d)/) || [])[1]);
  const owned = desk.engine.ppPicksOwnedBy(entry, rosterId);
  const label = (pk) => `${pk.season} ${ORD(pk.round)} (${pk.fromRosterId === rosterId ? 'own' : teamName(entry, pk.fromRosterId)})`;
  let list = owned.filter(pk => (!season || pk.season === season) && (!round || pk.round === round));
  const from = s.replace(/20\d\d|\b\d(st|nd|rd|th)\b|round\s*\d|from|pick|\(|\)/g, ' ').trim();
  if (from && list.length > 1) {
    const f = norm(from);
    const narrowed = list.filter(pk => norm(teamName(entry, pk.fromRosterId)).includes(f) || norm(manager(entry, pk.fromRosterId)).includes(f)
      || ((f === 'own' || f === 'my own' || f === 'their own') && pk.fromRosterId === rosterId));
    if (narrowed.length) list = narrowed;
  }
  if (!season || !round || !list.length) throw new Error(`No pick matching "${q}" owned by ${teamName(entry, rosterId)}. They own: ${owned.map(label).join(', ') || 'none'}.`);
  if (list.length > 1) list.sort((a, b) => (a.fromRosterId === rosterId ? -1 : 0) - (b.fromRosterId === rosterId ? -1 : 0));
  return { pick: list[0], label: label(list[0]) };
}

// Points per game for the rest of the season, scored the league's way --
// the Trade Ideas engine's own measure.
async function ppgMaker(desk, entry) {
  const make = await desk.engine.initTradeIdeas.ppgFor(entry.league.season);
  return make(entry.league);
}
function bestLineup(desk, entry, dict, ppg, ids) {
  const eligible = desk.engine.SB_SLOT_ELIGIBLE;
  const slots = (entry.league.roster_positions || []).filter(p => p !== 'BN' && p !== 'IR' && p !== 'TAXI');
  const used = new Set(); let total = 0;
  slots.slice().sort((a, b) => (eligible[a] || []).length - (eligible[b] || []).length).forEach(slot => {
    const ok = eligible[slot]; if (!ok) return;
    let best = null, bv = -1;
    ids.forEach(id => { if (used.has(id)) return; const p = dict[id]; if (!p || !ok.includes(p.position)) return; const v = ppg(id); if (v > bv) { bv = v; best = id; } });
    if (best) { used.add(best); total += Math.max(0, bv); }
  });
  return { total, ids: used };
}

function simRow(o, id) {
  if (!o) return null;
  const g = o.regularGames || o.regularWeeks || 0, w = o.projWins ? o.projWins[id] : null;
  return {
    playoffs_pct: pct(o.playoffProb[id]), bye_pct: o.byeSlots ? pct(o.byeProb[id]) : null,
    top_seed_pct: o.seedProb && o.seedProb[id] ? pct(o.seedProb[id][0]) : null,
    final_pct: pct(o.finalProb && o.finalProb[id]), title_pct: pct(o.titleProb && o.titleProb[id]),
    projected_record: w == null ? null : `${Math.round(w)}-${Math.max(0, Math.round(g - w))}`,
    pts_per_week: o.model && o.model[id] && o.model[id].mean != null ? Math.round(o.model[id].mean * 10) / 10 : null,
  };
}
const diffRow = (a, b) => {
  const out = {};
  Object.keys(b || {}).forEach(k => { out[k] = { before: a ? a[k] : null, after: b[k] }; });
  return out;
};

Object.assign(TOOLS, {
  roster: {
    description: "One team's roster in a league: every player with position, age, dynasty value, rest-of-season points per game and whether he starts, plus the draft picks it owns with their simulated values. Defaults to the user's team; pass team (name or manager) for another.",
    input: { username: 'string', league: 'string', team: 'string?' },
    async run(desk, { username, league, team }) {
      const { entries } = await desk.leagues(username);
      const e = needLeague(entries, league), dict = await desk.players();
      await desk.odds(e);
      const r = team ? findTeam(e, team) : e.roster;
      const ppg = await ppgMaker(desk, e);
      const ids = desk.engine.sbStartablePlayers(r);
      const line = bestLineup(desk, e, dict, ppg, ids);
      const players = (r.players || []).map(id => {
        const p = dict[id] || {};
        return { name: pName(p), position: p.position || null, nfl_team: p.team || null, age: p.age || null,
          value: Math.round((desk.engine.ppValueForPlayerId(id, dict) || 0) * 100) / 100,
          ppg: Math.round(ppg(id) * 10) / 10, starter: line.ids.has(id),
          status: (r.reserve || []).includes(id) ? 'IR' : (r.taxi || []).includes(id) ? 'taxi' : (p.injury_status || null) };
      }).sort((a, b) => b.value - a.value);
      const picks = desk.engine.ppPicksOwnedBy(e, r.roster_id).map(pk => ({
        pick: `${pk.season} ${ORD(pk.round)} (${pk.fromRosterId === r.roster_id ? 'own' : teamName(e, pk.fromRosterId)})`,
        value: Math.round(desk.engine.ppPickValueFuture(e, pk) * 100) / 100,
      })).sort((a, b) => b.value - a.value);
      return { league: e.league.name, team: teamName(e, r.roster_id), manager: manager(e, r.roster_id),
        best_lineup_pts_per_week: Math.round(line.total * 10) / 10, players, picks,
        note: 'value is The Desk dynasty value, the same scale as the site (elite players run about 2.5-3, a mid 1st about 1). ppg is projected points per game for the rest of this season in this league\'s scoring.' };
    },
  },
  evaluate_trade: {
    description: "Evaluate a trade in one league: dynasty value each side, starting-lineup points per week each side, and both teams' playoff, bye, #1 seed, final and title odds before and after (the season re-simulated with the rosters swapped). give/get are comma-separated player names; picks like '2027 1st' or '2027 2nd (Team X)'. The partner is found from the players you get, or pass partner.",
    input: { username: 'string', league: 'string', give: 'string?', get: 'string?', give_picks: 'string?', get_picks: 'string?', partner: 'string?' },
    async run(desk, a) {
      const { entries } = await desk.leagues(a.username);
      const e = needLeague(entries, a.league), dict = await desk.players();
      const split = (t) => String(t || '').split(/[,;\n]| and /).map(x => x.trim()).filter(Boolean);
      const me = e.roster;
      const give = split(a.give).map(q => findPlayer(e, dict, q, me).id);
      let partner = a.partner ? findTeam(e, a.partner) : null;
      const get = split(a.get).map(q => {
        const hit = findPlayer(e, dict, q, partner);
        if (hit.r.roster_id === me.roster_id) throw new Error(`${pName(dict[hit.id])} is already on your team.`);
        if (partner && hit.r.roster_id !== partner.roster_id) throw new Error(`${pName(dict[hit.id])} is on ${teamName(e, hit.r.roster_id)}, not ${teamName(e, partner.roster_id)}.`);
        partner = hit.r; return hit.id;
      });
      if (!partner) throw new Error('Name a player you get, or pass partner.');
      await desk.odds(e);
      const givePicks = split(a.give_picks).map(q => findPick(desk, e, me.roster_id, q));
      const getPicks = split(a.get_picks).map(q => findPick(desk, e, partner.roster_id, q));
      if (!give.length && !get.length && !givePicks.length && !getPicks.length) throw new Error('Nothing in the trade.');

      const val = (id) => desk.engine.ppValueForPlayerId(id, dict) || 0;
      const pv = (x) => desk.engine.ppPickValueFuture(e, x.pick);
      const sendV = give.reduce((t, id) => t + val(id), 0) + givePicks.reduce((t, x) => t + pv(x), 0);
      const getV = get.reduce((t, id) => t + val(id), 0) + getPicks.reduce((t, x) => t + pv(x), 0);

      const ppg = await ppgMaker(desk, e);
      const moved = new Set(give.concat(get));
      const strip = (l) => (l || []).filter(id => !moved.has(id));
      const swap = (r, add) => Object.assign({}, r, { players: strip(r.players).concat(add), starters: strip(r.starters), reserve: strip(r.reserve), taxi: strip(r.taxi) });
      const after = e.allRosters.map(r => r.roster_id === me.roster_id ? swap(r, get) : r.roster_id === partner.roster_id ? swap(r, give) : r);
      const lineOf = (r) => bestLineup(desk, e, dict, ppg, desk.engine.sbStartablePlayers(r)).total;
      const meAfter = after.find(r => r.roster_id === me.roster_id), themAfter = after.find(r => r.roster_id === partner.roster_id);
      const myLine = [lineOf(me), lineOf(meAfter)], theirLine = [lineOf(partner), lineOf(themAfter)];

      let before = null, afterSim = null;
      if (give.length || get.length) {
        before = (await desk.odds(e)).current;
        afterSim = await desk.simulateWith(e, after);
      }
      const others = before && afterSim ? e.allRosters.filter(r => r.roster_id !== me.roster_id && r.roster_id !== partner.roster_id)
        .map(r => ({ team: teamName(e, r.roster_id), playoffs_before_pct: pct(before.playoffProb[r.roster_id]), playoffs_after_pct: pct(afterSim.playoffProb[r.roster_id]),
          d: (afterSim.playoffProb[r.roster_id] || 0) - (before.playoffProb[r.roster_id] || 0) }))
        .filter(x => Math.abs(x.d) >= 0.01).sort((x, y) => Math.abs(y.d) - Math.abs(x.d)).map(({ d, ...x }) => x) : [];
      const r1 = (x) => Math.round(x * 100) / 100;
      return {
        league: e.league.name,
        you_give: give.map(id => ({ name: pName(dict[id]), value: r1(val(id)) })).concat(givePicks.map(x => ({ pick: x.label, value: r1(pv(x)) }))),
        you_get: get.map(id => ({ name: pName(dict[id]), value: r1(val(id)) })).concat(getPicks.map(x => ({ pick: x.label, value: r1(pv(x)) }))),
        partner: teamName(e, partner.roster_id), partner_manager: manager(e, partner.roster_id),
        value: { you_send: r1(sendV), you_get: r1(getV), net_for_you: r1(getV - sendV) },
        lineup_pts_per_week: { you: { before: Math.round(myLine[0] * 10) / 10, after: Math.round(myLine[1] * 10) / 10 },
          them: { before: Math.round(theirLine[0] * 10) / 10, after: Math.round(theirLine[1] * 10) / 10 } },
        odds: before && afterSim ? { you: diffRow(simRow(before, me.roster_id), simRow(afterSim, me.roster_id)),
          them: diffRow(simRow(before, partner.roster_id), simRow(afterSim, partner.roster_id)) } : { note: 'Picks only: no change to this season.' },
        also_moves: others,
        note: 'Value is The Desk dynasty value (elite players about 2.5-3, a mid 1st about 1); a net within about ±0.1-0.3 reads as fair, depending on size. Odds: 10,000 simulated seasons, before and after on the same random draws.',
      };
    },
  },
  trade_ideas: {
    description: "Realistic trade ideas from The Desk's trade engine for one league: what to offer and to whom, with dynasty value, lineup change, and how likely the other team is to accept (a team in the playoff hunt won't give up much of its starting lineup, less as the season goes on). Optional partner (one team) or target (one player you want).",
    input: { username: 'string', league: 'string', partner: 'string?', target: 'string?' },
    async run(desk, a) {
      const { entries } = await desk.leagues(a.username);
      const e = needLeague(entries, a.league), dict = await desk.players();
      await Promise.all(entries.map(x => desk.odds(x).catch(() => null)));
      const ppg = await ppgMaker(desk, e);
      const opts = {};
      if (a.partner) opts.partnerId = findTeam(e, a.partner).roster_id;
      if (a.target) {
        const hit = findPlayer(e, dict, a.target, opts.partnerId != null ? e.allRosters.find(r => r.roster_id === opts.partnerId) : null);
        if (hit.r.roster_id === e.roster.roster_id) throw new Error(`${pName(dict[hit.id])} is already yours.`);
        opts.targetId = hit.id;
      }
      const res = desk.engine.initTradeIdeas.buildIdeas(e, dict, ppg, new Set(), opts);
      const side = (arr) => arr.map(x => x.kind === 'pick' ? { pick: res.name(x), value: Math.round(x.value * 100) / 100 } : { name: res.name(x), value: Math.round(x.value * 100) / 100 });
      const strip = (t) => String(t).replace(/<[^>]+>/g, '').replace(/&minus;/g, '−').replace(/&amp;/g, '&');
      return {
        league: e.league.name,
        your_plan_here: res.mode === 'rebuild' ? 'rebuilding (selling veterans for youth and picks)' : 'contending (buying lineup points)',
        ideas: res.ideas.map(i => ({
          with: teamName(e, i.partner.roster_id), manager: manager(e, i.partner.roster_id),
          you_give: side(i.give), you_get: side(i.get),
          value_net_for_you: Math.round(i.net * 100) / 100,
          your_lineup_change_pts_per_week: i.myGain ? Math.round(i.myGain * 10) / 10 : 0,
          likelihood: i.likelihood || 'possible',
          why: i.why.map(strip),
        })),
        note: res.ideas.length ? 'Run evaluate_trade on any idea to see what it does to both teams\' odds.' : 'No offer lands inside the value window right now.',
      };
    },
  },
});

