// The Desk as an MCP server: anyone can add this URL to their own AI
// (Claude, ChatGPT, ...) as a connector and ask about their Sleeper
// leagues. The AI is theirs, so the questions cost The Desk nothing; this
// function only runs the maths (api/_engine). Stateless Streamable HTTP,
// read-only, no login -- Sleeper data is public by username.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { createDesk } from './_engine/desk.js';
import { TOOLS } from './_engine/tools.js';

export const config = { maxDuration: 60 };

const INSTRUCTIONS = `The Desk: dynasty fantasy football analysis for Sleeper leagues.
Every tool takes the user's Sleeper username; ask for it once if you don't know it.
Start with list_leagues. Odds come from a 10,000-season simulation that accounts for injuries, schedule and scoring history.
Report percentages as given. Everything is read-only; nothing is ever changed in Sleeper.`;

// One warm Desk per function instance, refreshed every 10 minutes so
// caches (players, past weeks) are shared between requests but live data
// doesn't go stale.
let desk = null, deskAt = 0;
function getDesk() {
  if (!desk || Date.now() - deskAt > 10 * 60 * 1000) { desk = createDesk(); deskAt = Date.now(); }
  return desk;
}

function buildServer() {
  const server = new McpServer({ name: 'the-desk', version: '0.1.0' }, { instructions: INSTRUCTIONS });
  for (const [name, t] of Object.entries(TOOLS)) {
    const shape = {};
    for (const [k, type] of Object.entries(t.input)) {
      const base = z.string().describe(k === 'username' ? 'Sleeper username' : k === 'league' ? 'League name (or part of it) or league id' : k);
      shape[k] = type.endsWith('?') ? base.optional() : base;
    }
    server.registerTool(name, { description: t.description, inputSchema: shape, annotations: { readOnlyHint: true } }, async (args) => {
      try {
        const out = await t.run(getDesk(), args);
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: String((err && err.message) || err) }] };
      }
    });
  }
  return server;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Authorization');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (req.method === 'GET' && !(req.headers.accept || '').includes('text/event-stream')) {
    res.status(200).json({ name: 'The Desk MCP server', usage: 'Add this URL to your AI as a custom MCP connector.', tools: Object.keys(TOOLS) });
    return;
  }
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST (MCP Streamable HTTP).' }); return; }
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
