'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { startCountingProxy, startGateway, spawnGatewayProcess, spawnGatewayProcessSync } = require('./support.js');

const CLI = path.join(__dirname, '..', 'bin', 'model-gateway.js');
const COMMANDS = path.join(__dirname, '..', 'lib', 'commands.js');
const WORKER = path.join(__dirname, '..', 'lib', 'request-worker.js');
const PINS = path.join(__dirname, '..', 'lib', 'pins.js');
const RUNTIME = path.join(__dirname, '..', 'lib', 'runtime.js');

// Neutralize a machine-set override so the default-window assertions are
// deterministic; the override test sets it explicitly in its own child env.
delete process.env.CODEX_GATEWAY_CONTEXT_WINDOW;
delete process.env.CODEX_GATEWAY_COMPACT_TRIGGER;
// In-process requires read the saved context-window setting from the home directory; a machine's own
// setting must not change what these assertions see.
const inProcessHome = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-context-window-'));
process.env.HOME = inProcessHome;
process.env.USERPROFILE = inProcessHome;
test.after(() => fs.rmSync(inProcessHome, { recursive: true, force: true }));

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function request(port, method, pathname, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path: pathname,
      headers: { ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}), ...extraHeaders }
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function requestStream(port, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/v1/messages',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function waitForShim(port) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const response = await request(port, 'GET', '/healthz');
      if (response.status === 200) return;
    } catch { /* still starting */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('shim did not start');
}

async function waitForStartupPolicyLines(output, expectedCount) {
  const deadline = Date.now() + 5000;
  let lines = [];
  while (Date.now() < deadline) {
    lines = output.text.split(/\r?\n/).filter((line) => line.startsWith('model-gateway: sentry policy '));
    if (lines.length >= expectedCount) return lines;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return lines;
}

function doctorWithStubShim(modelIds) {
  const script = `
    const http = require('node:http');
    const modelIds = ${JSON.stringify(modelIds)};
    const readiness = {
      ready: true,
      checks: {
        proxyBinary: false,
        proxyModels: true,
        codexAuth: true,
        shimRunning: true,
        servingVersion: 'test',
        servingVersionMatches: true,
      },
      health: { models: modelIds.length, proxyRecovery: true },
    };
    const server = http.createServer((request, response) => {
      if (request.url === '/healthz') return response.end('{"ok":true}');
      if (request.url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: modelIds.map((id) => ({ id })) }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      process.env.CODEX_GATEWAY_PORT = String(port);
      process.env.CODEX_GATEWAY_WORKER_PORT = String(port);
      process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:' + port;
      require(${JSON.stringify(COMMANDS)}).commands.doctor({ readiness }).finally(() => server.close());
    });
  `;
  return spawnGatewayProcessSync(process.execPath, ['-e', script], { encoding: 'utf8' });
}

async function spawnShim(t, proxyPort, extraEnv = {}) {
  const { port } = await startGateway(t, 'serve-shim', {
    CODEX_GATEWAY_PROXY_PORT: String(proxyPort),
    CODEX_GATEWAY_REQUEST_LOG: '0',
    ...extraEnv,
  });
  return port;
}

function usageSse(usage) {
  return `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: {}, usage })}\n\n`
    + 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
}

const codexBody = JSON.stringify({
  model: 'claude-gpt-5.6-sol',
  max_tokens: 1,
  messages: [{ role: 'user', content: 'test' }],
});

const sentrySessionHeaders = { 'x-claude-code-session-id': 'sentry-test-session' };

test('Codex discovery advertises client 1M aliases and forwards backend base ids', async (t) => {
  let forwarded;
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        data: [
          { id: 'gpt-5.2' },
          { id: 'gpt-5.6-sol' },
          { id: 'gpt-5.6-terra' },
          { id: 'gpt-5.6-luna' },
          { id: 'gpt-6-astra' },
        ]
      }));
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      forwarded = JSON.parse(Buffer.concat(chunks).toString());
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());

  const shimProbe = http.createServer();
  const shimPort = await listen(shimProbe);
  await new Promise((resolve) => shimProbe.close(resolve));

  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: String(shimPort),
      CODEX_GATEWAY_PROXY_PORT: String(proxyPort),
      CODEX_GATEWAY_REQUEST_LOG: '0',
    },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  await waitForShim(shimPort);

  const models = JSON.parse((await request(shimPort, 'GET', '/v1/models')).body);
  const codexModels = models.data.filter(({ id }) => id.startsWith('claude-gpt-'));
  assert.deepEqual(codexModels.map(({ id, max_input_tokens }) => ({ id, max_input_tokens })), [
    { id: 'claude-gpt-5.2[1m]', max_input_tokens: 272000 },
    { id: 'claude-gpt-5.6-sol[1m]', max_input_tokens: 272000 },
    { id: 'claude-gpt-5.6-terra[1m]', max_input_tokens: 272000 },
    { id: 'claude-gpt-5.6-luna[1m]', max_input_tokens: 272000 },
    { id: 'claude-gpt-6-astra[1m]', max_input_tokens: 272000 },
  ]);
  assert.ok(models.data.some(({ id }) => id === 'claude-grok-4.7[1m]'));
  assert.ok(models.data.some(({ id }) => id === 'claude-grok-4.6[1m]'));
  assert.ok(models.data.some(({ id }) => id === 'claude-grok-4.5[1m]'));
  const { resolveGatewayModelPolicy } = require(RUNTIME);
  assert.equal(models.data.every(({ id }) => (
    id.endsWith('[1m]') === (resolveGatewayModelPolicy(id).backendWindow > 200000)
  )), true);

  await request(shimPort, 'POST', '/v1/messages', JSON.stringify({
    model: 'claude-gpt-5.6-sol[1m]',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'legacy session' }],
  }));
  assert.equal(forwarded.model, 'gpt-5.6-sol');
});

test('window policy marks measured rows and advertises unmeasured Codex defaults', () => {
  const { gatewayModel } = require(WORKER);
  const { MODEL_WINDOW_POLICY, codexContextWindowModelId, contextWindowCap, gatewayClientModelId, resolveGatewayModelPolicy } = require(RUNTIME);

  for (const policy of Object.values(MODEL_WINDOW_POLICY)) {
    if (policy.backendId === 'default') continue;
    assert.equal(policy.pickerAlias.endsWith('[1m]'), policy.backendWindow > 200000);
    assert.equal(policy.sentry, policy.backendWindow > 200000 ? 'synthetic-413' : 'none');
  }
  assert.equal(MODEL_WINDOW_POLICY['grok-4.7'].pickerAlias, 'claude-grok-4.7[1m]');
  assert.equal(MODEL_WINDOW_POLICY['grok-4.6'].pickerAlias, 'claude-grok-4.6[1m]');
  assert.equal(MODEL_WINDOW_POLICY['grok-4.5'].pickerAlias, 'claude-grok-4.5[1m]');
  assert.match(MODEL_WINDOW_POLICY.default.measurement, /^unmeasured/);
  assert.deepEqual(resolveGatewayModelPolicy('gpt-5.2'), {
    ...MODEL_WINDOW_POLICY.default,
    backendId: 'gpt-5.2',
    pickerAlias: 'claude-gpt-5.2[1m]',
    transport: 'proxy',
  });
  assert.equal(resolveGatewayModelPolicy('claude-grok-4.7[1m]').transport, 'grok');
  assert.equal(resolveGatewayModelPolicy('claude-grok-4.7[1m]').backendWindow, 500000);
  const fastTests = {
    'local alias': { id: 'claude-grok-4.7-fast[1m]', backendId: 'grok-4.7-fast' },
    'backend id': { id: 'claude-grok-4.7-build-fast[1m]', backendId: 'grok-4.7-build-fast' },
  };
  for (const [name, { id, backendId }] of Object.entries(fastTests)) {
    const fast = resolveGatewayModelPolicy(id);
    assert.equal(fast.transport, 'proxy', `${name}: only claude-code-proxy serves Grok 4.7 Fast`);
    assert.equal(fast.backend, 'grok', `${name}: the Grok cap and compact-at apply`);
    assert.equal(fast.backendId, backendId, name);
    assert.equal(fast.backendWindow, MODEL_WINDOW_POLICY['grok-4.7'].backendWindow, `${name}: Fast is Grok 4.7 on faster infrastructure`);
    assert.equal(fast.pickerAlias, `claude-${backendId}[1m]`, name);
    assert.equal(fast.sentry, 'synthetic-413', name);
    assert.equal(gatewayModel(backendId, 'grok').max_input_tokens, 500000, name);
  }
  assert.equal(resolveGatewayModelPolicy('claude-opus-4-8[1m]').transport, 'anthropic');
  assert.equal(gatewayClientModelId('gpt-5.2'), 'claude-gpt-5.2[1m]');
  assert.equal(resolveGatewayModelPolicy('claude-opus-4-8[1m]').sentry, 'none');
  assert.equal(gatewayModel('gpt-6-astra-fast', 'codex').max_input_tokens, 272000);
  assert.equal(gatewayModel('gpt-6-astra-ultrafast', 'codex').max_input_tokens, 272000);
  const astraUltrafast = resolveGatewayModelPolicy('claude-gpt-6-astra-ultrafast[1m]');
  assert.equal(astraUltrafast.measurement, MODEL_WINDOW_POLICY['gpt-6-astra'].measurement);
  assert.equal(astraUltrafast.backendWindow, MODEL_WINDOW_POLICY['gpt-6-astra'].backendWindow);
  assert.equal(astraUltrafast.pickerAlias, 'claude-gpt-6-astra-ultrafast[1m]');
  assert.equal(astraUltrafast.transport, 'proxy');
  assert.match(resolveGatewayModelPolicy('claude-gpt-6.1-sol-fast[1m]').measurement, /^measured 2026-09-30/);
  const solUltrafast = resolveGatewayModelPolicy('claude-gpt-6.1-sol-ultrafast[1m]');
  assert.equal(solUltrafast.measurement, MODEL_WINDOW_POLICY['gpt-6.1-sol'].measurement);
  assert.equal(solUltrafast.backendWindow, MODEL_WINDOW_POLICY['gpt-6.1-sol'].backendWindow);
  assert.equal(solUltrafast.pickerAlias, 'claude-gpt-6.1-sol-ultrafast[1m]');
  assert.equal(solUltrafast.transport, 'proxy');
  // claude-code-proxy dev d2dd10b lists GPT-6.2 Astra and Sol with -fast and -ultrafast tiers. No
  // window has been measured for them, so every tier id is the explicitly unmeasured default row.
  for (const id of ['gpt-6.2-astra', 'gpt-6.2-sol'].flatMap((model) => [model, `${model}-fast`, `${model}-ultrafast`])) {
    const policy = resolveGatewayModelPolicy(`claude-${id}[1m]`);
    assert.equal(policy.measurement, MODEL_WINDOW_POLICY.default.measurement, id);
    assert.equal(policy.backendWindow, MODEL_WINDOW_POLICY.default.backendWindow, id);
    assert.equal(policy.backendId, id, `${id}: the proxy needs the suffix to pick the tier`);
    assert.equal(policy.pickerAlias, `claude-${id}[1m]`, id);
    assert.equal(policy.transport, 'proxy', id);
  }
  // claude-code-proxy lists Daybreak Blue from the Codex CLI's model cache, with the -fast name it
  // gives every Codex model. The id has no version number, so only its gpt- prefix makes it a
  // Codex row; its window is unmeasured, and the tier name shares the base name's sentry state.
  for (const id of ['gpt-daybreak-blue-latest', 'gpt-daybreak-blue-latest-fast']) {
    const policy = resolveGatewayModelPolicy(`claude-${id}[1m]`);
    assert.equal(policy.backend, 'codex', id);
    assert.equal(policy.measurement, MODEL_WINDOW_POLICY.default.measurement, id);
    assert.equal(policy.backendWindow, MODEL_WINDOW_POLICY.default.backendWindow, id);
    assert.equal(policy.backendId, id, `${id}: the proxy needs the suffix to pick the tier`);
    assert.equal(policy.pickerAlias, `claude-${id}[1m]`, id);
    assert.equal(policy.transport, 'proxy', id);
    assert.equal(policy.sentry, 'synthetic-413', id);
    assert.equal(gatewayClientModelId(id), `claude-${id}[1m]`, id);
    assert.equal(codexContextWindowModelId(`claude-${id}[1m]`), 'gpt-daybreak-blue-latest', `${id}: one conversation can move between the two names`);
  }
  const museIds = ['muse-spark-1.3', 'muse-spark-1.2', 'muse-wonder-1.0', 'muse-wonder-full-1.0', 'muse-ember-1.0'];
  const museRow = MODEL_WINDOW_POLICY['muse-spark-1.3'];
  assert.equal(museRow.backendWindow, 1007997);
  for (const backendId of museIds) {
    const muse = resolveGatewayModelPolicy(`claude-${backendId}[1m]`);
    assert.equal(muse.transport, 'proxy', `${backendId}: only claude-code-proxy serves Muse`);
    assert.equal(muse.backend, 'muse', backendId);
    assert.equal(muse.backendId, backendId, backendId);
    assert.equal(muse.backendWindow, museRow.backendWindow, `${backendId}: every Muse model shares one window`);
    assert.equal(muse.measurement, museRow.measurement, backendId);
    assert.equal(muse.pickerAlias, `claude-${backendId}[1m]`, backendId);
    assert.equal(muse.sentry, 'synthetic-413', backendId);
    assert.equal(gatewayClientModelId(backendId), `claude-${backendId}[1m]`, `${backendId}: a window above 200k takes the [1m] alias`);
    assert.equal(gatewayModel(backendId, 'muse').max_input_tokens, 1000000, `${backendId}: advertised at the [1m] client window`);
    assert.ok(gatewayModel(backendId, 'muse').max_input_tokens < muse.backendWindow, `${backendId}: advertised below the backend window`);
  }
  // No context-window setting covers Muse, so a saved Codex or Grok cap never shrinks a Muse row.
  assert.equal(contextWindowCap('muse', { codex: { value: 100000 }, grok: { value: 100000 } }), null);
  // OpenCode Go registers the -contributor variants under its own key; they are not Muse rows.
  assert.equal(Object.hasOwn(MODEL_WINDOW_POLICY, 'muse-spark-1.3-contributor'), false);
});

test('Vertex AI policy rows carry each documented window above 200k and leave the rest unmeasured', (t) => {
  const { effectiveSentryPolicy, gatewayModel } = require(WORKER);
  const { MODEL_WINDOW_POLICY, codexContextWindowModelId, contextWindowCap, gatewayAdvertisedWindow, gatewayClientModelId, resolveGatewayModelPolicy } = require(RUNTIME);
  const proxyModels = require('../lib/proxy-models.js');

  // Windows as the sources state them: models.dev's google-vertex catalog, and for OpenAI and Muse
  // the input limits claude-code-proxy's Vertex AI page quotes from Google.
  const tests = {
    'Gemini under its bare id': { backendId: 'gemini-4-argon', backendWindow: 1048576, advertised: 1000000 },
    'Gemini under its vertex/ id': { backendId: 'vertex/gemini-3.5-flash-lite', backendWindow: 1048576, advertised: 1000000 },
    'Gemini registered after the first catalog date': { backendId: 'gemini-4-hydrogen', backendWindow: 1048576, advertised: 1000000, measuredOn: '2026-11-25' },
    'the same, under its vertex/ id': { backendId: 'vertex/gemini-4-neon', backendWindow: 1048576, advertised: 1000000, measuredOn: '2026-11-25' },
    'Gemini whose window only Google\'s model page documents': { backendId: 'gemini-3.8-flash-cyber', backendWindow: 1048576, advertised: 1000000, measuredOn: '2026-12-09' },
    'the same, under its vertex/ id too': { backendId: 'vertex/gemini-3.8-flash-cyber', backendWindow: 1048576, advertised: 1000000, measuredOn: '2026-12-09' },
    // Claude Code takes any id containing claude-fable- for its own Fable, so this row's picker id
    // spells the model fable-; the proxy still gets the id it listed.
    'Claude on Vertex': { backendId: 'vertex/anthropic/claude-fable-5-2', pickerId: 'vertex/anthropic/fable-5-2', backendWindow: 1000000, advertised: 1000000 },
    'Grok 4.7 on Vertex, a window below the [1m] client window': { backendId: 'vertex/xai/grok-4.7', backendWindow: 524288, advertised: 524288 },
    'Grok 4.20 on Vertex, a window above the [1m] client window': { backendId: 'vertex/xai/grok-4.20-non-reasoning', backendWindow: 2000000, advertised: 1000000 },
    'OpenAI on Vertex': { backendId: 'vertex/openai/gpt-6.1-sol', backendWindow: 922000, advertised: 922000 },
    'Muse on Vertex': { backendId: 'vertex/meta/muse-spark-1.3', backendWindow: 1048576, advertised: 1000000 },
    'GLM 5.2': { backendId: 'vertex/zai-org/glm-5.2-maas', backendWindow: 1000000, advertised: 1000000 },
    'Gemma 4': { backendId: 'vertex/google/gemma-4-26b-a4b-it-maas', backendWindow: 262144, advertised: 262144 },
    'Llama 4 Maverick': { backendId: 'vertex/meta/llama-4-maverick-17b-128e-instruct-maas', backendWindow: 524288, advertised: 524288 },
    'Llama 4 Scout': { backendId: 'vertex/meta/llama-4-scout-17b-16e-instruct-maas', backendWindow: 1310720, advertised: 1000000 },
  };
  for (const [name, { backendId, pickerId = backendId, backendWindow, advertised, measuredOn = '2026-11-12' }] of Object.entries(tests)) {
    const policy = resolveGatewayModelPolicy(`claude-${pickerId}[1m]`);
    assert.equal(policy.backend, 'vertex', name);
    assert.equal(policy.transport, 'proxy', `${name}: only claude-code-proxy serves Vertex AI`);
    assert.equal(policy.backendId, backendId, name);
    assert.equal(policy.backendWindow, backendWindow, name);
    assert.equal(policy.pickerAlias, `claude-${pickerId}[1m]`, name);
    assert.equal(policy.sentry, 'synthetic-413', name);
    assert.match(policy.measurement, new RegExp(`\\b${measuredOn}\\b.*; not a live probe$`), `${name}: the row names its dated source`);
    assert.equal(gatewayClientModelId(backendId), `claude-${pickerId}[1m]`, `${name}: a window above 200k takes the [1m] alias`);
    assert.equal(gatewayModel(backendId, 'vertex').max_input_tokens, advertised, `${name}: never advertised above the [1m] client window`);
    assert.equal(effectiveSentryPolicy(policy).compactTrigger, backendWindow - 40000, `${name}: the sentry keeps one turn of headroom`);
  }

  // From dev fa28f45 the proxy also lists a -fast name for the four Gemini 4 models, and later for
  // Gemini 3.8 Flash Cyber, bare and under vertex/, which asks Vertex AI for Priority PayGo on the
  // same model. Such a name has no row of its own: it shares its model's row and sentry state, and
  // keeps its own picker id, which is the id the proxy gets.
  for (const baseId of ['gemini-4-argon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-3.8-flash-cyber'].flatMap((id) => [id, `vertex/${id}`])) {
    const fastId = `${baseId}-fast`;
    const base = MODEL_WINDOW_POLICY[baseId];
    const policy = resolveGatewayModelPolicy(`claude-${fastId}[1m]`);
    assert.equal(Object.hasOwn(MODEL_WINDOW_POLICY, fastId), false, `${fastId}: no row of its own`);
    assert.equal(policy.backend, 'vertex', fastId);
    assert.equal(policy.transport, 'proxy', fastId);
    assert.equal(policy.backendId, fastId, `${fastId}: the proxy needs the suffix to ask for the priority tier`);
    assert.equal(policy.backendWindow, 1048576, fastId);
    assert.equal(policy.measurement, base.measurement, `${fastId}: the window is its model's`);
    assert.equal(policy.pickerAlias, `claude-${fastId}[1m]`, fastId);
    assert.equal(gatewayClientModelId(fastId), `claude-${fastId}[1m]`, fastId);
    assert.equal(gatewayModel(fastId, 'vertex').max_input_tokens, 1000000, fastId);
    assert.equal(effectiveSentryPolicy(policy).compactTrigger, 1048576 - 40000, fastId);
    assert.equal(codexContextWindowModelId(`claude-${fastId}[1m]`), baseId, `${fastId}: one conversation can move between the two names`);
  }
  // On every other Gemini id the proxy treats -fast as part of the id, so it names another model.
  for (const id of ['gemini-3.5-flash-fast', 'vertex/gemini-3.5-flash-fast', 'gemini-4-argon-ultrafast']) {
    assert.equal(codexContextWindowModelId(id), id, `${id}: not a tier of a listed model`);
    assert.equal(resolveGatewayModelPolicy(`claude-${id}`).transport, 'anthropic', `${id}: no row, and not a proxy route until the proxy lists it`);
  }
  // The proxy also accepts vertex/google/<id>-fast as a Priority PayGo name, but it lists neither
  // that spelling nor vertex/google/<id>, and the gateway holds no row for either, so it stays
  // outside the gateway's routes like the base spelling does.
  for (const id of ['vertex/google/gemini-4-argon', 'vertex/google/gemini-4-argon-fast']) {
    assert.equal(resolveGatewayModelPolicy(`claude-${id}`).transport, 'anthropic', `${id}: never listed, so not a proxy route`);
  }

  // Every name claude-code-proxy's vertex provider lists at dev ef6b0bc with no deployed endpoint
  // configured, copied from its /v1/models, plus gemini-3.8-flash-cyber, registered after it. A row
  // whose id is not one of these could never match a listed model, and a registered model missing
  // below would silently stay a 200k row.
  const registered = [
    'gemini-3-flash-preview', 'gemini-3.1-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.7-flash',
    'gemini-3.8-flash', 'gemini-3.8-flash-cyber', 'gemini-4-argon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon', 'vertex/anthropic/claude-fable-5', 'vertex/anthropic/claude-fable-5-1',
    'vertex/anthropic/claude-fable-5-2', 'vertex/anthropic/claude-haiku-4-5@20251001', 'vertex/anthropic/claude-haiku-5-5',
    'vertex/anthropic/claude-opus-4-5@20251101', 'vertex/anthropic/claude-opus-4-6', 'vertex/anthropic/claude-opus-4-7',
    'vertex/anthropic/claude-opus-4-8', 'vertex/anthropic/claude-opus-5', 'vertex/anthropic/claude-opus-5-5', 'vertex/anthropic/claude-sonnet-4-6',
    'vertex/anthropic/claude-sonnet-5', 'vertex/anthropic/claude-sonnet-5-5', 'vertex/deepseek-ai/deepseek-v4.1-flash-maas',
    'vertex/gemini-3-flash-preview', 'vertex/gemini-3.1-flash-lite', 'vertex/gemini-3.1-pro-preview', 'vertex/gemini-3.5-flash',
    'vertex/gemini-3.5-flash-lite', 'vertex/gemini-3.7-flash', 'vertex/gemini-3.8-flash', 'vertex/gemini-3.8-flash-cyber', 'vertex/gemini-4-argon', 'vertex/gemini-4-carbon',
    'vertex/gemini-4-hydrogen', 'vertex/gemini-4-neon',
    'vertex/google/gemma-4-26b-a4b-it-maas', 'vertex/meta/llama-4-maverick-17b-128e-instruct-maas', 'vertex/meta/llama-4-scout-17b-16e-instruct-maas',
    'vertex/meta/muse-ember-1.0', 'vertex/meta/muse-spark-1.3', 'vertex/meta/muse-wonder-1.0', 'vertex/mistralai/codestral-2',
    'vertex/mistralai/mistral-medium-3', 'vertex/mistralai/mistral-small-2503', 'vertex/openai/gpt-6-astra', 'vertex/openai/gpt-6-luna',
    'vertex/openai/gpt-6.1-sol', 'vertex/openai/gpt-6.1-terra', 'vertex/openai/gpt-oss-120b-maas', 'vertex/xai/grok-4.20-non-reasoning',
    'vertex/xai/grok-4.20-reasoning', 'vertex/xai/grok-4.3', 'vertex/xai/grok-4.6', 'vertex/xai/grok-4.7', 'vertex/zai-org/glm-5.2-maas',
  ];
  const gemini = [
    'gemini-3-flash-preview', 'gemini-3.1-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3.5-flash', 'gemini-3.5-flash-lite',
    'gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-3.8-flash-cyber', 'gemini-4-argon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon',
  ];
  const documentedWindows = {
    1048576: [...gemini, ...gemini.map((id) => `vertex/${id}`), 'vertex/meta/muse-ember-1.0', 'vertex/meta/muse-spark-1.3', 'vertex/meta/muse-wonder-1.0'],
    1000000: [
      'vertex/anthropic/claude-fable-5', 'vertex/anthropic/claude-fable-5-1', 'vertex/anthropic/claude-fable-5-2',
      'vertex/anthropic/claude-haiku-5-5', 'vertex/anthropic/claude-opus-4-6', 'vertex/anthropic/claude-opus-4-7',
      'vertex/anthropic/claude-opus-4-8', 'vertex/anthropic/claude-opus-5', 'vertex/anthropic/claude-opus-5-5',
      'vertex/anthropic/claude-sonnet-4-6', 'vertex/anthropic/claude-sonnet-5', 'vertex/anthropic/claude-sonnet-5-5',
      'vertex/zai-org/glm-5.2-maas',
    ],
    922000: ['vertex/openai/gpt-6-astra', 'vertex/openai/gpt-6-luna', 'vertex/openai/gpt-6.1-sol', 'vertex/openai/gpt-6.1-terra'],
    524288: ['vertex/meta/llama-4-maverick-17b-128e-instruct-maas', 'vertex/xai/grok-4.6', 'vertex/xai/grok-4.7'],
    2000000: ['vertex/xai/grok-4.20-non-reasoning', 'vertex/xai/grok-4.20-reasoning'],
    1310720: ['vertex/meta/llama-4-scout-17b-16e-instruct-maas'],
    262144: ['vertex/google/gemma-4-26b-a4b-it-maas'],
  };
  const expectedRows = Object.entries(documentedWindows)
    .flatMap(([backendWindow, ids]) => ids.map((id) => [id, Number(backendWindow)]))
    .sort(([left], [right]) => (left < right ? -1 : 1));
  const vertexRows = Object.values(MODEL_WINDOW_POLICY).filter((policy) => policy.backend === 'vertex');
  assert.deepEqual(
    vertexRows.map((policy) => [policy.backendId, policy.backendWindow]).sort(([left], [right]) => (left < right ? -1 : 1)),
    expectedRows,
  );
  assert.equal(vertexRows.length, 51);
  assert.deepEqual(expectedRows.map(([id]) => id).filter((id) => !registered.includes(id)), [], 'every row is a name the proxy registers');
  // The proxy lists every registered Gemini model twice; both spellings are one model with one window.
  const bareGeminiIds = vertexRows.map((policy) => policy.backendId).filter((id) => !id.includes('/'));
  assert.equal(bareGeminiIds.length, 12);
  for (const id of bareGeminiIds) {
    const { backendId, pickerAlias, ...shared } = MODEL_WINDOW_POLICY[id];
    const { backendId: prefixedId, pickerAlias: prefixedAlias, ...prefixed } = MODEL_WINDOW_POLICY[`vertex/${id}`];
    assert.deepEqual(prefixed, shared, id);
    assert.equal(prefixedId, `vertex/${id}`);
    assert.equal(prefixedAlias, `claude-vertex/${id}[1m]`);
  }

  // A Vertex OpenAI row is not a Codex row: Codex's default 272000 cap and its tier suffixes do not apply.
  assert.equal(gatewayAdvertisedWindow('claude-vertex/openai/gpt-6.1-sol[1m]'), 922000);
  assert.equal(gatewayAdvertisedWindow('claude-gpt-6.1-sol[1m]'), 272000);
  assert.equal(contextWindowCap('vertex', { codex: { value: 272000 }, grok: { value: 300000 } }), null);

  // Registered models with a documented window at or below 200k, one with no documented window,
  // and a deployed endpoint have no row. The listing alone makes them proxy rows, at 200k.
  const unmeasuredIds = [
    'vertex/anthropic/claude-opus-4-5@20251101',
    'vertex/anthropic/claude-haiku-4-5@20251001',
    'vertex/xai/grok-4.3',
    'vertex/mistralai/mistral-medium-3',
    'vertex/mistralai/mistral-small-2503',
    'vertex/mistralai/codestral-2',
    'vertex/openai/gpt-oss-120b-maas',
    'vertex/deepseek-ai/deepseek-v4.1-flash-maas',
    'vertex/endpoint/my-llm',
  ];
  // Those are all the registered names without a row; vertex/endpoint/<name> comes from a user's config.json.
  assert.deepEqual(
    registered.filter((id) => !Object.hasOwn(MODEL_WINDOW_POLICY, id)).sort(),
    unmeasuredIds.filter((id) => id !== 'vertex/endpoint/my-llm').sort(),
  );
  for (const backendId of unmeasuredIds) {
    assert.equal(Object.hasOwn(MODEL_WINDOW_POLICY, backendId), false, backendId);
    assert.equal(resolveGatewayModelPolicy(`claude-${backendId}`).transport, 'anthropic', `${backendId}: not a proxy route until the proxy lists it`);
  }
  const previous = proxyModels.proxyModelRoutes();
  t.after(() => proxyModels.setProxyModelRoutes(previous));
  proxyModels.setProxyModelRoutes(unmeasuredIds.map((id) => ({ id, provider: 'vertex' })));
  for (const backendId of unmeasuredIds) {
    const policy = resolveGatewayModelPolicy(`claude-${backendId}`);
    assert.equal(policy.backend, 'vertex', backendId);
    assert.equal(policy.transport, 'proxy', backendId);
    assert.equal(policy.sentry, 'none', backendId);
    assert.match(policy.measurement, /^unmeasured default for claude-code-proxy vertex rows/, backendId);
    assert.equal(gatewayClientModelId(backendId), `claude-${backendId}`, `${backendId}: no [1m] alias`);
    assert.equal(gatewayModel(backendId, 'vertex').max_input_tokens, 200000, backendId);
  }
});

test('Google AI Ultra plan rows carry the documented window, the smaller one for the Neon models', (t) => {
  const { effectiveSentryPolicy, gatewayModel } = require(WORKER);
  const { MODEL_WINDOW_POLICY, contextWindowCap, gatewayClientModelId, resolveGatewayModelPolicy } = require(RUNTIME);
  const proxyModels = require('../lib/proxy-models.js');

  // Every model claude-code-proxy's antigravity provider lists at dev 33d6cad, copied from its
  // models.rs. Dev 38881d9 renamed the provider from google-ai and left the list as it was.
  // Google's model list gives each 1048576 tokens; Google's Antigravity documentation gives
  // Gemini 4 Neon up to 512K, read as 512000, and the Neon orchestrator is built on Neon.
  const tests = {
    'Gemini 4 Hydrogen': { backendId: 'antigravity/gemini-4-hydrogen', backendWindow: 1048576, advertised: 1000000 },
    'Gemini 4 Carbon': { backendId: 'antigravity/gemini-4-carbon', backendWindow: 1048576, advertised: 1000000 },
    'the Carbon orchestrator': { backendId: 'antigravity/gemini-pro-orchestrator-carbon', backendWindow: 1048576, advertised: 1000000 },
    'Gemini 4 Neon, the Antigravity figure': { backendId: 'antigravity/gemini-4-neon', backendWindow: 512000, advertised: 512000 },
    'the Neon orchestrator, the Antigravity figure': { backendId: 'antigravity/gemini-pro-orchestrator-neon', backendWindow: 512000, advertised: 512000 },
  };
  for (const [name, { backendId, backendWindow, advertised }] of Object.entries(tests)) {
    const policy = resolveGatewayModelPolicy(`claude-${backendId}[1m]`);
    assert.equal(policy.backend, 'antigravity', name);
    assert.equal(policy.transport, 'proxy', `${name}: only claude-code-proxy serves the plan`);
    assert.equal(policy.backendId, backendId, name);
    assert.equal(policy.backendWindow, backendWindow, name);
    assert.equal(policy.sentry, 'synthetic-413', name);
    assert.match(policy.measurement, /\b2026-12-03 docs\/providers\/antigravity\.md\b.*; not a live probe$/, `${name}: the row names its dated source`);
    assert.equal(gatewayClientModelId(backendId), `claude-${backendId}[1m]`, `${name}: a window above 200k takes the [1m] alias`);
    assert.equal(gatewayModel(backendId, 'antigravity').max_input_tokens, advertised, `${name}: never advertised above the [1m] client window`);
    assert.equal(effectiveSentryPolicy(policy).compactTrigger, backendWindow - 40000, `${name}: the sentry keeps one turn of headroom`);
  }
  const planRows = Object.values(MODEL_WINDOW_POLICY).filter((policy) => policy.backend === 'antigravity');
  assert.deepEqual(planRows.map((policy) => policy.backendId).sort(), Object.values(tests).map(({ backendId }) => backendId).sort());
  // The bare Gemini ids stay Vertex AI rows with Vertex AI's own window.
  assert.equal(MODEL_WINDOW_POLICY['gemini-4-neon'].backend, 'vertex');
  assert.equal(MODEL_WINDOW_POLICY['gemini-4-neon'].backendWindow, 1048576);
  // No context-window setting covers the plan, so a saved Codex or Grok cap never shrinks its rows.
  assert.equal(contextWindowCap('antigravity', { codex: { value: 100000 }, grok: { value: 100000 } }), null);

  // The proxy also accepts Google's own id for the Carbon orchestrator and any other prefixed id,
  // but lists neither, so they have no row: listed, they are unmeasured 200k rows with no sentry.
  const unlisted = ['antigravity/gemini-pro-orchestrator', 'antigravity/gemini-9-xenon'];
  for (const backendId of unlisted) assert.equal(Object.hasOwn(MODEL_WINDOW_POLICY, backendId), false, backendId);
  const previous = proxyModels.proxyModelRoutes();
  t.after(() => proxyModels.setProxyModelRoutes(previous));
  proxyModels.setProxyModelRoutes(unlisted.map((id) => ({ id, provider: 'antigravity' })));
  for (const backendId of unlisted) {
    const policy = resolveGatewayModelPolicy(`claude-${backendId}`);
    assert.equal(policy.backend, 'antigravity', backendId);
    assert.equal(policy.transport, 'proxy', backendId);
    assert.equal(policy.sentry, 'none', backendId);
    assert.equal(gatewayModel(backendId, 'antigravity').max_input_tokens, 200000, backendId);
  }
});

test('Gemini API rows carry the catalog window under the gemini prefix, and a google-ai id is no longer a proxy route', (t) => {
  const { effectiveSentryPolicy, gatewayModel } = require(WORKER);
  const { MODEL_WINDOW_POLICY, contextWindowCap, gatewayClientModelId, resolveGatewayModelPolicy } = require(RUNTIME);
  const proxyModels = require('../lib/proxy-models.js');
  const previous = proxyModels.proxyModelRoutes();
  t.after(() => proxyModels.setProxyModelRoutes(previous));

  // Every model claude-code-proxy's gemini provider lists at dev 8f4c2a0, copied from its
  // models.rs. The provider's page documents no context window; models.dev gives the Gemini API's
  // Gemini 4 models 1048576 tokens each, Neon included.
  const tests = {
    'Gemini 4 Carbon': 'gemini/gemini-4-carbon',
    'Gemini 4 Hydrogen': 'gemini/gemini-4-hydrogen',
    'Gemini 4 Neon': 'gemini/gemini-4-neon',
  };
  for (const [name, backendId] of Object.entries(tests)) {
    const policy = resolveGatewayModelPolicy(`claude-${backendId}[1m]`);
    assert.equal(policy.backend, 'gemini', name);
    assert.equal(policy.transport, 'proxy', `${name}: only claude-code-proxy serves the Gemini API`);
    assert.equal(policy.backendId, backendId, name);
    assert.equal(policy.backendWindow, 1048576, name);
    assert.equal(policy.sentry, 'synthetic-413', name);
    assert.match(policy.measurement, /^models\.dev google 2026-12-03 .*; not a live probe$/, `${name}: the row names its dated source`);
    assert.equal(gatewayClientModelId(backendId), `claude-${backendId}[1m]`, `${name}: a window above 200k takes the [1m] alias`);
    assert.equal(gatewayModel(backendId, 'gemini').max_input_tokens, 1000000, `${name}: never advertised above the [1m] client window`);
    assert.equal(effectiveSentryPolicy(policy).compactTrigger, 1008576, `${name}: the sentry keeps one turn of headroom`);
  }
  const apiRows = Object.values(MODEL_WINDOW_POLICY).filter((policy) => policy.backend === 'gemini');
  assert.deepEqual(apiRows.map((policy) => policy.backendId).sort(), Object.values(tests).sort());
  // The plan's Neon window stays with the plan's provider.
  assert.equal(MODEL_WINDOW_POLICY['antigravity/gemini-4-neon'].backendWindow, 512000);
  // No context-window setting covers the Gemini API either.
  assert.equal(contextWindowCap('gemini', { codex: { value: 100000 }, grok: { value: 100000 } }), null);

  // The provider's name is also how the bare Gemini ids begin, and those belong to Vertex AI. Only
  // the gemini/ namespace is the Gemini API's, with or without the proxy's listing.
  const listing = [
    { id: 'gemini-4-neon', provider: 'vertex' },
    { id: 'vertex/gemini-4-neon', provider: 'vertex' },
    { id: 'gemini/gemini-4-neon', provider: 'gemini' },
  ];
  for (const [when, routes] of [['without a listing', []], ['with the dev listing', listing]]) {
    proxyModels.setProxyModelRoutes(routes);
    assert.equal(resolveGatewayModelPolicy('claude-gemini-4-neon[1m]').backend, 'vertex', `${when}: a bare Gemini id`);
    assert.equal(resolveGatewayModelPolicy('claude-gemini/gemini-4-neon[1m]').backend, 'gemini', `${when}: a gemini/ id`);
  }

  // The proxy forwards Argon and any other gemini/ id but lists neither, so they have no row:
  // listed, they are unmeasured 200k rows with no sentry.
  const unlisted = ['gemini/gemini-4-argon', 'gemini/gemini-9-xenon'];
  for (const backendId of unlisted) assert.equal(Object.hasOwn(MODEL_WINDOW_POLICY, backendId), false, backendId);
  proxyModels.setProxyModelRoutes(unlisted.map((id) => ({ id, provider: 'gemini' })));
  for (const backendId of unlisted) {
    const policy = resolveGatewayModelPolicy(`claude-${backendId}`);
    assert.equal(policy.backend, 'gemini', backendId);
    assert.equal(policy.transport, 'proxy', backendId);
    assert.equal(policy.sentry, 'none', backendId);
    assert.equal(gatewayModel(backendId, 'gemini').max_input_tokens, 200000, backendId);
  }

  // The proxy renamed the provider from google-ai at dev b56c62e with no alias, and no longer
  // treats google-ai/<id> as a model name. A saved claude-google-ai/* id has no row and no route,
  // so like any unknown claude-* id it goes to api.anthropic.com, which does not serve it.
  proxyModels.setProxyModelRoutes(listing);
  for (const id of ['google-ai/gemini-4-carbon', 'google-ai/gemini-4-hydrogen', 'google-ai/gemini-4-neon']) {
    assert.equal(Object.hasOwn(MODEL_WINDOW_POLICY, id), false, id);
    assert.equal(resolveGatewayModelPolicy(`claude-${id}[1m]`).transport, 'anthropic', id);
  }
});

test('Codex sentry derives a headroom-preserving trigger for each policy row', () => {
  const { effectiveSentryPolicy } = require(WORKER);
  const { resolveGatewayModelPolicy } = require(RUNTIME);
  const policy = resolveGatewayModelPolicy('gpt-5.2');

  assert.deepEqual(effectiveSentryPolicy(policy, 320000, null), {
    backendWindow: 920000,
    compactTrigger: 320000,
    source: 'env',
  });
  assert.deepEqual(effectiveSentryPolicy(policy, Number.NaN, null), {
    backendWindow: 920000,
    compactTrigger: 880000,
    source: 'derived',
  });
  assert.deepEqual(effectiveSentryPolicy({
    backend: 'codex',
    backendId: 'gpt-test-300k',
    backendWindow: 300000,
    sentry: 'synthetic-413',
  }, 320000, null), {
    backendWindow: 300000,
    compactTrigger: 260000,
    source: 'derived',
  });
  assert.throws(() => effectiveSentryPolicy({
    backendId: 'gpt-test-40k',
    backendWindow: 40000,
    sentry: 'synthetic-413',
  }), /invalid sentry backend window/);
});

test('Codex sentry logs a startup policy line for every advertised model row', async (t) => {
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.2' }, { id: 'gpt-5.6-sol' }] }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());
  const output = { text: '' };
  const child = spawnGatewayProcess(t, process.execPath, ['-e', `require(${JSON.stringify(WORKER)}).runWorker()`], {
    env: {
      CODEX_GATEWAY_PROXY_PORT: String(proxyPort),
      CODEX_GATEWAY_REQUEST_LOG: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  const shimPort = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`worker did not listen: ${output.text}`)), 5000);
    const receiveOutput = (chunk) => {
      output.text += chunk;
      const match = output.text.match(/listening on 127\.0\.0\.1:(\d+)/);
      if (!match) return;
      clearTimeout(timeout);
      resolve(Number(match[1]));
    };
    child.stdout.on('data', receiveOutput);
    child.stderr.on('data', receiveOutput);
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timeout);
      reject(new Error(`worker exited before listening (${code ?? signal}): ${output.text}`));
    });
  });
  await waitForShim(shimPort);

  const { MODEL_WINDOW_POLICY } = require(RUNTIME);
  const startupPolicyLines = await waitForStartupPolicyLines(output, Object.values(MODEL_WINDOW_POLICY).length);
  for (const policy of Object.values(MODEL_WINDOW_POLICY)) {
    const matchingLines = startupPolicyLines.filter((line) => line.includes(`id=${policy.backendId} `));
    assert.equal(matchingLines.length, 1, `expected one startup sentry policy line for ${policy.backendId}, got ${matchingLines.length}`);
    if (policy.sentry === 'none') {
      assert.match(matchingLines[0], new RegExp(`sentry policy id=${policy.backendId} backendWindow=${policy.backendWindow} sentry=none$`));
      continue;
    }
    assert.match(matchingLines[0], new RegExp(`sentry policy id=${policy.backendId} backendWindow=${policy.backendWindow} sentry=${policy.sentry} effectiveTrigger=\\d+ source=(env|derived|cap)$`));
  }
});


test('CODEX_GATEWAY_CONTEXT_WINDOW overrides the advertised max_input_tokens', async (t) => {
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }] }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());

  const shimProbe = http.createServer();
  const shimPort = await listen(shimProbe);
  await new Promise((resolve) => shimProbe.close(resolve));

  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: String(shimPort),
      CODEX_GATEWAY_PROXY_PORT: String(proxyPort),
      CODEX_GATEWAY_REQUEST_LOG: '0',
      CODEX_GATEWAY_CONTEXT_WINDOW: '200000',
    },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  await waitForShim(shimPort);

  const models = JSON.parse((await request(shimPort, 'GET', '/v1/models')).body);
  const codexModels = models.data.filter(({ id }) => id.startsWith('claude-gpt-'));
  assert.equal(codexModels.every(({ max_input_tokens }) => max_input_tokens === 200000), true);
  assert.equal(codexModels.every(({ id }) => !id.endsWith('[1m]')), true);
});

test('Codex fallback includes GPT-6 Astra when the proxy has no model route', async (t) => {
  const proxy = http.createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());
  const shimPort = await spawnShim(t, proxyPort);

  const models = JSON.parse((await request(shimPort, 'GET', '/v1/models')).body);
  assert.equal(models.data.some(({ id }) => id === 'claude-gpt-6-astra[1m]'), true);
});

test('default request route logging records Fable metadata but never prompt data', async (t) => {
  const logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-routes-')), 'routes.jsonl');
  const anthropic = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); });
  });
  const anthropicPort = await listen(anthropic);
  t.after(() => anthropic.close());

  const shimProbe = http.createServer();
  const shimPort = await listen(shimProbe);
  await new Promise((resolve) => shimProbe.close(resolve));
  const testEnv = { ...process.env };
  delete testEnv.CODEX_GATEWAY_REQUEST_LOG;
  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...testEnv,
      CODEX_GATEWAY_PORT: String(shimPort),
      CODEX_GATEWAY_PROXY_PORT: '0',
      CODEX_GATEWAY_ANTHROPIC_UPSTREAM: `http://127.0.0.1:${anthropicPort}`,
      CODEX_GATEWAY_REQUEST_LOG_PATH: logFile,
    },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  await waitForShim(shimPort);

  const sentinel = 'DO-NOT-LOG-this-private-prompt';
  await request(shimPort, 'POST', '/v1/messages', JSON.stringify({
    model: 'claude-fable-5', max_tokens: 1, messages: [{ role: 'user', content: sentinel }],
  }), { 'x-claude-code-session-id': 'session-safe-id' });

  const logged = fs.readFileSync(logFile, 'utf8');
  assert.equal(logged.includes(sentinel), false);
  const entries = logged.trim().split('\n').map(JSON.parse);
  assert.deepEqual(entries, [{
    at: entries[0].at,
    backend: 'anthropic',
    model: 'claude-fable-5',
    path: '/v1/messages',
    sessionId: 'session-safe-id',
  }]);
});

test('CODEX_GATEWAY_REQUEST_LOG=0 disables request route logging', async (t) => {
  const logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-routes-disabled-')), 'routes.jsonl');
  const anthropic = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); });
  });
  const anthropicPort = await listen(anthropic);
  t.after(() => anthropic.close());

  const shimProbe = http.createServer();
  const shimPort = await listen(shimProbe);
  await new Promise((resolve) => shimProbe.close(resolve));
  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: String(shimPort),
      CODEX_GATEWAY_PROXY_PORT: '0',
      CODEX_GATEWAY_ANTHROPIC_UPSTREAM: `http://127.0.0.1:${anthropicPort}`,
      CODEX_GATEWAY_REQUEST_LOG: '0',
      CODEX_GATEWAY_REQUEST_LOG_PATH: logFile,
    },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  await waitForShim(shimPort);

  const response = await request(shimPort, 'POST', '/v1/messages', JSON.stringify({
    model: 'claude-fable-5', max_tokens: 1, messages: [{ role: 'user', content: 'disabled logging' }],
  }));
  assert.equal(response.status, 200);
  assert.equal(fs.existsSync(logFile), false);
});


test('Codex sentry sums all input usage fields from SSE message_delta frames', async (t) => {
  let forwarded = 0;
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }] }));
    }
    if (req.method !== 'POST' || req.url !== '/v1/messages') {
      res.writeHead(404);
      return res.end();
    }
    forwarded++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(usageSse({ input_tokens: 30, cache_read_input_tokens: 50, cache_creation_input_tokens: 19 }));
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());
  const shimPort = await spawnShim(t, proxyPort, { CODEX_GATEWAY_COMPACT_TRIGGER: '100' });

  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  assert.equal(forwarded, 2);
});

test('Codex sentry returns one client-distinguishable context-overflow 413', async (t) => {
  let forwarded = 0;
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }] }));
    }
    forwarded++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(usageSse({ input_tokens: 30, cache_read_input_tokens: 50, cache_creation_input_tokens: 21 }));
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());
  const shimPort = await spawnShim(t, proxyPort, { CODEX_GATEWAY_COMPACT_TRIGGER: '100' });

  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  const overflow = await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders);
  assert.equal(overflow.status, 413);
  const error = JSON.parse(overflow.body).error;
  assert.equal(error.type, 'request_too_large');
  assert.match(error.message, /^Prompt is too long for the Codex context window; compact and retry\. \(101 tokens > 100 tokens\) \[model-gateway: phase first_turn, refused by gateway_sentry;/);
  assert.equal(forwarded, 1);
});

test('Grok sentry returns a client-distinguishable context-overflow 413', async (t) => {
  const authDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-grok-sentry-'));
  fs.writeFileSync(path.join(authDirectory, 'auth.json'), JSON.stringify({
    'https://auth.x.ai::fixture-client': { key: 'fixture-token', refresh_token: 'fixture-refresh', expires_at: Date.now() + 3600000, oidc_client_id: 'fixture-client' },
  }));
  let forwarded = 0;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.once('end', () => {
      forwarded++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'resp_fixture', output: [], usage: { input_tokens: 101 } }));
    });
  });
  const upstreamPort = await listen(upstream);
  t.after(() => { upstream.close(); fs.rmSync(authDirectory, { recursive: true, force: true }); });
  const shimPort = await spawnShim(t, 0, {
    CODEX_GATEWAY_COMPACT_TRIGGER: '100',
    CODEX_GATEWAY_GROK_ENDPOINT: `http://127.0.0.1:${upstreamPort}/v1/responses`,
    CODEX_GATEWAY_GROK_HOME: authDirectory,
  });
  const grokBody = JSON.stringify({ model: 'claude-grok-4.5[1m]', max_tokens: 1, messages: [{ role: 'user', content: 'test' }] });

  assert.equal((await request(shimPort, 'POST', '/v1/messages', grokBody, sentrySessionHeaders)).status, 200);
  const overflow = await request(shimPort, 'POST', '/v1/messages', grokBody, sentrySessionHeaders);
  assert.equal(overflow.status, 413);
  const error = JSON.parse(overflow.body).error;
  assert.equal(error.type, 'request_too_large');
  assert.ok(error.message.startsWith('Prompt is too long for the Grok context window; compact and retry. (101 tokens > 100 tokens) [model-gateway:'), error.message);
  assert.deepEqual(error.overflow, {
    phase: 'first_turn', refused_by: 'gateway_sentry', request_bytes: Buffer.byteLength(grokBody),
    tokens: 101, tokens_from: 'previous_turn_usage', limit_tokens: 100,
  });
  assert.equal(forwarded, 1);
});

test('Codex sentry latch lets compaction through and rearms below its low watermark', async (t) => {
  const usages = [101, 20, 101];
  let forwarded = 0;
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }] }));
    }
    const usage = usages[Math.min(forwarded++, usages.length - 1)];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(usageSse({ input_tokens: usage }));
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());
  const shimPort = await spawnShim(t, proxyPort, { CODEX_GATEWAY_COMPACT_TRIGGER: '100' });

  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 413);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 413);
  assert.equal(forwarded, 3);
});

test('CODEX_GATEWAY_SENTRY=0 disables usage gating and genuine-413 rewriting', async (t) => {
  let forwarded = 0;
  const upstreamBody = JSON.stringify({ type: 'error', error: { type: 'request_too_large', message: 'no numbers' } });
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }] }));
    }
    forwarded++;
    if (forwarded === 1) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end(usageSse({ input_tokens: 101 }));
    }
    res.writeHead(413, { 'content-type': 'application/json' });
    res.end(upstreamBody);
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());
  const shimPort = await spawnShim(t, proxyPort, {
    CODEX_GATEWAY_COMPACT_TRIGGER: '100',
    CODEX_GATEWAY_SENTRY: '0',
  });

  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  const response = await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders);
  assert.equal(response.status, 413);
  assert.equal(response.body, upstreamBody);
  assert.equal(forwarded, 2);
});

test('Codex sentry never gates or rewrites Claude passthrough requests', async (t) => {
  let forwarded = 0;
  const forwardedBodies = [];
  const anthropic = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      forwarded++;
      forwardedBodies.push(Buffer.concat(chunks).toString());
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const anthropicPort = await listen(anthropic);
  t.after(() => anthropic.close());
  const shimPort = await spawnShim(t, 0, {
    CODEX_GATEWAY_ANTHROPIC_UPSTREAM: `http://127.0.0.1:${anthropicPort}`,
    CODEX_GATEWAY_COMPACT_TRIGGER: '1',
  });
  const claudeBody = JSON.stringify({ model: 'claude-opus-4-8[1m]', messages: [] });

  assert.equal((await request(shimPort, 'POST', '/v1/messages', claudeBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', claudeBody, sentrySessionHeaders)).status, 200);
  assert.equal(forwarded, 2);
  assert.deepEqual(forwardedBodies, [claudeBody, claudeBody]);
});

test('genuine no-numbers 413 gets usage numbers appended', async (t) => {
  let forwarded = 0;
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }] }));
    }
    forwarded++;
    if (forwarded === 1) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end(usageSse({ input_tokens: 360000, cache_read_input_tokens: 5000, cache_creation_input_tokens: 1000 }));
    }
    res.writeHead(413, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: {
        type: 'request_too_large',
        message: 'Your input exceeds the context window of this model. Please adjust your input and try again.',
      },
    }));
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());
  const shimPort = await spawnShim(t, proxyPort, { CODEX_GATEWAY_COMPACT_TRIGGER: '369000', CODEX_GATEWAY_CONTEXT_WINDOW: 'full' });

  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  const response = await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders);
  assert.equal(response.status, 413);
  const parsed = JSON.parse(response.body);
  assert.equal(parsed.type, 'error');
  assert.equal(parsed.error.type, 'request_too_large');
  assert.match(parsed.error.message, /366000 tokens > 920000 tokens/);
});

test('a genuine overflow lowers only the model that received it', async (t) => {
  const overflowBody = JSON.stringify({
    type: 'error',
    error: {
      type: 'request_too_large',
      message: 'Your input exceeds the context window of this model. Please adjust your input and try again.',
    },
  });
  let forwarded = 0;
  let astraRequests = 0;
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }, { id: 'gpt-6-astra' }] }));
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      forwarded++;
      const { model } = JSON.parse(Buffer.concat(chunks).toString());
      if (model === 'gpt-5.6-sol' && forwarded === 2) {
        res.writeHead(413, { 'content-type': 'application/json' });
        return res.end(overflowBody);
      }
      const inputTokens = model === 'gpt-6-astra' && ++astraRequests === 1 ? 10 : 100000;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(usageSse({ input_tokens: inputTokens }));
    });
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());
  const shimPort = await spawnShim(t, proxyPort);
  const astraBody = JSON.stringify({
    model: 'claude-gpt-6-astra',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'test' }],
  });

  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 413);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', astraBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', astraBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', astraBody, sentrySessionHeaders)).status, 200);
  assert.equal(forwarded, 5);
});

test('rewrites Codex authentication failures for streaming and non-streaming requests', async (t) => {
  const upstreamDetail = 'API Error: 401 Not authenticated. Run: claude-code-proxy codex auth login';
  let forwarded = 0;
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }] }));
    }
    forwarded++;
    res.writeHead(forwarded === 3 ? 403 : 401, { 'content-type': 'text/plain' });
    res.end(upstreamDetail);
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());
  const shimPort = await spawnShim(t, proxyPort);
  const streamingBody = JSON.stringify({ ...JSON.parse(codexBody), stream: true });

  for (const [body, expectedStatus] of [[codexBody, 401], [streamingBody, 401], [codexBody, 403]]) {
    const response = await request(shimPort, 'POST', '/v1/messages', body);
    assert.equal(response.status, expectedStatus);
    const error = JSON.parse(response.body).error;
    assert.equal(error.type, 'authentication_error');
    // This fixture's HOME never ran SessionStart, so the stable launcher does not exist; the message
    // must fall back to the CLI's own real path instead of naming a launcher that would fail with
    // MODULE_NOT_FOUND (issue #77), rather than the previous unconditional stable-launcher reference.
    assert.match(error.message, new RegExp(`node "${CLI.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}" login`));
    assert.ok(fs.existsSync(CLI), 'the advised fallback command must exist and run');
    assert.doesNotMatch(error.message, /claude-code-proxy\s+codex\s+auth\s+login/i);
    assert.match(error.message, /API Error: 401 Not authenticated\./);
  }
  assert.equal(forwarded, 3);
});

test('retries transient Codex WebSocket upgrade rejections before returning the response', async (t) => {
  let forwarded = 0;
  const rejection = JSON.stringify({
    type: 'error',
    error: { type: 'permission_error', message: 'WebSocket upgrade was rejected' },
  });
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }] }));
    }
    forwarded++;
    if (forwarded < 3) {
      res.writeHead(403, { 'content-type': 'application/json' });
      return res.end(rejection);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: 'gpt-5.6-sol', ok: true }));
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());
  const shimPort = await spawnShim(t, proxyPort, {
    CODEX_GATEWAY_WS_UPGRADE_RETRIES: '2',
    CODEX_GATEWAY_WS_UPGRADE_RETRY_DELAY_MS: '1',
  });

  const response = await request(shimPort, 'POST', '/v1/messages', codexBody);
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).model, 'claude-gpt-5.6-sol');
  assert.equal(forwarded, 3);
});

test('exhausted Codex WebSocket upgrade retries become a transient gateway error', async (t) => {
  let forwarded = 0;
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }] }));
    }
    forwarded++;
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: { type: 'permission_error', message: 'WebSocket upgrade was rejected' },
    }));
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());
  const shimPort = await spawnShim(t, proxyPort, {
    CODEX_GATEWAY_WS_UPGRADE_RETRIES: '1',
    CODEX_GATEWAY_WS_UPGRADE_RETRY_DELAY_MS: '1',
  });

  const response = await request(shimPort, 'POST', '/v1/messages', codexBody);
  const error = JSON.parse(response.body).error;
  assert.equal(response.status, 503);
  assert.equal(error.type, 'api_error');
  assert.match(error.message, /temporarily rejected after 2 attempts/);
  assert.doesNotMatch(error.message, /login|permission/i);
  assert.equal(forwarded, 2);
});

test('an old-proxy context error is normalized to HTTP 413 request_too_large', async (t) => {
  // claude-code-proxy <=0.1.13 signalled overflow with a 5xx of its own shape; the
  // shim must normalize that to the same 413 request_too_large the new proxy emits.
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }] }));
    }
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Your input exceeds the context window of this model.' } }));
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());

  const shimProbe = http.createServer();
  const shimPort = await listen(shimProbe);
  await new Promise((resolve) => shimProbe.close(resolve));
  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: String(shimPort),
      CODEX_GATEWAY_PROXY_PORT: String(proxyPort),
      CODEX_GATEWAY_REQUEST_LOG: '0',
    },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  await waitForShim(shimPort);

  const response = await request(shimPort, 'POST', '/v1/messages', JSON.stringify({
    model: 'claude-gpt-5.6-sol',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'oversized' }],
  }));
  assert.equal(response.status, 413);
  const parsed = JSON.parse(response.body);
  assert.equal(parsed.type, 'error');
  assert.equal(parsed.error.type, 'request_too_large');
});

test('an upstream 413 with parseable token counts keeps them and only appends diagnostics', async (t) => {
  const upstreamBody = JSON.stringify({
    type: 'error',
    error: { type: 'request_too_large', message: 'input is too large (935012 tokens > 920000 tokens)' },
  });
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }] }));
    }
    res.writeHead(413, { 'content-type': 'application/json' });
    res.end(upstreamBody);
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());

  const shimProbe = http.createServer();
  const shimPort = await listen(shimProbe);
  await new Promise((resolve) => shimProbe.close(resolve));
  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: String(shimPort),
      CODEX_GATEWAY_PROXY_PORT: String(proxyPort),
      CODEX_GATEWAY_REQUEST_LOG: '0',
    },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  await waitForShim(shimPort);

  const response = await request(shimPort, 'POST', '/v1/messages', JSON.stringify({
    model: 'claude-gpt-5.6-sol',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'oversized' }],
  }));
  assert.equal(response.status, 413);
  const parsed = JSON.parse(response.body);
  assert.equal(parsed.type, 'error');
  assert.equal(parsed.error.type, 'request_too_large');
  assert.ok(parsed.error.message.startsWith('input is too large (935012 tokens > 920000 tokens) [model-gateway:'), parsed.error.message);
  assert.equal(parsed.error.message.match(/tokens\s*>\s*\d+ tokens/g).length, 1);
  assert.equal(parsed.error.overflow.tokens, 935012);
  assert.equal(parsed.error.overflow.limit_tokens, 920000);
});

test('Codex responses strip hallucinated plan-mode tools from JSON and SSE', async (t) => {
  let useSse = false;
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }] }));
    }
    if (!useSse) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        model: 'gpt-5.6-sol',
        type: 'message',
        stop_reason: 'tool_use',
        content: [
          { type: 'text', text: 'keep' },
          { type: 'tool_use', id: 'plan', name: 'ExitPlanMode', input: {} },
        ],
      }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const events = [
      { type: 'message_start', message: { id: 'm1', model: 'gpt-5.6-sol' } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'keep' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'plan', name: 'EnterPlanMode', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'bash', name: 'Bash', input: {} } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"command":"pwd"}' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      { type: 'message_stop' },
    ];
    const payload = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
      .replace('keep', 'keep 🎵');
    const encoded = Buffer.from(payload);
    const split = encoded.indexOf(Buffer.from('🎵')) + 2;
    res.write(encoded.subarray(0, split));
    res.end(encoded.subarray(split));
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());

  const shimProbe = http.createServer();
  const shimPort = await listen(shimProbe);
  await new Promise((resolve) => shimProbe.close(resolve));
  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: { ...process.env, CODEX_GATEWAY_PORT: String(shimPort), CODEX_GATEWAY_PROXY_PORT: String(proxyPort), CODEX_GATEWAY_REQUEST_LOG: '0' },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  await waitForShim(shimPort);

  const body = JSON.stringify({ model: 'claude-gpt-5.6-sol', max_tokens: 1, messages: [] });
  const jsonResponse = await request(shimPort, 'POST', '/v1/messages', body);
  const json = JSON.parse(jsonResponse.body);
  assert.equal(json.model, 'claude-gpt-5.6-sol');
  assert.deepEqual(json.content, [{ type: 'text', text: 'keep' }]);
  assert.equal(json.stop_reason, 'end_turn');

  useSse = true;
  const sseResponse = await request(shimPort, 'POST', '/v1/messages', body, { accept: 'text/event-stream' });
  assert.equal(sseResponse.body.includes('EnterPlanMode'), false);
  assert.equal(sseResponse.body.includes('keep 🎵'), true);
  assert.equal(sseResponse.body.includes('"name":"Bash"'), true);
  const data = sseResponse.body.split(/\r?\n/)
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
  const start = data.find((event) => event.type === 'message_start');
  assert.equal(start.message.model, 'claude-gpt-5.6-sol');
  const bashStart = data.find((event) => event.type === 'content_block_start' && event.content_block?.name === 'Bash');
  assert.equal(bashStart.index, 1);
  assert.equal(data.find((event) => event.type === 'content_block_delta' && event.delta?.partial_json)?.index, 1);
});

test('SessionStart cleanup migrates an already-wired install', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-home-'));
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(path.join(claudeDir, 'cache'), { recursive: true });
  const settingsPath = path.join(claudeDir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:18764',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '950000',
      USER_SETTING: 'keep-me',
    },
  }));
  const gatewayCache = path.join(claudeDir, 'cache', 'gateway-models.json');
  fs.writeFileSync(gatewayCache, JSON.stringify({
    baseUrl: 'http://127.0.0.1:18764',
    models: [{ id: 'claude-gpt-5.6-sol[1m]' }],
  }));

  spawnGatewayProcessSync(process.execPath, [CLI, 'ensure', '--quiet'], {
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_PROXY_PORT: '18765' },
    isolatedOverrides: { CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_WORKER_PORT: '18764', CODEX_GATEWAY_PROXY_PORT: '18765' },
    encoding: 'utf8',
  });

  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(settings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:18764');
  assert.equal(settings.env.USER_SETTING, 'keep-me');
  const migratedCache = JSON.parse(fs.readFileSync(gatewayCache, 'utf8'));
  assert.equal(migratedCache.baseUrl, 'http://127.0.0.1:18764');
  // gpt-5.6-sol's advertised window is 920000, well above the 200k threshold, so its
  // canonical MODEL_WINDOW_POLICY id keeps the [1m] suffix; this row was never legacy.
  assert.equal(migratedCache.models[0].id, 'claude-gpt-5.6-sol[1m]');
});

test('SessionStart cleanup leaves unrelated gateway caches alone', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-other-cache-'));
  const cacheDir = path.join(home, '.claude', 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const gatewayCache = path.join(cacheDir, 'gateway-models.json');
  const original = JSON.stringify({
    baseUrl: 'http://other-gateway.example',
    models: [null, { id: 'claude-gpt-5.6-sol[1m]' }],
  });
  fs.writeFileSync(gatewayCache, original);

  spawnGatewayProcessSync(process.execPath, [CLI, 'ensure', '--quiet'], {
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_PROXY_PORT: '18765' },
    isolatedOverrides: { CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_WORKER_PORT: '18764', CODEX_GATEWAY_PROXY_PORT: '18765' },
    encoding: 'utf8',
  });

  assert.equal(fs.readFileSync(gatewayCache, 'utf8'), original);
});

test('env wiring preserves Claude 1M aliases and removes the unsafe global threshold', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-env-'));
  // Isolated home plus an unrunnable probe: wiring writes pin state under
  // ~/.claude, and the assertions below are about the shipped defaults, not
  // whatever a locally installed Claude CLI happens to report.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-env-home-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_PROXY_PORT: '18765', CODEX_GATEWAY_CLAUDE_BIN: missingClaude(home) };
  const isolatedOverrides = { CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_WORKER_PORT: '18764', CODEX_GATEWAY_PROXY_PORT: '18765' };
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '920000' } }));
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:18764',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '950000',
      USER_SETTING: 'keep-me',
    },
  }));

  const result = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user'], {
    cwd,
    env,
    isolatedOverrides,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);

  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  const legacy = JSON.parse(fs.readFileSync(path.join(cwd, '.claude', 'settings.json'), 'utf8'));
  assert.equal(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-opus-5-5[1m]');
  assert.equal(settings.env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'claude-sonnet-5-5[1m]');
  // Fable is a 1M Claude model too; pin it so a gateway session gets its full
  // window instead of Claude Code's 200k gateway default.
  assert.equal(settings.env.ANTHROPIC_DEFAULT_FABLE_MODEL, 'claude-fable-5-1[1m]');
  assert.equal(settings.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '64000');
  assert.equal(settings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
  assert.equal(settings.env.ENABLE_TOOL_SEARCH, 'true');
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:18764');
  assert.equal(legacy.env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(legacy.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
  assert.equal(legacy.env.USER_SETTING, 'keep-me');

  const removed = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user', '--remove'], { cwd, env, isolatedOverrides, encoding: 'utf8' });
  assert.equal(removed.status, 0, removed.stderr);
  const after = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(after.env?.ANTHROPIC_DEFAULT_FABLE_MODEL, undefined);
  assert.equal(after.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS, undefined);
  assert.equal(after.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
  assert.equal(after.env?.ENABLE_TOOL_SEARCH, undefined);
  assert.equal(legacy.env?.USER_SETTING, 'keep-me');
});

// Pin detection shells out to whatever `claude` is on PATH, so any test that
// asserts on detected pins has to bring its own. Machines with the real CLI
// installed and CI runners without one otherwise disagree about whether a
// detection cache exists at all.
function installFakeClaude(home) {
  const bin = path.join(home, 'bin');
  const fake = path.join(bin, 'fake-claude.js');
  const command = path.join(bin, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(fake, [
    "'use strict';",
    "const fs = require('node:fs');",
    "const net = require('node:net');",
    "const args = process.argv.slice(2);",
    "if (args.includes('--version')) { console.log('fake-claude 1.0.0'); process.exit(0); }",
    "const alias = args[args.indexOf('--model') + 1];",
    "let input = '';",
    "process.stdin.on('data', (chunk) => { input += chunk; });",
    "process.stdin.on('end', () => {",
    "  const attemptFile = process.env.FAKE_CLAUDE_ATTEMPT_FILE;",
    "  const aliasAttemptFile = attemptFile && `${attemptFile}.${alias}`;",
    "  let attempt = 1;",
    "  if (aliasAttemptFile) {",
    "    attempt = fs.existsSync(aliasAttemptFile) ? Number(fs.readFileSync(aliasAttemptFile, 'utf8')) || 0 : 0;",
    "    attempt += 1;",
    "    fs.writeFileSync(aliasAttemptFile, String(attempt));",
    "  }",
    "  fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, input, baseUrl: process.env.ANTHROPIC_BASE_URL, apiKey: process.env.ANTHROPIC_API_KEY, oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN, proxies: { http: process.env.HTTP_PROXY, https: process.env.HTTPS_PROXY, all: process.env.ALL_PROXY }, trafficControls: { nonessential: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, autoUpdater: process.env.DISABLE_AUTOUPDATER, telemetry: process.env.DISABLE_TELEMETRY, errorReporting: process.env.DISABLE_ERROR_REPORTING } }) + '\\n');",
    "  if (alias === 'fable' && attempt <= Number(process.env.FAKE_CLAUDE_FABLE_FAILURES || 0)) return;",
    "  if (alias === 'opus' && process.env.FAKE_CLAUDE_EDIT_SETTINGS) {",
    "    const file = process.env.FAKE_CLAUDE_EDIT_SETTINGS;",
    "    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));",
    "    const edit = JSON.parse(process.env.FAKE_CLAUDE_EDIT_JSON);",
    "    fs.writeFileSync(file, JSON.stringify({ ...settings, ...edit, env: { ...settings.env, ...edit.env } }));",
    "  }",
    "  const printInit = () => console.log(JSON.stringify({ type: 'system', subtype: 'init', model: process.env[`FAKE_CLAUDE_${alias.toUpperCase()}`] || `claude-${alias}-9` }));",
    "  if (process.env.FAKE_CLAUDE_EGRESS === '1' && process.env.HTTPS_PROXY) {",
    "    const proxy = new URL(process.env.HTTPS_PROXY);",
    "    const port = Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80));",
    "    const socket = net.connect(port, proxy.hostname, () => {",
    "      socket.end('CONNECT api.anthropic.com:443 HTTP/1.1\\r\\nHost: api.anthropic.com:443\\r\\n\\r\\n');",
    "      printInit();",
    "    });",
    "    socket.once('error', printInit);",
    "    return;",
    "  }",
    "  printInit();",
    "});",
  ].join('\n'));
  if (process.platform === 'win32') fs.writeFileSync(command, `@"${process.execPath}" "${fake}" %*\r\n`);
  else {
    fs.writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
    fs.chmodSync(command, 0o755);
  }
  return { bin, command, logFile: path.join(home, 'probes.jsonl') };
}

// A path that no probe can ever execute, for tests that want the shipped
// defaults regardless of what the host machine has installed.
function missingClaude(home) {
  return path.join(home, 'bin', 'claude-not-installed');
}

function runPinRefreshes(env) {
  const script = [
    `const fs = require('node:fs');`,
    `const { PIN_CACHE_PATH } = require(${JSON.stringify(RUNTIME)});`,
    `const { detectedPinDefaults, refreshDetectedPins } = require(${JSON.stringify(PINS)});`,
    '(async () => {',
    '  await refreshDetectedPins({ force: true });',
    '  console.log(JSON.stringify({ cache: JSON.parse(fs.readFileSync(PIN_CACHE_PATH, \'utf8\')), defaults: detectedPinDefaults() }));',
    '  await refreshDetectedPins();',
    '  console.log(JSON.stringify({ cache: JSON.parse(fs.readFileSync(PIN_CACHE_PATH, \'utf8\')), defaults: detectedPinDefaults() }));',
    '})().catch((error) => { console.error(error.stack); process.exitCode = 1; });',
  ].join('\n');
  const result = spawnGatewayProcessSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split('\n').map(JSON.parse);
}

test('pin version comparison handles older, equal, newer, and missing minor versions', () => {
  const { comparePinVersions } = require(PINS);
  assert.equal(comparePinVersions('claude-opus-5-4[1m]', 'claude-opus-5-5[1m]'), -1);
  assert.equal(comparePinVersions('claude-opus-5-5[1m]', 'claude-opus-5-5[1m]'), 0);
  assert.equal(comparePinVersions('claude-opus-6-0[1m]', 'claude-opus-5-5[1m]'), 1);
  assert.equal(comparePinVersions('claude-opus-5[1m]', 'claude-opus-5-5[1m]'), -1);
  assert.equal(comparePinVersions('claude-sonnet-5[1m]', 'claude-opus-5-5[1m]'), null);
  assert.equal(comparePinVersions('claude-opus', 'claude-opus-5-5[1m]'), null);
  assert.equal(comparePinVersions('claude-opus-5-alpha', 'claude-opus-5-5[1m]'), null);
  assert.equal(comparePinVersions('other-opus-5', 'claude-opus-5-5[1m]'), null);
});

test('a CLI alias that lags the shipped default loses to it, and pins and doctor name the lagging detection', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-lagging-pin-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-lagging-pin-project-'));
  const cliVersion = 'Claude Code 2.1.280';
  const cachePath = path.join(home, '.claude', 'model-gateway', 'detected-pins.json');
  const lagLine = 'opus: claude-opus-5-5[1m] (shipped default; this CLI resolves claude-opus-5[1m], which it replaces)';
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, JSON.stringify({
    cliVersion,
    updatedAt: Date.now(),
    pins: { opus: 'claude-opus-5[1m]' },
    detectedFor: { opus: cliVersion },
  }));
  const { ANTHROPIC_BASE_URL, CLAUDE_CODE_MAX_CONTEXT_TOKENS, ...environment } = process.env;
  const env = { ...environment, HOME: home, USERPROFILE: home };
  try {
    const pins = spawnGatewayProcessSync(process.execPath, [CLI, 'pin'], { cwd, env, encoding: 'utf8' });
    assert.equal(pins.status, 0, pins.stderr);
    assert.match(pins.stdout, new RegExp(lagLine.replace(/[.[\]()\\]/g, '\\$&')));

    const doctor = spawnGatewayProcessSync(process.execPath, [CLI, 'doctor'], { cwd, env, encoding: 'utf8' });
    assert.match(doctor.stdout, new RegExp(`Claude ${lagLine.replace(/^opus:/, 'opus pin:')}`.replace(/[.[\]()\\]/g, '\\$&')));

    const set = spawnGatewayProcessSync(process.execPath, [CLI, 'pin', '--opus', 'claude-opus-4-8[1m]'], { cwd, env, encoding: 'utf8' });
    assert.equal(set.status, 0, set.stderr);
    const overridden = spawnGatewayProcessSync(process.execPath, [CLI, 'pin'], { cwd, env, encoding: 'utf8' });
    assert.equal(overridden.status, 0, overridden.stderr);
    assert.match(overridden.stdout, /opus: claude-opus-4-8\[1m\] \(overridden; without it claude-opus-5-5\[1m\]\)/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('a failed alias does not carry a stale pin into a new Claude CLI version', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-stale-pin-home-'));
  const claude = installFakeClaude(home);
  const cachePath = path.join(home, '.claude', 'model-gateway', 'detected-pins.json');
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, JSON.stringify({
    cliVersion: 'fake-claude 0.9.0',
    updatedAt: Date.now(),
    pins: {
      opus: 'claude-opus-8[1m]',
      sonnet: 'claude-sonnet-8[1m]',
      fable: 'claude-fable-8[1m]',
    },
  }));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    FAKE_CLAUDE_ATTEMPT_FILE: path.join(home, 'attempts.json'),
    FAKE_CLAUDE_FABLE_FAILURES: '2',
    FAKE_CLAUDE_LOG: claude.logFile,
    CODEX_GATEWAY_PIN_PROBE_TIMEOUT_MS: '30000',
    CODEX_GATEWAY_CLAUDE_BIN: claude.command,
  };
  try {
    const [afterFailedProbe, afterStaleRetry] = runPinRefreshes(env);
    assert.equal(afterFailedProbe.cache.cliVersion, 'fake-claude 1.0.0');
    assert.equal(afterFailedProbe.cache.pins.fable, 'claude-fable-8[1m]');
    assert.equal(afterFailedProbe.cache.detectedFor.fable, 'fake-claude 0.9.0');
    assert.equal(afterFailedProbe.defaults.fable, 'claude-fable-5-1[1m]');
    assert.equal(afterStaleRetry.cache.pins.fable, 'claude-fable-9[1m]');
    assert.equal(afterStaleRetry.cache.detectedFor.fable, 'fake-claude 1.0.0');
    const aliases = fs.readFileSync(claude.logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line).args[3]);
    assert.deepEqual([...aliases].sort(), ['fable', 'fable', 'fable', 'opus', 'sonnet'], `aliases probe in parallel, so only the multiset is stable: ${aliases.join(',')}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function probeClaudeAliasWithEnvironment(t, alias, endpoint, environment) {
  const script = `const { probeClaudeAlias } = require(${JSON.stringify(PINS)}); probeClaudeAlias(${JSON.stringify(alias)}, ${JSON.stringify(endpoint)}).then((pin) => console.log(JSON.stringify({ pin })));`;
  return new Promise((resolve) => {
    const child = spawnGatewayProcess(t, process.execPath, ['-e', script], {
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

// These tests assert proxy egress behaviour, not probe latency, so the probe
// child gets a generous ceiling instead of the production 5s default
// (CODEX_GATEWAY_PIN_PROBE_TIMEOUT_MS) — a cold node start under a loaded
// release cut can exceed 5s and return a false null pin (SQ-3086).
const GENEROUS_PROBE_TIMEOUT_MS = '60000';

function probeRealClaudeFable(t, endpoint, environment) {
  return probeClaudeAliasWithEnvironment(t, 'fable', endpoint, {
    ...environment,
    CODEX_GATEWAY_CLAUDE_BIN: 'claude',
    CODEX_GATEWAY_PIN_PROBE_TIMEOUT_MS: GENEROUS_PROBE_TIMEOUT_MS,
  });
}

function fakeProbeEnvironment(home, claude, proxyUrl) {
  const environment = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    FAKE_CLAUDE_LOG: claude.logFile,
    CODEX_GATEWAY_CLAUDE_BIN: claude.command,
    CODEX_GATEWAY_PIN_PROBE_TIMEOUT_MS: GENEROUS_PROBE_TIMEOUT_MS,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
  };
  delete environment.NO_PROXY;
  delete environment.no_proxy;
  return environment;
}

test('the local Fable probe keeps proxy observation active for the installed Claude CLI', async (t) => {
  const version = spawnGatewayProcessSync('claude', ['--version'], { encoding: 'utf8' });
  if (version.status !== 0 || !version.stdout.trim()) return t.skip('claude --version is unavailable');
  const proxy = await startCountingProxy(t);
  const localRequests = [];
  const server = http.createServer((request, response) => {
    localRequests.push({ localAddress: request.socket.localAddress, remoteAddress: request.socket.remoteAddress });
    response.writeHead(request.method === 'HEAD' ? 204 : 404);
    response.end();
  });
  const port = await listen(server);
  const environment = {
    ...process.env,
    HTTP_PROXY: proxy.url,
    HTTPS_PROXY: proxy.url,
    ALL_PROXY: proxy.url,
  };
  delete environment.NO_PROXY;
  delete environment.no_proxy;
  try {
    const result = await probeRealClaudeFable(t, `http://127.0.0.1:${port}`, environment);
    const versionText = version.stdout.trim();
    assert.equal(result.status, 0, `Claude ${versionText}; status=${result.status}; proxy connections=${proxy.connectionCount()}; proxy targets=${proxy.targets().join(',') || '(none)'}; local requests=${localRequests.length}; stderr=${result.stderr}`);
    const { pin } = JSON.parse(result.stdout);
    const localSocketRequests = localRequests.filter(({ localAddress }) => localAddress === '127.0.0.1');
    const proxyTargets = proxy.targets();
    const observation = `Claude ${versionText}; init model=${pin}; proxy connections=${proxy.connectionCount()}; proxy targets=${proxyTargets.join(',') || '(none)'}; local requests=${localRequests.length}; local socket requests=${localSocketRequests.length}`;
    assert.match(pin, /^claude-fable-\d+(?:-\d+)?\[1m\]$/, observation);
    assert.deepEqual(proxyTargets, [], observation);
    assert.equal(proxy.connectionCount(), 0, observation);
    assert.equal(localSocketRequests.length, localRequests.length, observation);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the proxy observer sees no egress from a fake Claude probe', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-proxy-pin-home-'));
  const claude = installFakeClaude(home);
  const proxy = await startCountingProxy(t);
  const environment = fakeProbeEnvironment(home, claude, proxy.url);
  delete environment.FAKE_CLAUDE_EGRESS;
  try {
    const result = await probeClaudeAliasWithEnvironment(t, 'fable', 'http://127.0.0.1:1', environment);
    assert.equal(result.status, 0, result.stderr);
    const { pin } = JSON.parse(result.stdout);
    const observation = `fake init model=${pin}; proxy connections=${proxy.connectionCount()}; proxy targets=${proxy.targets().join(',') || '(none)'}`;
    assert.equal(pin, 'claude-fable-9[1m]', observation);
    assert.deepEqual(proxy.targets(), [], observation);
    assert.equal(proxy.connectionCount(), 0, observation);
    const [{ trafficControls }] = fs.readFileSync(claude.logFile, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(trafficControls, {
      nonessential: '1',
      autoUpdater: '1',
      telemetry: '1',
      errorReporting: '1',
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the proxy observer catches fake Claude egress', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-proxy-pin-home-'));
  const claude = installFakeClaude(home);
  const proxy = await startCountingProxy(t);
  const environment = { ...fakeProbeEnvironment(home, claude, proxy.url), FAKE_CLAUDE_EGRESS: '1' };
  try {
    const result = await probeClaudeAliasWithEnvironment(t, 'fable', 'http://127.0.0.1:1', environment);
    assert.equal(result.status, 0, result.stderr);
    const { pin } = JSON.parse(result.stdout);
    const observation = `fake init model=${pin}; proxy connections=${proxy.connectionCount()}; proxy targets=${proxy.targets().join(',') || '(none)'}`;
    assert.equal(pin, 'claude-fable-9[1m]', observation);
    assert.deepEqual(proxy.targets(), ['api.anthropic.com:443'], observation);
    assert.equal(proxy.connectionCount(), 1, observation);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function runSyncUnwiredPins(cwd, env) {
  const script = `require(${JSON.stringify(COMMANDS)}).syncUnwiredPins().catch((error) => { console.error(error.stack); process.exitCode = 1; });`;
  const result = spawnGatewayProcessSync(process.execPath, ['-e', script], { cwd, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

test('unwired cleanup removes owned pins without probing Claude and preserves user settings', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-unwired-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-unwired-project-'));
  const claude = installFakeClaude(home);
  const settingsFile = path.join(cwd, '.claude', 'settings.local.json');
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ env: {
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5[1m]',
    ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-4-2[1m]',
    USER_SETTING: 'keep-me',
  } }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, FAKE_CLAUDE_LOG: claude.logFile, CODEX_GATEWAY_CLAUDE_BIN: claude.command };
  try {
    const result = runSyncUnwiredPins(cwd, env);
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).env, {
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-4-2[1m]', USER_SETTING: 'keep-me',
    });
    assert.match(result.stdout, /repaired leftover gateway settings/);
    assert.match(result.stdout, /preserved user pins: ANTHROPIC_DEFAULT_FABLE_MODEL/);
    assert.equal(fs.existsSync(claude.logFile), false, 'cleanup never probes aliases');
    const before = fs.readFileSync(settingsFile, 'utf8');
    const repeat = runSyncUnwiredPins(cwd, env);
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), before);
    assert.equal(repeat.stdout, '');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('Claude pin overrides persist outside the plugin and are applied by rewiring', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-pins-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-pins-project-'));
  const claude = installFakeClaude(home);
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    FAKE_CLAUDE_LOG: claude.logFile,
    CODEX_GATEWAY_CLAUDE_BIN: claude.command,
  };
  try {
    const set = spawnGatewayProcessSync(process.execPath, [CLI, 'pin', '--opus', 'claude-opus-4-8[1m]'], { env, encoding: 'utf8' });
    assert.equal(set.status, 0, set.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'model-gateway', 'pins.json'), 'utf8')), {
      opus: 'claude-opus-4-8[1m]',
    });

    const wired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user'], { cwd, env, encoding: 'utf8' });
    assert.equal(wired.status, 0, wired.stderr);
    const settingsFile = path.join(home, '.claude', 'settings.json');
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-opus-4-8[1m]');

    const pins = spawnGatewayProcessSync(process.execPath, [CLI, 'pin'], { env, encoding: 'utf8' });
    assert.equal(pins.status, 0, pins.stderr);
    // claude-opus-9[1m] is what the fake CLI reports, so it is the detected value, not the shipped
    // constant. The old wording called it the shipped default and hid the distinction this line checks.
    assert.match(pins.stdout, /opus: claude-opus-4-8\[1m\] \(overridden; without it claude-opus-9\[1m\]\)/);

    const cleared = spawnGatewayProcessSync(process.execPath, [CLI, 'pin', '--opus', 'default'], { env, encoding: 'utf8' });
    assert.equal(cleared.status, 0, cleared.stderr);
    const rewired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user'], { cwd, env, encoding: 'utf8' });
    assert.equal(rewired.status, 0, rewired.stderr);
    const detected = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'model-gateway', 'detected-pins.json'), 'utf8'));
    assert.equal(detected.pins.opus, 'claude-opus-9[1m]');
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).env.ANTHROPIC_DEFAULT_OPUS_MODEL, detected.pins.opus);

    const invalid = spawnGatewayProcessSync(process.execPath, [CLI, 'pin', '--opus', 'bad;value'], { env, encoding: 'utf8' });
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /invalid opus pin/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('rewiring without a Claude CLI wires the shipped pins and caches no detection', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-nocli-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-nocli-project-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_PROXY_PORT: '18765', CODEX_GATEWAY_CLAUDE_BIN: missingClaude(home) };
  try {
    const wired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user'], { cwd, env, encoding: 'utf8' });
    assert.equal(wired.status, 0, wired.stderr);
    const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).env;
    assert.equal(settings.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-opus-5-5[1m]');
    assert.equal(settings.ANTHROPIC_DEFAULT_SONNET_MODEL, 'claude-sonnet-5-5[1m]');
    assert.equal(settings.ANTHROPIC_DEFAULT_FABLE_MODEL, 'claude-fable-5-1[1m]');
    assert.equal(fs.existsSync(path.join(home, '.claude', 'model-gateway', 'detected-pins.json')), false);

    const override = spawnGatewayProcessSync(process.execPath, [CLI, 'pin', '--opus', 'claude-opus-4-8[1m]'], { env, encoding: 'utf8' });
    assert.equal(override.status, 0, override.stderr);
    const rewired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user'], { cwd, env, encoding: 'utf8' });
    assert.equal(rewired.status, 0, rewired.stderr);
    const afterOverride = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).env;
    assert.equal(afterOverride.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-opus-4-8[1m]');
    assert.equal(afterOverride.ANTHROPIC_DEFAULT_SONNET_MODEL, 'claude-sonnet-5-5[1m]');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('credential-free alias probes cache valid 1M defaults without replacing overrides', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-probe-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-probe-project-'));
  const { bin, command, logFile } = installFakeClaude(home);
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    Path: `${bin}${path.delimiter}${process.env.Path || process.env.PATH}`,
    FAKE_CLAUDE_LOG: logFile,
    CODEX_GATEWAY_CLAUDE_BIN: command,
    ANTHROPIC_API_KEY: 'must-not-reach-probe',
    CLAUDE_CODE_OAUTH_TOKEN: 'must-not-reach-probe',
  };
  try {
    const override = spawnGatewayProcessSync(process.execPath, [CLI, 'pin', '--opus', 'claude-opus-4-8[1m]'], { cwd, env, encoding: 'utf8' });
    assert.equal(override.status, 0, override.stderr);
    const wired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user'], { cwd, env, encoding: 'utf8' });
    assert.equal(wired.status, 0, wired.stderr);
    const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).env;
    assert.equal(settings.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-opus-4-8[1m]');
    assert.equal(settings.ANTHROPIC_DEFAULT_SONNET_MODEL, 'claude-sonnet-9[1m]');
    assert.equal(settings.ANTHROPIC_DEFAULT_FABLE_MODEL, 'claude-fable-9[1m]');
    const cache = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'model-gateway', 'detected-pins.json'), 'utf8'));
    assert.equal(cache.pins.opus, 'claude-opus-9[1m]');
    assert.equal(cache.pins.fable, 'claude-fable-9[1m]');
    const probes = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(probes.length, 3);
    for (const probe of probes) {
      assert.deepEqual(probe.args.slice(0, 8), ['--bare', '--no-session-persistence', '--model', probe.args[3], '-p', '--output-format', 'stream-json', '--verbose']);
      assert.equal(probe.input, `/model ${probe.args[3]}\n`);
      assert.match(probe.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal(probe.apiKey, undefined);
      assert.equal(probe.oauth, undefined);
    }

    const mismatched = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user'], {
      cwd,
      env: { ...env, FAKE_CLAUDE_FABLE: 'claude-sonnet-99' },
      encoding: 'utf8',
    });
    assert.equal(mismatched.status, 0, mismatched.stderr);
    const afterMismatch = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).env;
    assert.equal(afterMismatch.ANTHROPIC_DEFAULT_FABLE_MODEL, 'claude-fable-9[1m]');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('doctor describes project-local wiring as the default', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-doctor-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-doctor-project-'));
  const { ANTHROPIC_BASE_URL, CLAUDE_CODE_MAX_CONTEXT_TOKENS, ...environment } = process.env;
  try {
    const result = spawnGatewayProcessSync(process.execPath, [CLI, 'doctor'], {
      cwd,
      env: { ...environment, HOME: home, USERPROFILE: home },
      encoding: 'utf8',
    });
    assert.match(result.stdout, /wiring: effective none/);
    assert.match(result.stdout, /gpt-6-astra \| claude-gpt-6-astra\[1m\] \| 920012 \| 272000 \| 1000000 \| unverified \(native engine headroom\) \| synthetic-413 \| 187000 \(cap\) \| 2026-09-05/);
    assert.doesNotMatch(result.stderr, /200000-token unknown-model default/);
    assert.match(result.stdout, /default wiring target: this project's \.claude\/settings\.local\.json/);
    // Fresh HOME means an empty detected-pin cache, so this value is the shipped constant rather than
    // anything measured against the user's CLI. Doctor used to print it as a bare "(default)", which is
    // what made a stale guess look identical to a probed pin.
    assert.match(result.stdout, /Claude opus pin: claude-opus-5-5\[1m\] \(shipped fallback, not detected for this CLI\)/);
    assert.match(result.stdout, /project settings\.local\.json: not wired .*\[default write target\]/);
    assert.doesNotMatch(result.stdout, /wiring mode: local/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('doctor reports the 1M Codex resolver aliases and a lower explicit cap', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-client-window-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-client-window-project-'));
  const { ANTHROPIC_BASE_URL, CLAUDE_CODE_MAX_CONTEXT_TOKENS, ...environment } = process.env;
  const env = { ...environment, HOME: home, USERPROFILE: home, CODEX_GATEWAY_CLAUDE_BIN: missingClaude(home) };
  const isolatedOverrides = { CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_WORKER_PORT: '18764', CODEX_GATEWAY_PROXY_PORT: '18765' };
  try {
    const wired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-project'], {
      cwd,
      env,
      isolatedOverrides,
      encoding: 'utf8',
    });
    assert.equal(wired.status, 0, wired.stderr);
    const settingsFile = path.join(cwd, '.claude', 'settings.local.json');
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    settings.autoCompactWindow = 325000;
    fs.writeFileSync(settingsFile, JSON.stringify(settings));
    const rewired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-project'], {
      cwd,
      env,
      isolatedOverrides,
      encoding: 'utf8',
    });
    assert.equal(rewired.status, 0, rewired.stderr);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).autoCompactWindow, 325000);
    const result = spawnGatewayProcessSync(process.execPath, [CLI, 'doctor'], {
      cwd,
      env,
      isolatedOverrides,
      encoding: 'utf8',
    });
    assert.match(result.stdout, /model window policy: auto-compact cap 325000 \(settings project-local\)/);
    assert.match(result.stdout, /gpt-5\.6-sol \| claude-gpt-5\.6-sol\[1m\] \| 920012 \| 272000 \| 1000000 \| unverified \(native engine headroom\) \| synthetic-413 \| 187000 \(cap\) \| 2026-09-05/);
    assert.match(result.stdout, /gpt-6-astra \| claude-gpt-6-astra\[1m\] \| 920012 \| 272000 \| 1000000 \| unverified \(native engine headroom\) \| synthetic-413 \| 187000 \(cap\) \| 2026-09-05/);
    assert.match(result.stdout, /context window claude: full \(1M through the \[1m\] alias pins\) \[default\]; autoCompactWindow 325000 from settings project-local caps this session; native window 325000; exact compaction trigger unverified \(native engine headroom applies\)/);
    assert.match(result.stdout, /context window codex: 272000 cap \[default\]; compacts past 187000; OpenAI bills input above 272k tokens at 2x; the crossing turn and compaction request can still exceed 272k and pay double/);
    assert.doesNotMatch(result.stderr, /200000-token unknown-model default/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('doctor warns when the configured Codex window resolves to the unknown-model default', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-unknown-window-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-unknown-window-project-'));
  const { ANTHROPIC_BASE_URL, CLAUDE_CODE_MAX_CONTEXT_TOKENS, ...environment } = process.env;
  const env = {
    ...environment,
    HOME: home,
    USERPROFILE: home,
    CODEX_GATEWAY_CONTEXT_WINDOW: '200000',
    CODEX_GATEWAY_CLAUDE_BIN: missingClaude(home),
  };
  const isolatedOverrides = { CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_WORKER_PORT: '18764', CODEX_GATEWAY_PROXY_PORT: '18765' };
  try {
    const result = spawnGatewayProcessSync(process.execPath, [CLI, 'doctor'], {
      cwd,
      env,
      isolatedOverrides,
      encoding: 'utf8',
    });
    assert.match(result.stdout, /gpt-5\.6-sol \| claude-gpt-5\.6-sol \| 920012 \| 200000 \| 200000 \| unverified \(native engine headroom\) \| synthetic-413 \| 115000 \(cap\) \| 2026-09-05/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('doctor policy table includes gateway and native model rows', () => {
  const { modelWindowPolicyRows } = require(COMMANDS);
  const rows = modelWindowPolicyRows();

  assert.equal(rows.some((row) => row.backendId === 'grok-4.7' && row.pickerId === 'claude-grok-4.7[1m]'), true);
  assert.equal(rows.some((row) => row.backendId === 'grok-4.6' && row.pickerId === 'claude-grok-4.6[1m]'), true);
  assert.equal(rows.some((row) => row.backendId === 'grok-4.5' && row.pickerId === 'claude-grok-4.5[1m]'), true);
  assert.equal(rows.some((row) => row.backendId === 'claude-haiku-4-5' && row.sentry === 'none'), true);
  // With no live listing the worker serves only Codex fallback rows and this plugin's Grok rows, so
  // doctor must not expect a proxy-only Grok row and then report it missing.
  assert.equal(rows.some((row) => row.backendId === 'grok-4.7-fast' || row.backendId === 'grok-4.7-build-fast'), false);
  const liveRows = modelWindowPolicyRows(['grok-4.7-fast']);
  assert.equal(liveRows.some((row) => row.backendId === 'grok-4.7-fast' && row.pickerId === 'claude-grok-4.7-fast[1m]'), true);
  // Muse rows are proxy-only too: expected only when a live listing carries them.
  assert.equal(rows.some((row) => row.backendId.startsWith('muse-')), false);
  const liveMuseRows = modelWindowPolicyRows(['muse-spark-1.3']);
  assert.equal(liveMuseRows.some((row) => row.backendId === 'muse-spark-1.3' && row.pickerId === 'claude-muse-spark-1.3[1m]'), true);
  // So are Vertex AI rows, under either id shape.
  assert.equal(rows.some((row) => row.backendId.startsWith('vertex/') || row.backendId.startsWith('gemini-')), false);
  const liveVertexRows = modelWindowPolicyRows(['gemini-4-argon', 'vertex/anthropic/claude-opus-5-5']);
  assert.equal(liveVertexRows.some((row) => row.backendId === 'gemini-4-argon' && row.pickerId === 'claude-gemini-4-argon[1m]'), true);
  assert.equal(liveVertexRows.some((row) => row.backendId === 'vertex/anthropic/claude-opus-5-5' && row.pickerId === 'claude-vertex/anthropic/claude-opus-5-5[1m]'), true);

  // Hardcoding the alias ids here read the developer's own ~/.claude detected-pin cache: a machine that
  // had probed its CLI resolved fable to claude-fable-5 while the shipped constant says claude-fable-5-1,
  // so this passed in CI and failed locally. Assert the row exists for whatever each alias resolves to.
  const { effectivePins } = require(path.join(path.dirname(COMMANDS), 'pins.js'));
  for (const [alias, pin] of Object.entries(effectivePins())) {
    const backendId = pin.value.replace(/\[1m\]$/, '');
    assert.equal(
      rows.some((row) => row.backendId === backendId && row.sentry === 'none'),
      true,
      `no sentry-free policy row for the ${alias} pin ${pin.value}`,
    );
  }
});

test('doctor detects live shim ids that differ from the policy aliases', () => {
  const { expectedShimModelIds } = require(COMMANDS);
  const expectedIds = expectedShimModelIds();
  const matching = doctorWithStubShim(expectedIds);
  const staleIds = expectedIds.map((id) => id.replace('[1m]', ''));
  const stale = doctorWithStubShim(staleIds);

  assert.equal(matching.status, 0, matching.stderr);
  assert.match(matching.stdout, /live shim model ids: PASS \(match the installed policy\)/);
  assert.equal(stale.status, 1);
  assert.ok(stale.stderr.includes(`missing: ${expectedIds.join(', ')}; extra: ${staleIds.join(', ')}`), stale.stderr);
  assert.match(stale.stderr, /Restart the shim through the normal ensure\/setup path, then restart Claude Code sessions so the picker re-discovers\./);
});

test('env with no scope flag explains project wiring and writes nothing', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-wiring-mode-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-wiring-project-'));
  try {
    const shown = spawnGatewayProcessSync(process.execPath, [CLI, 'env'], {
      cwd,
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_PROXY_PORT: '18765' },
      encoding: 'utf8',
    });
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /Project wiring is the default/);
    assert.match(shown.stdout, /env --write-project/);
    assert.match(shown.stdout, /remote-control enable.*--confirm.*back up and write the hosts entry for you/);
    assert.doesNotMatch(shown.stdout, /once you add the hosts entry yourself/);
    assert.equal(fs.existsSync(path.join(cwd, '.claude', 'settings.local.json')), false);

    const retired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--mode', 'global'], {
      cwd,
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_PROXY_PORT: '18765' },
      encoding: 'utf8',
    });
    assert.equal(retired.status, 2);
    assert.equal(fs.existsSync(path.join(home, '.claude', 'model-gateway', 'wiring.json')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('SessionStart nudges hand off gateway actions to the runnable skill', () => {
  const commandsSource = fs.readFileSync(COMMANDS, 'utf8');
  const runtimeSource = fs.readFileSync(RUNTIME, 'utf8');
  assert.match(commandsSource, /Run \/model-gateway:model-gateway, then use its env --write-project command/);
  assert.match(fs.readFileSync(path.join(path.dirname(COMMANDS), 'request-worker.js'), 'utf8'), /codexReadinessMessage\(state, undefined, upstreamBlocked \|\| upstreamUnavailable\)/);
  assert.match(runtimeSource, /claude-code-proxy is missing[\s\S]*No Anthropic fallback was used\./);
  assert.doesNotMatch(commandsSource, /(?:Run|run):? env --/);
});

test('claude-* passthrough is byte-identical and never subjected to Codex window/error rewriting', async (t) => {
  // The Anthropic path returns a context-overflow-shaped 400. A claude model must
  // see it UNCHANGED (no 413 normalization, no 'prompt is too long' rewrite) and
  // the body forwarded upstream must be the exact bytes the client sent (prompt
  // caching keys on them).
  const overflowBody = JSON.stringify({ error: { message: 'input exceeds the context window of this model' } });
  let forwardedRaw;
  const anthropic = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      forwardedRaw = Buffer.concat(chunks).toString();
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(overflowBody);
    });
  });
  const anthropicPort = await listen(anthropic);
  t.after(() => anthropic.close());

  const shimProbe = http.createServer();
  const shimPort = await listen(shimProbe);
  await new Promise((resolve) => shimProbe.close(resolve));
  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: String(shimPort),
      CODEX_GATEWAY_PROXY_PORT: '0',
      CODEX_GATEWAY_ANTHROPIC_UPSTREAM: `http://127.0.0.1:${anthropicPort}`,
      CODEX_GATEWAY_REQUEST_LOG: '0',
    },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  await waitForShim(shimPort);

  const sent = JSON.stringify({
    model: 'claude-opus-4-8[1m]',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'huge history' }],
  });
  const response = await request(shimPort, 'POST', '/v1/messages', sent);
  // forwarded bytes untouched (including the [1m] suffix on a real Claude model)
  assert.equal(forwardedRaw, sent);
  // upstream error passed through verbatim: not rewritten to 413 request_too_large
  // and not rewritten to the old 400 'prompt is too long'
  assert.equal(response.status, 400);
  assert.equal(response.body, overflowBody);
});

test('count_tokens for a Codex model still routes to the proxy', async (t) => {
  let countTokensPath;
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }] }));
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      countTokensPath = req.url;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: 42 }));
    });
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());

  const shimProbe = http.createServer();
  const shimPort = await listen(shimProbe);
  await new Promise((resolve) => shimProbe.close(resolve));
  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: { ...process.env, CODEX_GATEWAY_PORT: String(shimPort), CODEX_GATEWAY_PROXY_PORT: String(proxyPort), CODEX_GATEWAY_REQUEST_LOG: '0' },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  await waitForShim(shimPort);

  const response = await request(shimPort, 'POST', '/v1/messages/count_tokens', JSON.stringify({
    model: 'claude-gpt-5.6-sol',
    messages: [{ role: 'user', content: 'count me' }],
  }));
  assert.equal(response.status, 200);
  assert.equal(countTokensPath, '/v1/messages/count_tokens');
  assert.equal(JSON.parse(response.body).input_tokens, 42);
});

test('Codex SSE sends heartbeat comments while upstream is silent', async (t) => {
  const firstEvent = 'event: message\ndata: {"type":"message_start"}\n\n';
  const secondEvent = 'event: message\ndata: {"type":"message_stop"}\n\n';
  const proxy = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('{"ok":true}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-terra' }] }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(firstEvent);
    setTimeout(() => res.end(secondEvent), 75);
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());

  const shimProbe = http.createServer();
  const shimPort = await listen(shimProbe);
  await new Promise((resolve) => shimProbe.close(resolve));
  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: String(shimPort),
      CODEX_GATEWAY_PROXY_PORT: String(proxyPort),
      CODEX_GATEWAY_REQUEST_LOG: '0',
      CODEX_GATEWAY_SSE_HEARTBEAT_S: '0.02',
    },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  await waitForShim(shimPort);

  const response = await requestStream(shimPort, JSON.stringify({
    model: 'claude-gpt-5.6-terra',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'stream' }],
  }));
  assert.equal(response.status, 200);
  assert.equal(response.body.replace(/: ping\n\n/g, ''), firstEvent + secondEvent);
  assert.match(response.body, /: ping\n\n/);
});

test('proxy version floor uses a numeric semver compare, not a string compare', () => {
  const gw = require(CLI);
  assert.equal(gw.MIN_PROXY_VERSION, '0.1.14');
  const floor = gw.parseSemver(gw.MIN_PROXY_VERSION);
  // string compare would read '0.1.9' as >= '0.1.14'; numeric must read it as older
  assert.equal(gw.semverLt(gw.parseSemver('0.1.9'), floor), true);
  assert.equal(gw.semverLt(gw.parseSemver('0.1.13'), floor), true);
  assert.equal(gw.semverLt(gw.parseSemver('0.1.14'), floor), false);
  assert.equal(gw.semverLt(gw.parseSemver('0.1.15'), floor), false);
  assert.equal(gw.semverLt(gw.parseSemver('v0.2.0'), floor), false);
  assert.equal(gw.parseSemver('not a version'), null);
});
