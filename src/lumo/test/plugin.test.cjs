const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/plugin/index.js'), 'utf8');
const URL = 'https://lumo-api.proton.me/v1/chat/completions';

// A fake Lumo API: records requests and answers with `reply(call)` or a default completion.
function lumo(reply) {
  const calls = [];
  const fetch = async (url, options = {}) => {
    const call = { url, method: options.method || 'GET', headers: options.headers || {}, body: options.body ? JSON.parse(options.body) : null };
    calls.push(call);
    const [status, body] = (reply && reply(call)) || [200, { choices: [{ message: { role: 'assistant', content: '  Paris.  ' } }] }];
    return { ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
  };
  return { calls, fetch };
}

function load(fetch, stored = {}) {
  const secure = new Map(Object.entries(stored.secure || { lumo_api_key: 'test-key' }));
  const local = new Map(Object.entries(stored.local || {}));
  const handlers = {};
  const refreshed = [];
  const context = {
    console: { log() {}, error() {} },
    Intl, Date, JSON,
    ...(stored.timers ? { setTimeout, clearTimeout, AbortController } : {}),
    localStorage: { getItem: (k) => (local.has(k) ? local.get(k) : null), setItem: (k, v) => local.set(k, String(v)), removeItem: (k) => local.delete(k) },
    fetch,
    Pebble: {
      secureStorage: { getItem: async (k) => (secure.has(k) ? secure.get(k) : null), setItem: async (k, v) => secure.set(k, v), removeItem: async (k) => secure.delete(k) },
      permissions: { query: async () => stored.permission || 'granted' },
      registerSourceHandler: (h) => (handlers.source = h),
      registerActionHandler: (h) => (handlers.action = h),
      registerConfigHandler: (h) => (handlers.config = h),
      refreshSources: (list) => refreshed.push(list),
    },
  };
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  return { handlers, secure, local, refreshed };
}

async function act(handlers, args, action = 'send_to_agent') {
  const out = {};
  await handlers.action({ action, args }, { ok: (v) => (out.ok = v), error: (code, message) => (out.error = { code, message }) });
  return out;
}

async function configure(handlers, message) {
  let out;
  await handlers.config(message, (v) => (out = v));
  return out;
}

async function source(handlers, request) {
  const out = {};
  await handlers.source(request, { data: (v) => (out.data = v), error: (code, message) => (out.error = { code, message }) });
  return out;
}

test('send_to_agent asks Lumo with the key and returns its trimmed answer', async () => {
  const api = lumo();
  const { handlers } = load(api.fetch);
  const out = await act(handlers, { message: ' What is the capital of France? ' });
  assert.strictEqual(out.error, undefined);
  assert.strictEqual(out.ok.text, 'Paris.');
  assert.strictEqual(api.calls.length, 1);
  const call = api.calls[0];
  assert.strictEqual(call.url, URL);
  assert.strictEqual(call.method, 'POST');
  assert.strictEqual(call.headers.Authorization, 'Bearer test-key');
  assert.strictEqual(call.body.model, 'lumo-lite');
  assert.strictEqual(call.body.messages[0].role, 'system');
  assert.match(call.body.messages[0].content, /plain text/);
  assert.deepStrictEqual(call.body.messages.at(-1), { role: 'user', content: 'What is the capital of France?' });
});

test('without a key it asks the user to add one and makes no request', async () => {
  const api = lumo();
  const { handlers } = load(api.fetch, { secure: {} });
  const out = await act(handlers, { message: 'hi' });
  assert.strictEqual(out.error.code, 'AUTH_REQUIRED');
  assert.strictEqual(api.calls.length, 0);
});

test('follow-ups include recent exchanges; "new" starts fresh', async () => {
  const api = lumo();
  const { handlers } = load(api.fetch);
  await act(handlers, { message: 'First question' });
  await act(handlers, { message: 'Second question' });
  const second = api.calls[1].body.messages.map((m) => m.role + ':' + m.content).slice(1);
  assert.deepStrictEqual(second, ['user:First question', 'assistant:Paris.', 'user:Second question']);
  await act(handlers, { message: 'Third', chat_id: 'new' });
  assert.strictEqual(api.calls[2].body.messages.length, 2);
});

test('memory off sends no history', async () => {
  const api = lumo();
  const { handlers } = load(api.fetch, { local: { 'lumo.config.v1': JSON.stringify({ model: 'lumo-max', memory: false }) } });
  await act(handlers, { message: 'One' });
  await act(handlers, { message: 'Two' });
  assert.strictEqual(api.calls[1].body.messages.length, 2);
  assert.strictEqual(api.calls[1].body.model, 'lumo-max');
});

test('old history expires', async () => {
  const api = lumo();
  const old = { at: Date.now() - 11 * 60 * 1000, messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }] };
  const { handlers } = load(api.fetch, { local: { 'lumo.history.v1': JSON.stringify(old) } });
  await act(handlers, { message: 'Hello' });
  assert.strictEqual(api.calls[0].body.messages.length, 2);
});

test('custom instructions are added to the system prompt', async () => {
  const api = lumo();
  const { handlers } = load(api.fetch, { local: { 'lumo.config.v1': JSON.stringify({ instructions: 'Use metric units.' }) } });
  await act(handlers, { message: 'How tall is Everest?' });
  assert.match(api.calls[0].body.messages[0].content, /Use metric units\./);
});

test('HTTP errors map to clear codes without leaking the key', async () => {
  const cases = [
    [401, 'AUTH_REQUIRED'],
    [402, 'PLUGIN_UNAVAILABLE'],
    [429, 'RATE_LIMITED'],
    [400, 'INVALID_REQUEST'],
    [503, 'PLUGIN_UNAVAILABLE'],
  ];
  for (const [status, code] of cases) {
    const api = lumo(() => [status, { error: { message: 'bad thing with sk-' + 'a'.repeat(40) } }]);
    const { handlers } = load(api.fetch);
    const out = await act(handlers, { message: 'hi' });
    assert.strictEqual(out.error.code, code, 'HTTP ' + status);
    assert.ok(!out.error.message.includes('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), 'no secrets for HTTP ' + status);
  }
});

test('a blocked domain is reported as a permission problem', async () => {
  const fetch = async () => { throw new Error('network down'); };
  const { handlers } = load(fetch, { permission: 'denied' });
  const out = await act(handlers, { message: 'hi' });
  assert.strictEqual(out.error.code, 'PERMISSION_DENIED');
  assert.match(out.error.message, /lumo-api\.proton\.me/);
});

test('NotAllowedError from the host is a permission problem', async () => {
  const fetch = async () => { const e = new Error('fetch not allowed: https://lumo-api.proton.me/v1'); e.name = 'NotAllowedError'; throw e; };
  const { handlers } = load(fetch);
  const out = await act(handlers, { message: 'hi' });
  assert.strictEqual(out.error.code, 'PERMISSION_DENIED');
});

test('an empty or unreadable answer is an error, and long answers are capped', async () => {
  let api = lumo(() => [200, { choices: [{ message: { content: '' } }] }]);
  let out = await act(load(api.fetch).handlers, { message: 'hi' });
  assert.strictEqual(out.error.code, 'PLUGIN_UNAVAILABLE');
  api = lumo(() => [200, 'not json']);
  out = await act(load(api.fetch).handlers, { message: 'hi' });
  assert.strictEqual(out.error.code, 'PLUGIN_UNAVAILABLE');
  api = lumo(() => [200, { choices: [{ message: { content: 'x'.repeat(5000) } }] }]);
  out = await act(load(api.fetch).handlers, { message: 'hi' });
  assert.strictEqual(out.ok.text.length, 4000);
});

test('bad arguments are refused before any request', async () => {
  const api = lumo();
  const { handlers } = load(api.fetch);
  assert.strictEqual((await act(handlers, { message: '   ' })).error.code, 'INVALID_ARGS');
  assert.strictEqual((await act(handlers, { message: 'x'.repeat(8001) })).error.code, 'INVALID_ARGS');
  assert.strictEqual((await act(handlers, { message: 'hi', chat_id: 5 })).error.code, 'INVALID_ARGS');
  assert.strictEqual((await act(handlers, { message: 'hi' }, 'other')).error.code, 'INVALID_ARGS');
  assert.strictEqual(api.calls.length, 0);
});

test('settings: save tests the key before storing it, then reports connected', async () => {
  const api = lumo(() => [200, { choices: [{ message: { content: 'OK' } }] }]);
  const { handlers, secure, refreshed } = load(api.fetch, { secure: {} });
  const result = await configure(handlers, { type: 'save', apiKey: ' Bearer new-key ', model: 'lumo-max', instructions: 'Be brief', memory: true });
  assert.strictEqual(result.configured, true);
  assert.strictEqual(result.model, 'lumo-max');
  assert.strictEqual(result.checked, 'OK');
  assert.strictEqual(secure.get('lumo_api_key'), 'new-key');
  assert.strictEqual(api.calls[0].headers.Authorization, 'Bearer new-key');
  assert.strictEqual(api.calls[0].body.model, 'lumo-max');
  assert.deepStrictEqual([...refreshed.at(-1)], ['agent/configured']);
});

test('settings: a rejected key is not stored', async () => {
  const api = lumo(() => [401, { error: { message: 'invalid key' } }]);
  const { handlers, secure } = load(api.fetch, { secure: {} });
  const result = await configure(handlers, { type: 'save', apiKey: 'wrong', model: 'lumo-lite' });
  assert.match(result.error, /didn't accept the API key/);
  assert.strictEqual(secure.has('lumo_api_key'), false);
});

test('settings: bad model IDs are refused; disconnect removes the key', async () => {
  const api = lumo();
  const { handlers, secure } = load(api.fetch);
  assert.match((await configure(handlers, { type: 'save', model: 'bad model!' })).error, /model ID/);
  assert.strictEqual(api.calls.length, 0);
  const after = await configure(handlers, { type: 'disconnect' });
  assert.strictEqual(after.configured, false);
  assert.strictEqual(secure.has('lumo_api_key'), false);
});

test('agent/configured reflects whether a key is saved', async () => {
  const api = lumo();
  let out = await source(load(api.fetch).handlers, { category: 'agent', item: 'configured' });
  assert.strictEqual(out.data.instances[0].properties.configured.boolean.value, true);
  assert.strictEqual(out.data.instances[0].properties.name.shortText.text, 'Lumo');
  out = await source(load(api.fetch, { secure: {} }).handlers, { category: 'agent', item: 'configured' });
  assert.strictEqual(out.data.instances[0].properties.configured.boolean.value, false);
  out = await source(load(api.fetch).handlers, { category: 'agent', item: 'chats' });
  assert.strictEqual(out.error.code, 'INVALID_ARGS');
});

test('with timers, a slow answer is cut off with a clear timeout message', async () => {
  let signal;
  const fetch = async (url, options) => {
    signal = options.signal;
    const e = new Error('aborted'); e.name = 'AbortError'; throw e;
  };
  const { handlers } = load(fetch, { timers: true });
  const out = await act(handlers, { message: 'hi' });
  assert.ok(signal, 'request carries an abort signal');
  assert.strictEqual(out.error.code, 'TIMEOUT');
  assert.match(out.error.message, /Lumo Lite/);
});
