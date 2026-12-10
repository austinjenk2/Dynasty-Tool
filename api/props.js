// Vegas player props for this week's NFL games, from The Odds API.
//
// The key stays here; the page asks for one week of props and turns them
// into fantasy points itself, in each league's own scoring. This function
// only collects the lines and strips the bookmaker's margin: for every
// player and market it returns the consensus line and the fair chance of
// the over (or, for anytime TD, of a touchdown).
//
// Credits: props are priced per market per game, so one full pull is about
// six credits a game, ~96 for a sixteen-game week. The free plan has 500 a
// month. The response is cached at the edge for a day, and the page keeps
// its own copy per week and only refetches when asked, so ordinary page
// loads never spend credits.
//
// Environment:
//   ODDS_API_KEY -- without it the endpoint answers { mode: 'off' }.

const SPORT = 'americanfootball_nfl';
const MARKETS = [
  'player_pass_yds', 'player_pass_tds', 'player_rush_yds',
  'player_receptions', 'player_reception_yds', 'player_anytime_td',
];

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

export default async function handler(req, res) {
  const key = process.env.ODDS_API_KEY;
  if (!key) { res.status(200).json({ mode: 'off' }); return; }
  const base = `https://api.the-odds-api.com/v4/sports/${SPORT}`;
  try {
    // The event list is free; it is the per-game odds that cost credits.
    const evRes = await fetch(`${base}/events?apiKey=${encodeURIComponent(key)}`);
    if (!evRes.ok) { res.status(502).json({ error: `Odds API ${evRes.status}` }); return; }
    const events = await evRes.json();
    // This week: games kicking off in the next six days, plus any already
    // under way today.
    const now = Date.now();
    const week = events.filter(e => {
      const t = Date.parse(e.commence_time);
      return t > now - 5 * 3600e3 && t < now + 6 * 86400e3;
    });
    let remaining = null, used = null;
    const games = [];
    for (const ev of week) {
      const url = `${base}/events/${ev.id}/odds?apiKey=${encodeURIComponent(key)}&regions=us&oddsFormat=american&markets=${MARKETS.join(',')}`;
      const r = await fetch(url);
      remaining = r.headers.get('x-requests-remaining') ?? remaining;
      used = r.headers.get('x-requests-used') ?? used;
      if (r.status === 401 || r.status === 429) {
        res.status(r.status === 401 ? 401 : 429).json({ error: r.status === 401 ? 'Odds API key rejected or out of credits' : 'Odds API rate limit' });
        return;
      }
      if (!r.ok) continue;
      const data = await r.json();
      games.push({
        id: ev.id,
        kickoff: ev.commence_time,
        home: TEAM_ABBR[ev.home_team] || ev.home_team,
        away: TEAM_ABBR[ev.away_team] || ev.away_team,
        players: collectEvent(data),
      });
    }
    res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=3600');
    res.status(200).json({ mode: 'live', fetched_at: new Date().toISOString(), credits_remaining: remaining, credits_used: used, games });
  } catch (e) {
    res.status(500).json({ error: 'Props unavailable' });
  }
}
