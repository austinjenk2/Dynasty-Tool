// Vegas player props for this week's NFL games, from The Odds API,
// stored once in Supabase so everyone who opens the site reads the same
// lines and only the scheduled pulls spend credits.
//
//   GET  /api/props                 this week's stored lines (free)
//   GET  /api/props?season=&week=   a given week's stored lines (free)
//   POST /api/props                 pull now, but only if the stored lines
//                                   are more than 20 hours old -- so a
//                                   friend pressing refresh cannot burn
//                                   the month's credits
//   GET  /api/props?cron=thursday   the weekly full pull (Vercel cron)
//   GET  /api/props?cron=window     About an hour before each kickoff
//                                   window (Thursday, Saturday, Sunday
//                                   morning international games, Sunday
//                                   early/late/night, Monday), after
//                                   inactives land ~90 minutes out:
//                                   re-pull only the games in that window
//                                   where a player who matters to the
//                                   lines has been ruled out since the
//                                   last pull. A Gibbs scratch moves the
//                                   spread, the total and every other
//                                   Lion's props; a backup's does not.
//                                   No such news, no credits.
//
// Credits: one credit per market per game, six markets, so ~96 for a
// sixteen-game week and ~6 a game on Sunday. Free plan: 500 a month.
//
// The page turns the lines into fantasy points itself, in each league's
// own scoring. This function only collects them and strips the
// bookmaker's margin.
//
// Environment:
//   ODDS_API_KEY        The Odds API key. Without it: { mode: 'off' }.
//   DESK_SUPABASE_URL   Supabase project URL.
//   DESK_SUPABASE_KEY   Its publishable key (reads are public; writes go
//                       through save_props_snapshot, which checks the token).
//   PROPS_WRITE_TOKEN   The token save_props_snapshot accepts.
//   CRON_SECRET         Vercel sends it on cron calls; nothing else may
//                       trigger a scheduled pull.

const SPORT = 'americanfootball_nfl';
const MARKETS = [
  'player_pass_yds', 'player_pass_tds', 'player_rush_yds',
  'player_receptions', 'player_reception_yds', 'player_anytime_td',
];
const REFRESH_AFTER_MS = 20 * 3600e3;
const WINDOW_MAX_GAMES = 6;
// Vercel's free plan fires a cron somewhere in its hour, so a window run
// looks at games kicking off in the next two and a half hours.
const WINDOW_AHEAD_MS = 150 * 60e3;

const TEAM_ABBR = {
  'Arizona Cardinals': 'ARI', 'Atlanta Falcons': 'ATL', 'Baltimore Ravens': 'BAL', 'Buffalo Bills': 'BUF',
  'Carolina Panthers': 'CAR', 'Chicago Bears': 'CHI', 'Cincinnati Bengals': 'CIN', 'Cleveland Browns': 'CLE',
  'Dallas Cowboys': 'DAL', 'Denver Broncos': 'DEN', 'Detroit Lions': 'DET', 'Green Bay Packers': 'GB',
  'Houston Texans': 'HOU', 'Indianapolis Colts': 'IND', 'Jacksonville Jaguars': 'JAX', 'Kansas City Chiefs': 'KC',
  'Las Vegas Raiders': 'LV', 'Los Angeles Chargers': 'LAC', 'Los Angeles Rams': 'LAR', 'Miami Dolphins': 'MIA',
  'Minnesota Vikings': 'MIN', 'New England Patriots': 'NE', 'New Orleans Saints': 'NO', 'New York Giants': 'NYG',
  'New York Jets': 'NYJ', 'Philadelphia Eagles': 'PHI', 'Pittsburgh Steelers': 'PIT', 'San Francisco 49ers': 'SF',
  'Seattle Seahawks': 'SEA', 'Tampa Bay Buccaneers': 'TB', 'Tennessee Titans': 'TEN', 'Washington Commanders': 'WAS',
};

// American odds to implied probability (still including the margin).
function implied(price) {
  const p = Number(price);
  if (!Number.isFinite(p) || p === 0) return null;
  return p > 0 ? 100 / (p + 100) : -p / (-p + 100);
}
const median = (xs) => {
  const s = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// One event's bookmakers -> { player: { market: { line, pOver } } }.
// Over/under markets: each book's over and under are normalised to sum to
// one, which removes its margin, and the books are combined by median at
// the most common line. Anytime TD has only a "Yes" side at most books,
// so its margin is taken off with a typical 1.07 overround.
export function collectEvent(ev) {
  const raw = {};
  (ev.bookmakers || []).forEach(bk => (bk.markets || []).forEach(mk => {
    const byPlayer = {};
    (mk.outcomes || []).forEach(o => {
      const who = o.description || o.name;
      if (!who) return;
      (byPlayer[who] = byPlayer[who] || []).push(o);
    });
    Object.keys(byPlayer).forEach(who => {
      const os = byPlayer[who];
      const slot = ((raw[who] = raw[who] || {})[mk.key] = raw[who][mk.key] || []);
      if (mk.key === 'player_anytime_td') {
        const yes = os.find(o => /^yes$/i.test(o.name)) || os.find(o => o.name === who);
        const no = os.find(o => /^no$/i.test(o.name));
        const py = yes ? implied(yes.price) : null;
        if (py == null) return;
        const pn = no ? implied(no.price) : null;
        slot.push({ p: pn != null ? py / (py + pn) : Math.min(0.97, py / 1.07) });
        return;
      }
      const over = os.find(o => /^over$/i.test(o.name));
      const under = os.find(o => /^under$/i.test(o.name));
      if (!over || over.point == null) return;
      const po = implied(over.price), pu = under ? implied(under.price) : null;
      if (po == null) return;
      slot.push({ line: Number(over.point), pOver: pu != null ? po / (po + pu) : po / 1.045 });
    });
  }));
  const out = {};
  Object.keys(raw).forEach(who => {
    Object.keys(raw[who]).forEach(key => {
      const rows = raw[who][key];
      if (!rows.length) return;
      let v;
      if (key === 'player_anytime_td') v = { p: median(rows.map(r => r.p)) };
      else {
        const counts = {};
        rows.forEach(r => { counts[r.line] = (counts[r.line] || 0) + 1; });
        const line = Number(Object.keys(counts).sort((a, b) => counts[b] - counts[a] || a - b)[0]);
        v = { line, pOver: median(rows.filter(r => r.line === line).map(r => r.pOver)), books: rows.length };
      }
      (out[who] = out[who] || {})[key.replace(/^player_/, '')] = v;
    });
  });
  return out;
}


const norm = (n) => String(n || '').toLowerCase().replace(/[.'’-]/g, '').replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '').replace(/\s+/g, ' ').trim();

// ---- Supabase ----------------------------------------------------------
function db() {
  const url = process.env.DESK_SUPABASE_URL, key = process.env.DESK_SUPABASE_KEY;
  if (!url || !key) return null;
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  return {
    async snapshots(season, week) {
      const r = await fetch(`${url}/rest/v1/props_snapshots?season=eq.${encodeURIComponent(season)}&week=eq.${Number(week)}&order=fetched_at.asc&select=*`, { headers });
      if (!r.ok) throw new Error(`Supabase read ${r.status}`);
      return r.json();
    },
    async save(row) {
      const r = await fetch(`${url}/rest/v1/rpc/save_props_snapshot`, {
        method: 'POST', headers,
        body: JSON.stringify({
          p_token: process.env.PROPS_WRITE_TOKEN || '', p_season: String(row.season), p_week: Number(row.week),
          p_kind: row.kind, p_credits: row.credits_remaining == null ? null : Number(row.credits_remaining),
          p_games: row.games,
        }),
      });
      if (!r.ok) throw new Error(`Supabase write ${r.status}`);
    },
  };
}

// The week as stored: the latest full pull, with any later Sunday
// re-pulls laid over it game by game.
function merge(rows) {
  const full = rows.filter(r => r.kind === 'full').pop();
  if (!full) return null;
  const byId = {};
  (full.games || []).forEach(g => { byId[g.id] = g; });
  const updated = [];
  rows.filter(r => r.kind === 'partial' && r.fetched_at > full.fetched_at).forEach(r => {
    (r.games || []).forEach(g => { byId[g.id] = Object.assign({}, g, { updated_at: r.fetched_at }); updated.push(g.home + '-' + g.away); });
  });
  const last = rows[rows.length - 1];
  return {
    fetched_at: full.fetched_at,
    updated_at: last.fetched_at !== full.fetched_at ? last.fetched_at : null,
    updated_games: [...new Set(updated)],
    credits_remaining: last.credits_remaining,
    games: Object.values(byId),
  };
}

// The stored lines for a week, merged, for the MCP server's engine.
export async function readWeekProps(season, week) {
  const store = db();
  if (!store) return null;
  return merge(await store.snapshots(season, week));
}

// ---- Sleeper -------------------------------------------------------------
async function nflState() {
  const r = await fetch('https://api.sleeper.app/v1/state/nfl');
  if (!r.ok) throw new Error(`Sleeper state ${r.status}`);
  const s = await r.json();
  return { season: String(s.season), week: Number(s.week) || 1 };
}
// name|team -> injury status, for the players in the props.
async function injuryIndex() {
  const r = await fetch('https://api.sleeper.app/v1/players/nfl');
  if (!r.ok) throw new Error(`Sleeper players ${r.status}`);
  const dict = await r.json();
  const idx = {};
  Object.values(dict).forEach(p => {
    if (!p || !p.team || !['QB', 'RB', 'WR', 'TE'].includes(p.position)) return;
    idx[norm(p.full_name || [p.first_name, p.last_name].join(' ')) + '|' + p.team] = p.injury_status || null;
  });
  return idx;
}
function injuriesFor(game, idx) {
  const out = {};
  Object.keys(game.players || {}).forEach(name => {
    const k = norm(name);
    const st = idx[k + '|' + game.home] !== undefined ? idx[k + '|' + game.home] : idx[k + '|' + game.away];
    if (st !== undefined) out[name] = st;
  });
  return out;
}
// A player whose absence moves the game: a quarterback, or anyone the
// books expect real yards or a real touchdown chance from.
function matters(props) {
  if (!props) return false;
  if (props.pass_yds) return true;
  const yds = Math.max(props.rush_yds ? props.rush_yds.line : 0, props.reception_yds ? props.reception_yds.line : 0);
  return yds >= 40 || (props.anytime_td && props.anytime_td.p >= 0.3);
}
const OUT = /^(Out|Doubtful|IR|PUP|Sus|NA)$/i;

// ---- The Odds API ---------------------------------------------------------
async function pullGames(key, events) {
  const base = `https://api.the-odds-api.com/v4/sports/${SPORT}`;
  let remaining = null, out = false;
  const games = [];
  // A few at a time: one at a time ran past the function's time limit,
  // and the whole slate at once can trip the API's rate limit, which used
  // to throw away every game. A rate-limited game is retried with a short
  // back-off; whatever comes back is saved.
  const one = async (ev) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await fetch(`${base}/events/${ev.id}/odds?apiKey=${encodeURIComponent(key)}&regions=us&oddsFormat=american&markets=${MARKETS.join(',')}`);
      remaining = r.headers.get('x-requests-remaining') ?? remaining;
      // Out of credits (or a bad key): stop asking, but keep the games
      // that already came back rather than throwing them all away.
      if (r.status === 401 || r.status === 402) { console.log('props: out of credits or key rejected, stopping'); out = true; return; }
      if (r.status === 429) { console.log('props: event', ev.id, 'rate limited, retry', attempt + 1); await new Promise(res => setTimeout(res, 1500 * (attempt + 1))); continue; }
      if (!r.ok) { console.log('props: event', ev.id, 'HTTP', r.status); return; }
      const data = await r.json();
      games.push({
        id: ev.id, kickoff: ev.commence_time,
        home: TEAM_ABBR[ev.home_team] || ev.home_team, away: TEAM_ABBR[ev.away_team] || ev.away_team,
        players: collectEvent(data),
      });
      return;
    }
    console.log('props: event', ev.id, 'gave up after rate limits');
  };
  // Soonest kickoff first, so a short credit balance covers the next games.
  const queue = events.slice().sort((a, b) => Date.parse(a.commence_time) - Date.parse(b.commence_time));
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length && !out) await one(queue.shift());
  }));
  return { games, remaining, out };
}
async function weekEvents(key) {
  // The event list is free; it is the per-game odds that cost credits.
  const r = await fetch(`https://api.the-odds-api.com/v4/sports/${SPORT}/events?apiKey=${encodeURIComponent(key)}`);
  if (!r.ok) throw new Error(`Odds API ${r.status}`);
  const now = Date.now();
  return (await r.json()).filter(e => {
    const t = Date.parse(e.commence_time);
    return t > now - 5 * 3600e3 && t < now + 6 * 86400e3;
  });
}

async function fullPull(key, store, state) {
  const events = await weekEvents(key);
  // Sleeper's injury list (the Sunday baseline) loads alongside the odds;
  // the lines are saved even if it fails.
  const [{ games, remaining }, idx] = await Promise.all([
    pullGames(key, events),
    injuryIndex().catch(e => { console.log('props: injury list failed', e.message); return null; }),
  ]);
  if (idx) games.forEach(g => { g.injuries = injuriesFor(g, idx); });
  console.log('props: pulled', games.length, 'of', events.length, 'games; credits left', remaining);
  if (!games.length) throw new Error(remaining != null && Number(remaining) <= 0 ? 'Odds API is out of credits for the month' : 'No games came back from the Odds API');
  await store.save({ season: state.season, week: state.week, kind: 'full', credits_remaining: remaining, games });
  return { pulled: games.length, credits_remaining: remaining };
}

async function windowPull(key, store, state) {
  const merged = merge(await store.snapshots(state.season, state.week));
  if (!merged) return fullPull(key, store, state);
  const idx = await injuryIndex();
  const now = Date.now();
  const changed = [];
  merged.games.forEach(g => {
    const t = Date.parse(g.kickoff);
    if (t < now || t > now + WINDOW_AHEAD_MS) return;
    const before = g.injuries || {};
    const nowSt = injuriesFor(g, idx);
    const hits = Object.keys(g.players || {}).filter(name =>
      matters(g.players[name]) && OUT.test(nowSt[name] || '') && !OUT.test(before[name] || ''));
    if (hits.length) changed.push({ id: g.id, who: hits });
  });
  if (!changed.length) return { pulled: 0, reason: 'No significant injuries since the last pull' };
  const ids = new Set(changed.slice(0, WINDOW_MAX_GAMES).map(c => c.id));
  const events = (await weekEvents(key)).filter(e => ids.has(e.id));
  const { games, remaining } = await pullGames(key, events);
  games.forEach(g => { g.injuries = injuriesFor(g, idx); });
  await store.save({ season: state.season, week: state.week, kind: 'partial', credits_remaining: remaining, games });
  return { pulled: games.length, because: changed.flatMap(c => c.who), credits_remaining: remaining };
}

export default async function handler(req, res) {
  const key = process.env.ODDS_API_KEY;
  const store = db();
  if (!key || !store) { res.status(200).json({ mode: 'off' }); return; }
  const q = req.query || {};
  try {
    if (q.cron) {
      if (!process.env.CRON_SECRET || req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
        res.status(401).json({ error: 'cron only' });
        return;
      }
      const state = await nflState();
      const out = (q.cron === 'window' || q.cron === 'sunday') ? await windowPull(key, store, state) : await fullPull(key, store, state);
      res.status(200).json(Object.assign({ mode: 'live' }, state, out));
      return;
    }

    const state = q.season && q.week ? { season: String(q.season), week: Number(q.week) } : await nflState();
    let pull = null;
    // ?pull=1 on a GET does the same as POST, under the same 20-hour rule.
    const wantPull = req.method === 'POST' || q.pull === '1';
    if (wantPull) {
      const rows = await store.snapshots(state.season, state.week);
      const last = rows[rows.length - 1];
      pull = (!last || Date.now() - Date.parse(last.fetched_at) > REFRESH_AFTER_MS)
        ? await fullPull(key, store, state)
        : { pulled: 0, reason: 'Stored lines are under 20 hours old' };
    }
    const merged = merge(await store.snapshots(state.season, state.week));
    res.setHeader('Cache-Control', wantPull ? 'no-store' : 's-maxage=300, stale-while-revalidate=600');
    res.status(200).json(Object.assign({ mode: 'live', pull }, state, merged || { games: null }));
  } catch (e) {
    console.log('props: failed', e.message);
    res.status(e.status === 401 ? 401 : e.status === 429 ? 429 : 500).json({ error: String(e.message || 'Props unavailable') });
  }
}
