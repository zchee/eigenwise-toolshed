'use strict';

// claude-code-proxy lists every model it serves on /v1/models and names the provider that serves
// it in display_name as "<id> (<provider>)" (server.rs handler_models). That listing is the source
// of truth for the gateway's proxy routes, so a model the proxy adds becomes a picker row without a
// gateway release.
const CODEX_FAMILY_RE = /^gpt-/;
const PROXY_DISPLAY_NAME_RE = /^(.+) \(([a-z0-9][a-z0-9-]*)\)$/;
// The proxy also lists Claude Code's own model names (haiku, sonnet, opus, fable, claude-*) and
// maps them onto one configured provider, so a client pointed straight at the proxy keeps working.
// Behind the gateway those names are real Claude models served by api.anthropic.com; routing them
// to the proxy would silently replace Claude with another vendor's model.
const ANTHROPIC_STYLE_ALIAS_RE = /^(?:claude-|anthropic-)|^(?:haiku|sonnet|opus|fable)$/;
const PROVIDER_LABELS = Object.freeze({
  antigravity: 'Google AI Ultra plan',
  codex: 'Codex',
  cursor: 'Cursor',
  gemini: 'Gemini API',
  grok: 'Grok',
  kimi: 'Kimi',
  lmstudio: 'LM Studio',
  local: 'Local GGUF',
  muse: 'Muse',
  ollama: 'Ollama Cloud',
  opencode: 'OpenCode',
  vertex: 'Vertex AI',
});

function providerLabel(provider) {
  if (typeof provider !== 'string' || !provider) return 'Proxy';
  return PROVIDER_LABELS[provider] || provider[0].toUpperCase() + provider.slice(1);
}

function proxyModelProviderFromRow(row) {
  const match = typeof row.display_name === 'string' ? row.display_name.match(PROXY_DISPLAY_NAME_RE) : null;
  if (match && match[1] === row.id) return match[2];
  return CODEX_FAMILY_RE.test(row.id) ? 'codex' : null;
}

// [{ id, provider }] in listing order, without Anthropic-style aliases, unattributed rows, or
// repeats. Rows from a proxy old enough to omit the "(provider)" suffix still count as Codex when
// they carry a Codex model id, which is all such a proxy served.
function parseProxyModelListing(rows) {
  if (!Array.isArray(rows)) return [];
  const seen = new Set();
  const routes = [];
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !row.id || ANTHROPIC_STYLE_ALIAS_RE.test(row.id) || seen.has(row.id)) continue;
    const provider = proxyModelProviderFromRow(row);
    if (!provider) continue;
    seen.add(row.id);
    routes.push({ id: row.id, provider });
  }
  return routes;
}

// ~/.claude/model-gateway/models.json predates provider-tagged listings: a list of bare Codex ids.
// Without a live listing nothing else proves which provider owns an id, so only the Codex family
// is accepted; anything else would be advertised and then handed to api.anthropic.com.
function modelsFileRoutes(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id) => typeof id === 'string' && CODEX_FAMILY_RE.test(id)))]
    .map((id) => ({ id, provider: 'codex' }));
}

// Last known listing, keyed by backend id. The worker replaces it on every catalog refresh and the
// CLI loads it from the proxy before it builds a catalog, so resolving an id never needs I/O.
const proxyRoutes = new Map();

// Claude Code takes every model id containing "claude-fable-" for its own Fable: such a row fills
// the /model Fable slot, Claude Code then leaves its native Fable row out, and a second row for the
// same Fable version is merged away. A proxy route serving Fable through another provider
// (vertex/anthropic/claude-fable-5-2) is therefore advertised with that part spelled "fable-".
const CLAUDE_FABLE_ID_PART = 'claude-fable-';
const ADVERTISED_FABLE_ID_PART = 'fable-';

function renamedProxyModelPart(backendId) {
  return backendId.replaceAll(CLAUDE_FABLE_ID_PART, ADVERTISED_FABLE_ID_PART);
}

// A rename that would take another listed route's id is skipped, so no two rows share a picker id.
function advertisedProxyModelPart(backendId) {
  if (typeof backendId !== 'string') return backendId;
  const renamed = renamedProxyModelPart(backendId);
  return renamed !== backendId && proxyRoutes.has(renamed) ? backendId : renamed;
}

// Advertised spelling -> route id, for the routes whose spelling changes.
const routeIdsByAdvertisedPart = new Map();

function setProxyModelRoutes(routes) {
  proxyRoutes.clear();
  routeIdsByAdvertisedPart.clear();
  for (const route of Array.isArray(routes) ? routes : []) {
    if (route && typeof route.id === 'string' && typeof route.provider === 'string') proxyRoutes.set(route.id, route.provider);
  }
  for (const id of proxyRoutes.keys()) {
    const advertised = advertisedProxyModelPart(id);
    if (advertised !== id) routeIdsByAdvertisedPart.set(advertised, id);
  }
}

// The route id behind an advertised spelling, or null when the spelling is not an advertised alias.
// The route's own spelling is not an alias, so a settings file that still names it keeps routing.
function proxyRouteIdForAdvertisedPart(part) {
  if (typeof part !== 'string' || proxyRoutes.has(part)) return null;
  return routeIdsByAdvertisedPart.get(part) ?? null;
}

function proxyModelRoutes() {
  return [...proxyRoutes].map(([id, provider]) => ({ id, provider }));
}

// claude-code-proxy's vertex provider lists each Gemini model twice, under its bare id and as
// vertex/<id>, and sends both to the same upstream model. Only the bare row is advertised; the
// vertex/ spelling stays in the route table, so it still routes when a user types it.
const VERTEX_ID_PREFIX = 'vertex/';

function advertisedProxyRoutes(routes) {
  const vertexIds = new Set(routes.filter(({ provider }) => provider === 'vertex').map(({ id }) => id));
  return routes.filter(({ id, provider }) => !(provider === 'vertex' && id.startsWith(VERTEX_ID_PREFIX) && vertexIds.has(id.slice(VERTEX_ID_PREFIX.length))));
}

// claude-code-proxy's local provider forwards local/gguf to a llama.cpp llama-server on
// 127.0.0.1:$CCP_LLAMA_PORT. Its window is whatever that server was started with, so the last probe
// of the server (lib/local-llama.js) is kept here beside the route table, where policy resolution
// reads it without I/O. null means no probe has run in this process.
let localServer = null;

function setLocalServerState(state) {
  localServer = state && typeof state === 'object' ? Object.freeze({ ...state }) : null;
}

function localServerState() {
  return localServer;
}

// claude-code-proxy's lmstudio provider forwards lmstudio/<model key> to LM Studio's local server.
// A model's window is the context LM Studio loaded it with, so the last answer of that server
// (lib/lmstudio.js) is kept here the same way. null means no probe has run in this process.
let lmStudioServer = null;

function setLmStudioServerState(state) {
  lmStudioServer = state && typeof state === 'object' ? Object.freeze({ ...state }) : null;
}

function lmStudioServerState() {
  return lmStudioServer;
}

// Codex ids stay routable with no listing at all, as they were before listings were read.
function proxyModelProvider(backendId) {
  if (typeof backendId !== 'string' || !backendId) return null;
  if (CODEX_FAMILY_RE.test(backendId)) return 'codex';
  return proxyRoutes.get(backendId) || null;
}

function proxyModelDisplayName(id, provider) {
  return `${id} (${providerLabel(provider)})`;
}

module.exports = {
  ANTHROPIC_STYLE_ALIAS_RE,
  CODEX_FAMILY_RE,
  advertisedProxyModelPart,
  advertisedProxyRoutes,
  lmStudioServerState,
  localServerState,
  modelsFileRoutes,
  parseProxyModelListing,
  providerLabel,
  proxyModelDisplayName,
  proxyModelProvider,
  proxyModelRoutes,
  proxyRouteIdForAdvertisedPart,
  setLmStudioServerState,
  setLocalServerState,
  setProxyModelRoutes,
};
