// The Desk's engine for server-side use (the MCP server).
//
// Everything that decides a number -- the season simulation, playoff and
// title odds, projections, win probability -- comes from
// sim.generated.js, which is extracted from index.html at build time, so
// the server and the site run the same maths. This file only supplies
// what the browser normally would: Sleeper requests, caches, and the
// handful of globals the page code reads.
import { createSimEngine } from './sim.generated.js';
import { readWeekProps } from '../props.js';

const SLEEPER = 'https://api.sleeper.app';

async function getJson(url, fetchImpl) {
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error('Sleeper API ' + res.status + ' on ' + url.replace(SLEEPER, ''));
  return res.json();
}

// One Desk per request (or per warm function instance). Caches live on it.
export function createDesk({ fetch: fetchImpl = globalThis.fetch } = {}) {
  const mem = new Map();
  const localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
  };
  const projCache = {};
  const window = {
    __sleeperWeekMatchupsCache: {},
    __ppPickModel: {},
    __ppPickModelSig: {},
    __ppFreshCache: new WeakMap(),
    __ppLiveWeekFinal: {},
    __sleeperLiveWeek: 0,
    __sleeperPlayerDict: null,
    __sleeperSeasonProjCache: {},
    sleeperLeagueData: {},
    ppDataBucket: () => Math.floor(Date.now() / (30 * 60 * 1000)),
  };
  const engine = createSimEngine({
    window,
    localStorage,
    sleeperFetch: (path) => getJson(SLEEPER + '/v1' + path, fetchImpl),
    sleeperFetchRoot: (path) => getJson(SLEEPER + path, fetchImpl),
  });
  window.sleeperFetch = (path) => getJson(SLEEPER + '/v1' + path, fetchImpl);
  // The live week reads the Desk Projection, as the site does: Sleeper's
  // stat lines rewritten from the stored Vegas props (players ruled out
  // go to zero). Other weeks, or no stored lines, stay Sleeper's.
  const OUT = /^(Out|IR|PUP|Sus|NA)$/i;
  const ZERO = { pass_yd: 0, pass_td: 0, rush_yd: 0, rush_td: 0, rec: 0, rec_yd: 0, rec_td: 0 };
  async function withVegas(season, week, map) {
    if (Number(week) !== Number(window.__sleeperLiveWeek) || !map || !map.__statsMap) return map;
    let data = null;
    try { data = await readWeekProps(season, week); } catch (e) { data = null; }
    const dict = await players();
    // Ruled out is zero whether or not his game has lines.
    Object.keys(map.__statsMap).forEach(id => {
      const p = dict && dict[id];
      if (p && OUT.test(p.injury_status || '')) map.__statsMap[id] = Object.assign({}, ZERO);
    });
    if (!data || !data.games) return map;
    const props = engine.deskProps.match(data.games, dict || {});
    const stats = map.__statsMap;
    Object.keys(props).forEach(id => {
      const p = dict[id];
      if (!p) return;
      if (OUT.test(p.injury_status || '')) { stats[id] = Object.assign({}, ZERO); return; }
      const v = engine.deskProps.toStats(props[id], p.position, stats[id]);
      if (v) stats[id] = v;
    });
    map.__deskVegas = Object.keys(props).length;
    return map;
  }
  window.sleeperGetWeekProjections = (season, week) => {
    const k = season + '_' + week;
    return projCache[k] || (projCache[k] = engine.fetchWeekProjections(season, week, false).then(m => withVegas(season, week, m)));
  };
  window.sbTeamOptimalProjection = (ids, league, projMap) => engine.sbOptimalLineupTotal(ids, league, projMap);
  window.sleeperGetSeasonProjections = (season) => engine.getSeasonProjections(season);

  let statePromise = null, dictPromise = null;
  const state = () => statePromise || (statePromise = window.sleeperFetch('/state/nfl'));
  // The full player list is ~5MB; fetched once per Desk.
  const players = () => dictPromise || (dictPromise = window.sleeperFetch('/players/nfl').then(d => (window.__sleeperPlayerDict = d)));

  // Every NFL game of the week final, from ESPN's scoreboard.
  async function weekAllFinal(season, week) {
    const res = await fetchImpl(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?week=${week}&year=${season}&seasontype=2`);
    if (!res.ok) throw new Error('ESPN ' + res.status);
    const data = await res.json();
    const ev = data.events || [];
    return ev.length > 0 && ev.every(e => {
      const t = e.competitions && e.competitions[0] && e.competitions[0].status && e.competitions[0].status.type;
      return !!t && (t.completed === true || t.state === 'post');
    });
  }

  // A user's leagues for the current season, each as the "entry" shape the
  // page uses: { league, roster, allRosters, users, week }.
  const leaguesCache = new Map();
  function leagues(username) {
    const k = String(username).toLowerCase();
    if (!leaguesCache.has(k)) leaguesCache.set(k, loadLeagues(username).catch(err => { leaguesCache.delete(k); throw err; }));
    return leaguesCache.get(k);
  }
  // A season simulation on rosters as given -- for "what if" questions.
  // Same seed as the real one, so the difference is the change alone.
  async function simulateWith(entry, allRosters) {
    const dict = await players();
    return engine.ppSimulateSeason(Object.assign({}, entry, { allRosters }), dict);
  }
  async function loadLeagues(username) {
    const st = await state();
    const season = st.league_season || st.season;
    const week = Number(st.display_week || st.week) || 0;
    window.__sleeperLiveWeek = week;
    // Is the week being played over? The site reads this off ESPN's slate
    // (ppBuildPickModels); the server has to do the same, or a week whose
    // Monday night game has ended is simulated as still to come until
    // Sleeper rolls the week over on Wednesday.
    if (week) {
      const fin = await weekAllFinal(season, week).catch(() => null);
      if (fin != null) window.__ppLiveWeekFinal[season + '_' + week] = fin;
    }
    const user = await window.sleeperFetch('/user/' + encodeURIComponent(username));
    if (!user || !user.user_id) throw new Error('No Sleeper user named ' + username);
    const list = await window.sleeperFetch(`/user/${user.user_id}/leagues/nfl/${season}`);
    const entries = await Promise.all((list || []).map(async (league) => {
      const [allRosters, users, tradedPicks] = await Promise.all([
        window.sleeperFetch(`/league/${league.league_id}/rosters`),
        window.sleeperFetch(`/league/${league.league_id}/users`),
        window.sleeperFetch(`/league/${league.league_id}/traded_picks`).catch(() => []),
      ]);
      const roster = (allRosters || []).find(r => r.owner_id === user.user_id
        || (Array.isArray(r.co_owners) && r.co_owners.includes(user.user_id)));
      const entry = { league, roster: roster || null, allRosters: allRosters || [], users: users || [], tradedPicks: tradedPicks || [], week };
      window.sleeperLeagueData[league.league_id] = entry;
      return entry;
    }));
    return { user, season, week, entries: entries.filter(e => e.roster) };
  }

  // Runs the season simulation for one league and returns the page's own
  // ppTeamOdds for every team in it.
  // Cached per league for this Desk's life, so a follow-up question
  // doesn't run ten thousand seasons again.
  const oddsCache = new Map();
  function odds(entry) {
    const k = entry.league.league_id + '|' + entry.week + '|' + (window.__ppLiveWeekFinal[entry.league.season + '_' + entry.week] ? 'F' : '');
    if (!oddsCache.has(k)) oddsCache.set(k, runOdds(entry).catch(err => { oddsCache.delete(k); throw err; }));
    return oddsCache.get(k);
  }
  async function runOdds(entry) {
    const dict = await players();
    const current = await engine.ppSimulateSeason(entry, dict);
    // Later drafts' forecasts too, as the page builds them: pick values
    // come from these.
    const future = {};
    for (let k = 1; k <= engine.PP_FORECAST_YEARS_OUT; k++) {
      try { future[k] = engine.ppSimulateFutureYear(entry, dict, k); } catch (e) { future[k] = null; }
    }
    window.__ppPickModel[entry.league.league_id] = { current, future };
    if (!current) return null;
    const teams = {};
    entry.allRosters.forEach(r => { teams[r.roster_id] = engine.ppTeamOdds(entry, r.roster_id); });
    return { current, teams };
  }

  return { leagues, odds, simulateWith, players, state, engine, window };
}
