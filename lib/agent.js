// Agent-facing endpoints: a read-only JSON API and MCP server over the tracked
// Binance token list, plus the discovery documents that point agents at them
// (RFC 9727 api-catalog, MCP server card, agent-skills index, ARD ai-catalog,
// a Markdown rendition of the homepage). Production only — server.js does not
// serve these, the same as robots.txt and sitemap.xml.
//
// Everything here is answered from data/tracked-tokens.json bundled into the
// Worker. Nothing calls an upstream, so unlike the proxy routes these carry
// `Access-Control-Allow-Origin: *`: there is no quota for another origin to spend.

import RAW_TOKENS from '../data/tracked-tokens.json';

const ORIGIN = 'https://shitcoin.io';
const VERSION = '1.0.0';
const STATUSES = ['monitoring', 'delisting', 'delisted', 'restored'];
const MCP_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'];

const CORS = { 'Access-Control-Allow-Origin': '*' };
const SKILL_NAME = 'shitcoin-delistings';
const SKILL_PATH = `/.well-known/agent-skills/${SKILL_NAME}/SKILL.md`;

// Same auto-transition as index.html: a 'delisting' coin past its date is
// 'delisted'. Status is computed, never hand-edited to track the calendar.
function trackedTokens() {
  const today = new Date().toISOString().slice(0, 10);
  return RAW_TOKENS.map(t => {
    const o = { ...t };
    if (o.status === 'delisting' && o.delistDate && o.delistDate < today) o.status = 'delisted';
    return o;
  });
}

const STATUS_TEXT =
  'monitoring = Binance has applied its Monitoring Tag; ' +
  'delisting = Binance has announced removal on delistDate; ' +
  'delisted = removed from Binance; ' +
  'restored = the Monitoring Tag was lifted (restoreDate).';

const TOOLS = [
  {
    name: 'get_delisting_status',
    title: 'Delisting status for a ticker',
    description:
      'Look up one ticker (e.g. "JASMY") in shitcoin.io\'s list of coins Binance has tagged for monitoring or ' +
      'delisting. Returns the record, or tracked:false if Binance has never flagged it. ' + STATUS_TEXT,
    inputSchema: {
      type: 'object',
      properties: { symbol: { type: 'string', description: 'Ticker symbol, case-insensitive, e.g. "FTT".' } },
      required: ['symbol'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'list_tokens',
    title: 'List tracked tokens',
    description:
      'List every coin shitcoin.io tracks on Binance, optionally filtered by status. ' + STATUS_TEXT,
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', enum: STATUSES, description: 'Only return coins with this status.' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

function lookup(symbol) {
  const sym = String(symbol || '').trim().toUpperCase();
  const t = trackedTokens().find(x => x.sym === sym);
  return t ? { tracked: true, ...t } : { tracked: false, sym };
}

function list(status) {
  const all = trackedTokens();
  return status ? all.filter(t => t.status === status) : all;
}

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', ...CORS, ...extra },
  });
}

// ---- MCP (Streamable HTTP, stateless, JSON responses only — no SSE) ----

function rpc(id, result) { return json({ jsonrpc: '2.0', id, result }, 200, { 'Cache-Control': 'no-store' }); }
function rpcError(id, code, message, status = 200) {
  return json({ jsonrpc: '2.0', id, error: { code, message } }, status, { 'Cache-Control': 'no-store' });
}

function callTool(name, args) {
  if (name === 'get_delisting_status') {
    if (typeof args.symbol !== 'string' || !args.symbol.trim()) return null;
    return lookup(args.symbol);
  }
  if (name === 'list_tokens') {
    if (args.status !== undefined && !STATUSES.includes(args.status)) return null;
    const tokens = list(args.status);
    return { count: tokens.length, tokens };
  }
  return undefined;
}

async function handleMcp(request) {
  const mcpCors = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id',
  };
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...CORS, ...mcpCors } });
  if (request.method !== 'POST') {
    return rpcError(null, -32000, 'POST a JSON-RPC message to this endpoint; there is no SSE stream.', 405);
  }
  let msg;
  try { msg = await request.json(); } catch { return rpcError(null, -32700, 'Parse error', 400); }
  if (Array.isArray(msg)) return rpcError(null, -32600, 'Batch requests are not supported', 400);
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg && msg.id !== undefined ? msg.id : null, -32600, 'Invalid Request', 400);
  }
  // Notifications (no id) and client responses get 202 with no body.
  if (msg.id === undefined) return new Response(null, { status: 202, headers: CORS });

  const params = msg.params || {};
  switch (msg.method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      return rpc(msg.id, {
        protocolVersion: MCP_PROTOCOLS.includes(asked) ? asked : MCP_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'shitcoin-io', title: 'shitcoin.io delisting monitor', version: VERSION },
        instructions: 'Read-only data on coins Binance has tagged for monitoring or delisting. ' + STATUS_TEXT,
      });
    }
    case 'ping':
      return rpc(msg.id, {});
    case 'tools/list':
      return rpc(msg.id, { tools: TOOLS });
    case 'tools/call': {
      const out = callTool(params.name, params.arguments || {});
      if (out === undefined) return rpcError(msg.id, -32602, `Unknown tool: ${params.name}`);
      if (out === null) {
        return rpc(msg.id, { isError: true, content: [{ type: 'text', text: 'Invalid arguments for ' + params.name }] });
      }
      return rpc(msg.id, { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out });
    }
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

// ---- Documents ----

const SKILL_MD = `---
name: ${SKILL_NAME}
description: Check whether a crypto token is on Binance's monitoring-tag list or scheduled for delisting, using shitcoin.io's public data.
---

# shitcoin.io delisting data

shitcoin.io tracks every coin Binance has put under its Monitoring Tag or announced
for delisting, with dates taken from Binance's own announcements. Use it before
recommending, holding or trading a coin listed on Binance.

Statuses: ${STATUS_TEXT}

## Ways to read it

- **JSON**: \`GET ${ORIGIN}/tokens.json\`, the full list (\`?status=delisting\` filters).
  Schema: ${ORIGIN}/openapi.json
- **MCP** (Streamable HTTP, no auth): \`${ORIGIN}/mcp\` with tools
  \`get_delisting_status(symbol)\` and \`list_tokens(status?)\`.
- **Markdown**: \`GET ${ORIGIN}/\` with \`Accept: text/markdown\`.

A ticker that is not in the list has never been flagged by Binance. That is not
the same as being safe, and coins Coinbase delists are not covered by this data.
Records do not include live prices. The website adds those, plus Coinbase listing
status, client-side.

This is information, not financial advice.
`;

const OPENAPI = {
  openapi: '3.1.0',
  info: {
    title: 'shitcoin.io tracked tokens',
    version: VERSION,
    description: 'Coins Binance has tagged for monitoring or announced for delisting. Read-only, no auth. ' + STATUS_TEXT,
  },
  servers: [{ url: ORIGIN }],
  paths: {
    '/tokens.json': {
      get: {
        operationId: 'listTokens',
        summary: 'List tracked tokens',
        parameters: [{ name: 'status', in: 'query', required: false, schema: { type: 'string', enum: STATUSES } }],
        responses: {
          200: {
            description: 'Tracked tokens',
            content: { 'application/json': { schema: {
              type: 'object',
              required: ['asOf', 'exchange', 'count', 'tokens'],
              properties: {
                asOf: { type: 'string', format: 'date' },
                exchange: { const: 'binance' },
                count: { type: 'integer' },
                tokens: { type: 'array', items: { $ref: '#/components/schemas/Token' } },
              },
            } } },
          },
          400: { description: 'Unknown status value' },
        },
      },
    },
  },
  components: {
    schemas: {
      Token: {
        type: 'object',
        required: ['sym', 'name', 'status', 'monDate'],
        properties: {
          sym: { type: 'string', description: 'Ticker symbol' },
          name: { type: 'string' },
          status: { type: 'string', enum: STATUSES },
          monDate: { type: ['string', 'null'], format: 'date', description: 'Date the Monitoring Tag was applied; null when unknown or the coin was delisted without one' },
          delistDate: { type: ['string', 'null'], format: 'date' },
          restoreDate: { type: ['string', 'null'], format: 'date' },
          resources: {
            type: 'array',
            items: { type: 'object', properties: { label: { type: 'string' }, url: { type: 'string' }, note: { type: 'string' } } },
          },
        },
      },
    },
  },
};

const SERVER_CARD = {
  version: '1.0',
  protocolVersion: MCP_PROTOCOLS[0],
  serverInfo: { name: 'shitcoin-io', title: 'shitcoin.io delisting monitor', version: VERSION },
  description: 'Read-only lookups of coins Binance has tagged for monitoring or delisting.',
  documentationUrl: ORIGIN + SKILL_PATH,
  transport: { type: 'streamable-http', endpoint: ORIGIN + '/mcp' },
  capabilities: { tools: { listChanged: false } },
  authentication: { required: false },
  tools: TOOLS,
};

const API_CATALOG = {
  linkset: [
    {
      anchor: ORIGIN + '/tokens.json',
      'service-desc': [{ href: ORIGIN + '/openapi.json', type: 'application/vnd.oai.openapi+json' }],
      'service-doc': [{ href: ORIGIN + SKILL_PATH, type: 'text/markdown' }],
    },
    {
      anchor: ORIGIN + '/mcp',
      'service-desc': [{ href: ORIGIN + '/.well-known/mcp/server-card.json', type: 'application/json' }],
      'service-doc': [{ href: ORIGIN + SKILL_PATH, type: 'text/markdown' }],
    },
  ],
};

const AI_CATALOG = {
  specVersion: '1.0',
  host: { displayName: 'shitcoin.io', identifier: 'did:web:shitcoin.io' },
  entries: [
    {
      identifier: 'urn:air:shitcoin.io:mcp:delistings',
      displayName: 'shitcoin.io delisting monitor (MCP)',
      type: 'application/mcp-server-card+json',
      url: ORIGIN + '/.well-known/mcp/server-card.json',
      representativeQueries: [
        'is JASMY being delisted from Binance',
        'which coins does Binance plan to delist',
        'is this token under the Binance monitoring tag',
      ],
    },
    {
      identifier: 'urn:air:shitcoin.io:api:tokens',
      displayName: 'shitcoin.io tracked tokens API',
      type: 'application/vnd.oai.openapi+json',
      url: ORIGIN + '/openapi.json',
      representativeQueries: [
        'list of Binance monitoring tag coins as JSON',
        'upcoming Binance delisting dates',
      ],
    },
    {
      identifier: `urn:air:shitcoin.io:skill:${SKILL_NAME}`,
      displayName: 'Check Binance delisting risk',
      type: 'text/markdown',
      url: ORIGIN + SKILL_PATH,
      representativeQueries: [
        'how do I check if a crypto token is being delisted',
        'Binance delisting risk for a coin',
      ],
    },
  ],
};

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// ---- Markdown rendition of the homepage ----

export function wantsMarkdown(request) {
  return (request.headers.get('Accept') || '').split(',').some(part => {
    const [type, ...params] = part.toLowerCase().split(';').map(s => s.trim());
    const q = params.find(p => p.startsWith('q='));
    return type === 'text/markdown' && (!q || parseFloat(q.slice(2)) > 0);
  });
}

export function markdownResponse() {
  const all = trackedTokens();
  const by = s => all.filter(t => t.status === s);
  const table = (rows, cols) =>
    rows.length === 0 ? '_None._\n' :
      `| ${cols.map(c => c[0]).join(' | ')} |\n| ${cols.map(() => '---').join(' | ')} |\n` +
      rows.map(t => `| ${cols.map(c => String(t[c[1]] ?? '—').replace(/\|/g, '\\|')).join(' | ')} |`).join('\n') + '\n';

  const delisting = by('delisting').sort((a, b) => (a.delistDate || '').localeCompare(b.delistDate || ''));
  const monitoring = by('monitoring').sort((a, b) => (a.monDate || '').localeCompare(b.monDate || ''));
  const restored = by('restored').sort((a, b) => (b.restoreDate || '').localeCompare(a.restoreDate || ''));
  const delisted = by('delisted').sort((a, b) => (b.delistDate || '').localeCompare(a.delistDate || ''));

  const md = `# shitcoin.io: Crypto Delisting Monitor

Coins Binance has tagged for monitoring or announced for delisting, as of ${new Date().toISOString().slice(0, 10)}.
The live site adds prices, risk scores, order-book depth and Coinbase listing status.
Those are computed in the browser and are not part of this page.

Machine-readable: [tokens.json](${ORIGIN}/tokens.json) · [OpenAPI](${ORIGIN}/openapi.json) · MCP at \`${ORIGIN}/mcp\`

Statuses: ${STATUS_TEXT}

## Scheduled for delisting (${delisting.length})

${table(delisting, [['Ticker', 'sym'], ['Name', 'name'], ['Delist date', 'delistDate'], ['Tagged', 'monDate']])}
## Under Binance Monitoring Tag (${monitoring.length})

${table(monitoring, [['Ticker', 'sym'], ['Name', 'name'], ['Tagged', 'monDate']])}
## Tag lifted (${restored.length})

${table(restored, [['Ticker', 'sym'], ['Name', 'name'], ['Tagged', 'monDate'], ['Restored', 'restoreDate']])}
## Delisted (${delisted.length})

${table(delisted, [['Ticker', 'sym'], ['Name', 'name'], ['Delisted', 'delistDate']])}
---
Information only, not financial advice. [Terms](${ORIGIN}/terms) · [Privacy](${ORIGIN}/privacy)
`;
  return new Response(md, {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      'Vary': 'Accept',
      'x-markdown-tokens': String(Math.ceil(md.length / 4)),
      ...CORS,
    },
  });
}

// Link header for the homepage (RFC 8288 / RFC 9727 §3).
export const HOMEPAGE_LINK = [
  '</.well-known/api-catalog>; rel="api-catalog"',
  '</openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json"',
  `<${SKILL_PATH}>; rel="service-doc"; type="text/markdown"`,
].join(', ');

// Returns a Response for an agent route, or null if the path is not one.
export async function agentRoute(request, url) {
  switch (url.pathname) {
    case '/mcp':
      return handleMcp(request);
    case '/tokens.json': {
      const status = url.searchParams.get('status');
      if (status && !STATUSES.includes(status)) {
        return json({ error: `status must be one of ${STATUSES.join(', ')}` }, 400);
      }
      const tokens = list(status);
      return json({ asOf: new Date().toISOString().slice(0, 10), exchange: 'binance', count: tokens.length, tokens });
    }
    case '/openapi.json':
      return json(OPENAPI);
    case '/.well-known/api-catalog':
      return json(API_CATALOG, 200, { 'Content-Type': 'application/linkset+json', 'Link': '</.well-known/api-catalog>; rel="api-catalog"' });
    case '/.well-known/mcp/server-card.json':
      return json(SERVER_CARD);
    case '/.well-known/ai-catalog.json':
      return json(AI_CATALOG);
    case '/.well-known/agent-skills/index.json':
      return json({
        $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
        skills: [{
          name: SKILL_NAME,
          type: 'skill-md',
          description: 'Check whether a crypto token is on Binance\'s monitoring-tag list or scheduled for delisting.',
          url: ORIGIN + SKILL_PATH,
          digest: 'sha256:' + await sha256(SKILL_MD),
        }],
      });
    case SKILL_PATH:
      return new Response(SKILL_MD, {
        headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'public, max-age=300', ...CORS },
      });
    default:
      return null;
  }
}
