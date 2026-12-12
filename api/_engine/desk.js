// The Desk's engine for server-side use (the MCP server).
//
// Everything that decides a number -- the season simulation, playoff and
// title odds, projections, win probability -- comes from
// sim.generated.js, which is extracted from index.html at build time, so
// the server and the site run the same maths. This file only supplies
// what the browser normally would: Sleeper requests, caches, and the
// handful of globals the page code reads.
import { createSimEngine } from './sim.generated.js';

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
    sleeperLeagueData: {},
  };
  const engine = createSimEngine({
    window,
    localStorage,
    sleeperFetch: (path) => getJson(SLEEPER + '/v1' + path, fetchImpl),
    sleeperFetchRoot: (path) => getJson(SLEEPER + path, fetchImpl),
  });
  window.sleeperFetch = (path) => getJson(SLEEPER + '/v1' + path, fetchImpl);
  window.sleeperGetWeekProjections = (season, week) => {
    const k = season + '_' + week;
    return projCache[k] || (projCache[k] = engine.fetchWeekProjections(season, week, false));
  };
  window.sbTeamOptimalProjection = (ids, league, projMap) => engine.sbOptimalLineupTotal(ids, league, projMap);

  let statePromise = null, dictPromise = null;
  const state = () => statePromise || (statePromise = window.sleeperFetch('/state/nfl'));
  // The full player list is ~5MB; fetched once per Desk.
  const players = () => dictPromise || (dictPromise = window.sleeperFetch('/players/nfl').then(d => (window.__sleeperPlayerDict = d)));

  // A user's leagues for the current season, each as the "entry" shape the
  // page uses: { league, roster, allRosters, users, week }.
  async function leagues(username) {
    const st = await state();
    const season = st.league_season || st.season;
    const week = Number(st.display_week || st.week) || 0;
    window.__sleeperLiveWeek = week;
    const user = await window.sleeperFetch('/user/' + encodeURIComponent(username));
    if (!user || !user.user_id) throw new Error('No Sleeper user named ' + username);
    const list = await window.sleeperFetch(`/user/${user.user_id}/leagues/nfl/${season}`);
    const entries = await Promise.all((list || []).map(async (league) => {
      const [allRosters, users] = await Promise.all([
        window.sleeperFetch(`/league/${league.league_id}/rosters`),
        window.sleeperFetch(`/league/${league.league_id}/users`),
      ]);
      const roster = (allRosters || []).find(r => r.owner_id === user.user_id
        || (Array.isArray(r.co_owners) && r.co_owners.includes(user.user_id)));
      const entry = { league, roster: roster || null, allRosters: allRosters || [], users: users || [], week };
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
    const k = entry.league.league_id + '|' + entry.week;
    if (!oddsCache.has(k)) oddsCache.set(k, runOdds(entry).catch(err => { oddsCache.delete(k); throw err; }));
    return oddsCache.get(k);
  }
  async function runOdds(entry) {
    const dict = await players();
    const current = await engine.ppSimulateSeason(entry, dict);
    window.__ppPickModel[entry.league.league_id] = { current, future: null };
    if (!current) return null;
    const teams = {};
    entry.allRosters.forEach(r => { teams[r.roster_id] = engine.ppTeamOdds(entry, r.roster_id); });
    return { current, teams };
  }

  return { leagues, odds, players, state, engine, window };
}
