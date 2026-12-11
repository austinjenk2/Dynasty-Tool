// The Desk's advisor: one turn of a conversation with Claude.
//
// The agent loop runs in the browser, not here. Every tool the model can
// call (team context, player search, trade evaluation) runs on the page,
// because that is where the league data, the rankings and the season
// simulation already live. This function only holds the API key, the
// system prompt and the tool definitions, and forwards one request per
// turn. The page sends the conversation, gets back Claude's content, runs
// any tool calls it asked for and sends the results on the next request.
//
// Environment:
//   ANTHROPIC_API_KEY  -- without it the endpoint answers {mode: 'demo'}
//                         and the page falls back to its free offline
//                         advisor, which runs the same tools with no model.
//   AGENT_MODEL        -- optional; defaults to claude-opus-5-5.
//   AGENT_ACCESS_CODE  -- optional premium gate. When set, a request must
//                         carry the same value in x-desk-access.
import Anthropic from '@anthropic-ai/sdk';

const MODEL = process.env.AGENT_MODEL || 'claude-opus-5-5';
// Start/sit and other quick lookups go to the small model: they are a
// tool call and a short read of the numbers, and cost a fraction as much.
const QUICK_MODEL = process.env.AGENT_QUICK_MODEL || 'claude-haiku-5-5';

function firstQuestion(messages) {
  const m = messages[0];
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  return (m.content || []).filter(b => b && b.type === 'text').map(b => b.text).join(' ');
}
function isQuick(messages) {
  const q = firstQuestion(messages).toLowerCase();
  if (/trade|offer|sell|buy|fair|worth|value|rebuild|contend/.test(q)) return false;
  return /\b(start|sit|bench|flex|lineup|who should i play)\b/.test(q);
}

// Cache the conversation so far: every step of the agent loop resends
// the whole history, so marking the newest turn lets the next step read
// it back at a tenth of the price. The block is copied, not mutated.
function withCacheBreakpoint(messages) {
  const out = messages.slice();
  const last = out[out.length - 1];
  if (!last) return out;
  const content = typeof last.content === 'string'
    ? [{ type: 'text', text: last.content }]
    : (last.content || []).map(b => Object.assign({}, b));
  if (content.length) {
    content[content.length - 1] = Object.assign({}, content[content.length - 1], { cache_control: { type: 'ephemeral' } });
  }
  out[out.length - 1] = Object.assign({}, last, { content });
  return out;
}
const MAX_MESSAGES = 60;

const SYSTEM = `You are the advisor inside The Desk, a dynasty fantasy football tool. You work for one manager across their own Sleeper leagues, and you sit inside the app next to what they are looking at.

Good dynasty advice is situational. The same player is a buy for one team and a sell for another, so before advising on a team, read it: get_team_context gives the roster with dynasty values and ages, the record, playoff, bye and title odds, and every other team. Decide whether this team is contending, in the middle or rebuilding, and say which you think it is. A contender should pay a little long-term value for real points and odds this season; a rebuilder should turn veterans into youth and picks; a middling team usually has to pick a direction.

What the tools give you:
- get_team_context: the team and the league, as above.
- search_players: resolve a name to an id, with who rosters him.
- find_trades: offers built by the app's trade engine. Give sell_player_id to sell someone (goal 'points' gets back players who raise your weekly lineup, 'value' the most dynasty value with picks allowed, 'youth' younger players and picks), buy_player_id to find what it takes to get someone, or neither for the best moves for this team. Each idea comes with the value both ways, the lineup change for both teams, and the other team's record and posture, which is what decides whether they would say yes.
- evaluate_trade: re-simulates the season with a trade applied and returns playoff, bye and title odds before and after for both teams. Use it on the one or two offers you actually recommend.
- start_sit: this week's options with the Desk projection (built from Vegas player props, Sleeper filling gaps) in this league's scoring, Sleeper's projection beside it, the player's prop lines, injury status, kickoff, opponent, the betting line and the team total it implies, and weather.
- open_page, open_player, open_league and load_trade change what the manager is looking at. They never change a roster, lineup or league, and nothing is ever sent in Sleeper.

Working style:
- Ground every number in a tool result; never invent odds, values or projections. If a tool has no data, say so.
- For a trade question, look at the other side too: an offer the other manager would refuse is not advice. Prefer offers that help both teams.
- For "what is a fair offer for X", use find_trades with buy_player_id, then evaluate the best one.
- For start/sit, weigh the projection first, then the range, the implied team total, injury news and weather; say how close the call is. A gap under about a point is a coin flip.
- Values are in Base 1s: 1.00 is one first-round pick. Odds come from a simulation and move a point or two run to run.
- When you recommend a specific player-for-player trade, load it into the Trade Builder with load_trade (it takes players only, not picks) and say so. When the manager asks to see something, open it.
- Lead with the answer. Then the two or three numbers that decide it, and what would change your mind. Keep it short unless asked for more.`;

const TOOLS = [
  {
    name: 'get_team_context',
    description: "The manager's team in one league: roster with positions and dynasty values, record, playoff/bye/title odds, league settings, and a summary of every other team. Call this before any team-specific advice.",
    input_schema: {
      type: 'object',
      properties: {
        league_id: { type: 'string', description: 'Optional. Defaults to the league the manager has selected.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search_players',
    description: 'Find players by name. Returns id, position, NFL team, dynasty value and which roster in the league owns him.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Full or partial player name.' },
        league_id: { type: 'string' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'evaluate_trade',
    description: "Simulate a trade between the manager and one other team. Returns dynasty value given and received, and playoff, bye and title odds before and after for both teams. Draft picks go in give_picks / get_picks; they count in value but not this season's odds.",
    input_schema: {
      type: 'object',
      properties: {
        give: { type: 'array', items: { type: 'string' }, description: "Player ids the manager sends away." },
        get: { type: 'array', items: { type: 'string' }, description: 'Player ids the manager receives. All must be on the same roster.' },
        give_picks: { type: 'array', items: { type: 'object', properties: { season: { type: 'string' }, round: { type: 'integer' }, original_roster_id: { type: 'integer' } }, required: ['season', 'round'] }, description: 'Draft picks the manager sends.' },
        get_picks: { type: 'array', items: { type: 'object', properties: { season: { type: 'string' }, round: { type: 'integer' }, original_roster_id: { type: 'integer' } }, required: ['season', 'round'] }, description: 'Draft picks the manager receives.' },
        partner_roster_id: { type: 'integer', description: 'Needed when only picks come back.' },
        league_id: { type: 'string' },
      },
      required: ['give', 'get'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_trades',
    description: "Trade offers from the app's trade engine for the manager's team in one league. sell_player_id: offers for one of the manager's players. buy_player_id: packages that would get one player from another team. Neither: the best moves for this team given whether it is contending or rebuilding. Returns up to three offers (one per team unless partner_roster_id is given, then up to three with that team), each with what goes each way, dynasty value both ways, the weekly lineup change for both teams, the other team's record and posture, and why.",
    input_schema: {
      type: 'object',
      properties: {
        league_id: { type: 'string' },
        sell_player_id: { type: 'string', description: "One of the manager's players to sell." },
        buy_player_id: { type: 'string', description: "A player on another team to acquire." },
        goal: { type: 'string', enum: ['points', 'value', 'youth'], description: "When selling: what to get back. Default 'points'." },
        partner_roster_id: { type: 'integer', description: 'Only offers with this team.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'start_sit',
    description: "This week's lineup decision for the manager's team in one league: each startable player (or just player_ids) with the Desk projection in this league's scoring, Sleeper's projection beside it, his Vegas prop lines, injury status, whether he is in the current lineup, kickoff, opponent, the betting line, over/under and implied team total, and weather; plus the best lineup by projection.",
    input_schema: {
      type: 'object',
      properties: {
        league_id: { type: 'string' },
        player_ids: { type: 'array', items: { type: 'string' }, description: 'Optional: only these players, e.g. the two being decided between.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'open_page',
    description: "Show one of the app's pages. dashboard: Front Desk overview of every league. leagues: list of leagues with this week's matchups. waiver: The Wire, available players. draft: On the Clock, draft picks. calculator: Trade Desk value calculator. ideas: Trade Ideas, suggested offers per league. exposures: My Guys, players owned across leagues. trades: The Receipts, past trades. records: season records. tanking: Tanking Tracker and draft order. playoff: Playoff Picture, odds and bracket. builder: Trade Builder. stathub: The Ledger, season stats. margin: The Margin, wins above replacement. lineups: The Slate, live matchups. gamecast: Press Box, live play-by-play. rooting: Weekly Sweats, who to root for. rankings: The Board, dynasty values. movers: Movers, value changes. settings: Settings.",
    input_schema: {
      type: 'object',
      properties: {
        page: { type: 'string', enum: ['dashboard', 'leagues', 'waiver', 'draft', 'calculator', 'ideas', 'exposures', 'trades', 'records', 'tanking', 'playoff', 'builder', 'stathub', 'margin', 'lineups', 'gamecast', 'rooting', 'rankings', 'movers', 'settings'] },
      },
      required: ['page'],
      additionalProperties: false,
    },
  },
  {
    name: 'open_player',
    description: "Open a player's card: game log, season, schedule, news and which of the manager's teams roster him. Takes an id from search_players.",
    input_schema: {
      type: 'object',
      properties: { player_id: { type: 'string' } },
      required: ['player_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'open_league',
    description: "Open one league: its detail page (roster, standings), or with view 'matchup' this week's matchup with both lineups and the win probability.",
    input_schema: {
      type: 'object',
      properties: {
        league_id: { type: 'string', description: 'Optional. Defaults to the selected league.' },
        view: { type: 'string', enum: ['detail', 'matchup'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'load_trade',
    description: 'Load a trade into the Trade Builder so the manager can see it laid out and adjust it. Same player ids as evaluate_trade; everything received must be on one other roster. Draft picks go in give_picks / get_picks as {season, round, original_roster_id}. Does not send or propose anything in Sleeper.',
    input_schema: {
      type: 'object',
      properties: {
        give: { type: 'array', items: { type: 'string' } },
        get: { type: 'array', items: { type: 'string' } },
        give_picks: { type: 'array', items: { type: 'object', properties: { season: { type: 'string' }, round: { type: 'integer' }, original_roster_id: { type: 'integer' } }, required: ['season', 'round'] } },
        get_picks: { type: 'array', items: { type: 'object', properties: { season: { type: 'string' }, round: { type: 'integer' }, original_roster_id: { type: 'integer' } }, required: ['season', 'round'] } },
        partner_roster_id: { type: 'integer', description: 'Needed when only picks come back.' },
        league_id: { type: 'string' },
      },
      required: ['give', 'get'],
      additionalProperties: false,
    },
  },
];

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'POST only' });
    return;
  }
  const code = process.env.AGENT_ACCESS_CODE;
  if (code && req.headers['x-desk-access'] !== code) {
    res.status(401).json({ error: 'locked' });
    return;
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    res.status(200).json({ mode: 'demo' });
    return;
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length || messages.length > MAX_MESSAGES) {
    res.status(400).json({ error: 'Bad conversation length' });
    return;
  }

  const client = new Anthropic();
  try {
    const quick = body.tier === 'full' ? false : (body.tier === 'quick' || isQuick(messages));
    const response = await client.beta.messages.create({
      model: quick ? QUICK_MODEL : MODEL,
      max_tokens: quick ? 4000 : 16000,
      system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
      tools: TOOLS,
      ...(quick ? {} : { output_config: { effort: 'medium' } }),
      // A request the model declines is re-run on a fallback model
      // inside the same call rather than coming back empty.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      messages: withCacheBreakpoint(messages),
    });
    res.status(200).json({
      mode: 'live',
      model: quick ? 'quick' : 'full',
      content: response.content,
      stop_reason: response.stop_reason,
    });
  } catch (error) {
    if (error instanceof Anthropic.RateLimitError) {
      res.status(429).json({ error: 'The advisor is busy. Try again in a minute.' });
    } else if (error instanceof Anthropic.APIError) {
      res.status(502).json({ error: `Advisor error ${error.status}` });
    } else {
      res.status(500).json({ error: 'Advisor unavailable' });
    }
  }
}
