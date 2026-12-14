// Lumo plugin for Pebble / Index 01.
//
// An Index agent destination: the app calls `send_to_agent({ message, chat_id? })` with a voice
// note's transcript, this plugin sends it to Proton's Lumo API (OpenAI-compatible chat completions)
// with the user's own API key, and returns Lumo's answer as the action's text, which the app shows
// as the recording's result.
//
// The API key lives in Pebble.secureStorage (encrypted by the phone's keystore, private to this
// plugin). Settings and the short conversation memory live in localStorage.

var API_ROOT = 'https://lumo-api.proton.me/v1';
var API_HOST = 'lumo-api.proton.me';
var KEY_KEY = 'lumo_api_key';
var CONFIG_KEY = 'lumo.config.v1';
var HISTORY_KEY = 'lumo.history.v1';
var BLOCKED_KEY = 'lumo.blocked.v1';
var REFRESHED = ['agent/configured'];

var DEFAULT_MODEL = 'lumo-lite';
var MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
var MAX_MESSAGE = 8000;
var MAX_INSTRUCTIONS = 2000;
var MAX_ANSWER = 4000;
// Conversation memory: the last few exchanges, forgotten after a quiet spell.
var MEMORY_MESSAGES = 6;
var MEMORY_TTL_MS = 10 * 60 * 1000;
// The host gives an action 20 s. Where the runtime has timers, give up a little earlier so the
// user gets a clear message instead of a generic timeout.
var REQUEST_BUDGET_MS = 18500;

var DEFAULT_INSTRUCTIONS =
  'You are Lumo, answering a voice note the user spoke into a Pebble Index ring. ' +
  'The message is a speech-to-text transcript, so it may contain transcription mistakes: ' +
  'read it for what the user most likely meant. Your answer is shown on a phone or a small ' +
  'watch screen, so reply in plain text with no Markdown, tables or links, in at most three ' +
  'short sentences unless the user asks for more detail. Reply in the language the user spoke.';

class PluginError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------
// Storage

function readJson(key, fallback) {
  try {
    var raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) {
    return fallback;
  }
}

function writeJson(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function config() {
  var stored = readJson(CONFIG_KEY, {}) || {};
  return {
    model: typeof stored.model === 'string' && MODEL_ID.test(stored.model) ? stored.model : DEFAULT_MODEL,
    instructions: typeof stored.instructions === 'string' ? stored.instructions : '',
    memory: stored.memory !== false,
  };
}

async function apiKey() {
  var value = await Pebble.secureStorage.getItem(KEY_KEY);
  return typeof value === 'string' && value ? value : null;
}

function cleanKey(value) {
  if (typeof value !== 'string') return null;
  var key = value.trim().replace(/^Bearer\s+/i, '');
  if (!key) return null;
  if (key.length > 512 || /[\s\u0000-\u001f\u007f]/.test(key)) {
    throw new PluginError('INVALID_ARGS', 'That doesn\'t look like a Lumo API key. Copy the whole key and paste it again.');
  }
  return key;
}

// ---------------------------------------------------------------------------------------------
// Conversation memory

function recentHistory(now) {
  var history = readJson(HISTORY_KEY, null);
  if (!history || !Array.isArray(history.messages) || typeof history.at !== 'number') return [];
  if (now - history.at > MEMORY_TTL_MS) return [];
  return history.messages.filter(function (m) {
    return m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string';
  }).slice(-MEMORY_MESSAGES);
}

function remember(previous, question, answer, now) {
  var messages = previous.concat([
    { role: 'user', content: question },
    { role: 'assistant', content: answer },
  ]).slice(-MEMORY_MESSAGES);
  try {
    writeJson(HISTORY_KEY, { at: now, messages: messages });
  } catch (e) {}
}

function forget() {
  try {
    localStorage.removeItem(HISTORY_KEY);
  } catch (e) {}
}

// ---------------------------------------------------------------------------------------------
// Network permission checks (a blocked domain fails like a dead network on older apps)

async function blockedHost() {
  var permissions = typeof Pebble !== 'undefined' && Pebble.permissions;
  if (permissions) {
    return (await permissions.query('Internet/' + API_HOST)) !== 'granted' ? { host: API_HOST, sure: true } : null;
  }
  try {
    await fetch('https://' + API_HOST + '/');
    return null;
  } catch (e) {
    return { host: API_HOST, sure: false };
  }
}

async function checkReach() {
  var blocked = await blockedHost();
  try {
    if (blocked) writeJson(BLOCKED_KEY, blocked);
    else localStorage.removeItem(BLOCKED_KEY);
  } catch (e) {}
  return blocked;
}

function blockedMessage(blocked) {
  return 'Lumo doesn\'t have permission to connect to ' + blocked.host + '. Turn on "Connect to ' + blocked.host +
    '" in the Lumo plugin\'s Permissions' + (blocked.sure ? '.' : ', or check your internet connection.');
}

function isNotAllowed(error) {
  return !!error && error.name === 'NotAllowedError';
}

// ---------------------------------------------------------------------------------------------
// Lumo API

// Short, single-line, with anything key- or URL-like removed, so it is safe to show and log.
function safeText(text, max) {
  return String(text || '')
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/[A-Za-z0-9_+/=-]{32,}/g, '<redacted>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max || 160);
}

function apiErrorMessage(body) {
  try {
    var parsed = JSON.parse(body);
    var error = parsed && parsed.error;
    var message = typeof error === 'string' ? error : error && error.message;
    if (typeof message !== 'string') message = parsed && parsed.message;
    return typeof message === 'string' ? safeText(message) : '';
  } catch (e) {
    return '';
  }
}

function httpError(status, body) {
  var detail = apiErrorMessage(body);
  if (status === 401 || status === 403) {
    return new PluginError('AUTH_REQUIRED', 'Lumo didn\'t accept the API key. Check it in the Lumo plugin\'s settings, or create a new one in Lumo under API.');
  }
  if (status === 402) {
    return new PluginError('PLUGIN_UNAVAILABLE', 'Your Lumo API balance is empty. Add credits in Lumo under API → Manage balance.' + (detail ? ' (' + detail + ')' : ''));
  }
  if (status === 429) {
    return new PluginError('RATE_LIMITED', 'Lumo is limiting requests right now. Try again in a moment.');
  }
  if (status === 400 || status === 404 || status === 422) {
    return new PluginError('INVALID_REQUEST', 'Lumo couldn\'t handle the request' + (detail ? ': ' + detail : '.') + ' Check the model in the Lumo plugin\'s settings.');
  }
  return new PluginError('PLUGIN_UNAVAILABLE', 'Lumo is unavailable right now (HTTP ' + status + '). Try again shortly.');
}

function answerText(body) {
  var parsed;
  try {
    parsed = JSON.parse(body);
  } catch (e) {
    throw new PluginError('PLUGIN_UNAVAILABLE', 'Lumo sent a response the plugin couldn\'t read.');
  }
  var choice = parsed && Array.isArray(parsed.choices) ? parsed.choices[0] : null;
  var content = choice && choice.message ? choice.message.content : null;
  // Some OpenAI-compatible servers send content as an array of parts.
  if (Array.isArray(content)) {
    content = content.map(function (part) { return part && typeof part.text === 'string' ? part.text : ''; }).join('');
  }
  if (typeof content !== 'string' || !content.trim()) {
    throw new PluginError('PLUGIN_UNAVAILABLE', 'Lumo returned an empty answer. Try asking again.');
  }
  var text = content.trim();
  return text.length > MAX_ANSWER ? text.slice(0, MAX_ANSWER - 1).trimEnd() + '…' : text;
}

// Aborts at the budget where the runtime has timers; otherwise the host's own limit applies.
function deadlineSignal() {
  if (typeof AbortController !== 'function' || typeof setTimeout !== 'function') return { signal: undefined, done: function () {} };
  var controller = new AbortController();
  var timer = setTimeout(function () { controller.abort(); }, REQUEST_BUDGET_MS);
  return { signal: controller.signal, done: function () { if (typeof clearTimeout === 'function') clearTimeout(timer); } };
}

async function chat(key, model, messages) {
  var deadline = deadlineSignal();
  var response, body;
  try {
    var options = {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model, messages: messages }),
    };
    if (deadline.signal) options.signal = deadline.signal;
    response = await fetch(API_ROOT + '/chat/completions', options);
    body = await response.text();
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new PluginError('TIMEOUT', 'Lumo took too long to answer. Try a shorter question, or choose Lumo Lite in settings.');
    }
    if (isNotAllowed(error)) {
      throw new PluginError('PERMISSION_DENIED', blockedMessage({ host: API_HOST, sure: true }));
    }
    var unreachable = new PluginError('PLUGIN_UNAVAILABLE', 'Could not reach Lumo. Check your internet connection and try again.');
    unreachable.network = true;
    throw unreachable;
  } finally {
    deadline.done();
  }
  if (!response.ok) throw httpError(response.status, body);
  return answerText(body);
}

function localTimeLine(now) {
  try {
    var zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    var text = new Date(now).toLocaleString('en-US', {
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: zone,
    });
    return 'The user\'s local date and time is ' + text + (zone ? ' (' + zone + ')' : '') + '.';
  } catch (e) {
    return 'The current time is ' + new Date(now).toISOString() + '.';
  }
}

function systemPrompt(settings, now) {
  var custom = settings.instructions.trim();
  return DEFAULT_INSTRUCTIONS + (custom ? '\n\nThe user\'s own instructions:\n' + custom : '') + '\n\n' + localTimeLine(now);
}

// ---------------------------------------------------------------------------------------------
// Action: send_to_agent

async function ask(args) {
  var message = args && args.message;
  if (typeof message !== 'string' || !message.trim() || message.length > MAX_MESSAGE) {
    throw new PluginError('INVALID_ARGS', 'Give Lumo a message between 1 and ' + MAX_MESSAGE + ' characters.');
  }
  var chatId = args.chat_id;
  if (chatId !== undefined && chatId !== null && typeof chatId !== 'string') {
    throw new PluginError('INVALID_ARGS', 'chat_id must be "new" or left out.');
  }
  var key = await apiKey();
  if (!key) throw new PluginError('AUTH_REQUIRED', 'Add your Lumo API key in the Lumo plugin\'s settings.');

  var settings = config();
  var now = Date.now();
  var fresh = typeof chatId === 'string' && chatId.trim().toLowerCase() === 'new';
  var previous = settings.memory && !fresh ? recentHistory(now) : [];
  var question = message.trim();
  var messages = [{ role: 'system', content: systemPrompt(settings, now) }]
    .concat(previous)
    .concat([{ role: 'user', content: question }]);

  console.log('Lumo ask: ' + question.length + ' chars, model ' + settings.model + ', ' + previous.length + ' remembered messages');
  var answer = await chat(key, settings.model, messages);
  console.log('Lumo ask: answered after ' + (Date.now() - now) + ' ms, ' + answer.length + ' chars');

  if (settings.memory) remember(previous, question, answer, Date.now());
  else forget();
  return { text: answer };
}

// ---------------------------------------------------------------------------------------------
// Settings page

async function status() {
  var key = await apiKey();
  var settings = config();
  return {
    configured: !!key,
    model: settings.model,
    instructions: settings.instructions,
    memory: settings.memory,
    defaultModel: DEFAULT_MODEL,
  };
}

async function save(message) {
  var typed = cleanKey(message.apiKey);
  var key = typed || await apiKey();
  if (!key) throw new PluginError('AUTH_REQUIRED', 'Paste your Lumo API key first.');

  var model = typeof message.model === 'string' ? message.model.trim() : DEFAULT_MODEL;
  if (!MODEL_ID.test(model)) throw new PluginError('INVALID_ARGS', 'Enter a model ID such as lumo-lite.');
  var instructions = typeof message.instructions === 'string' ? message.instructions.trim() : '';
  if (instructions.length > MAX_INSTRUCTIONS) {
    throw new PluginError('INVALID_ARGS', 'Keep your instructions under ' + MAX_INSTRUCTIONS + ' characters.');
  }

  // A tiny real request checks the key, the balance and the model together before anything is saved.
  var reply = await chat(key, model, [{ role: 'user', content: 'Reply with only the word OK.' }]);

  if (typed) await Pebble.secureStorage.setItem(KEY_KEY, typed);
  var previous = config();
  writeJson(CONFIG_KEY, { model: model, instructions: instructions, memory: message.memory !== false });
  if (previous.model !== model || message.memory === false) forget();
  Pebble.refreshSources(REFRESHED);
  var result = await status();
  result.checked = safeText(reply, 40);
  return result;
}

async function handleConfig(message) {
  switch (message && message.type) {
    case 'status':
      return status();
    case 'save':
      return save(message);
    case 'forget':
      forget();
      return status();
    case 'disconnect':
      await Pebble.secureStorage.removeItem(KEY_KEY);
      forget();
      Pebble.refreshSources(REFRESHED);
      return status();
    default:
      throw new PluginError('INVALID_ARGS', 'Unknown settings request.');
  }
}

// ---------------------------------------------------------------------------------------------
// Host wiring

async function friendly(error) {
  if (error instanceof PluginError) {
    if (!error.network) return { code: error.code, message: error.message };
    // A request that failed outright may be a domain the user hasn't allowed.
    var blocked = null;
    try { blocked = await checkReach(); } catch (e) {}
    return blocked ? { code: 'PERMISSION_DENIED', message: blockedMessage(blocked) } : { code: error.code, message: error.message };
  }
  return { code: 'UNKNOWN', message: 'Something went wrong talking to Lumo. Try again.' };
}

Pebble.registerActionHandler(async function (request, respond) {
  try {
    if (!request || request.action !== 'send_to_agent') throw new PluginError('INVALID_ARGS', 'Unknown action.');
    respond.ok(await ask(request.args));
  } catch (error) {
    var safe = await friendly(error);
    console.error('Lumo ' + (request && request.action) + ' failed: ' + safe.code);
    respond.error(safe.code, safe.message);
  }
});

Pebble.registerSourceHandler(async function (request, respond) {
  try {
    if (!request || request.category !== 'agent' || request.item !== 'configured') {
      throw new PluginError('INVALID_ARGS', 'Unsupported Lumo source.');
    }
    var ready = !!(await apiKey());
    respond.data({
      validUntilMs: Date.now() + 60000,
      instances: [{
        instanceId: 'lumo',
        properties: {
          name: { shortText: { text: 'Lumo' } },
          configured: {
            boolean: { value: ready },
            shortText: { text: ready ? 'Connected (' + config().model + ')' : 'Add your API key in settings' },
          },
        },
      }],
    });
  } catch (error) {
    var safe = await friendly(error);
    respond.error(safe.code, safe.message);
  }
});

Pebble.registerConfigHandler(async function (message, respond) {
  if (message && message.type === 'reach') {
    respond({ blocked: await checkReach().catch(function () { return null; }) });
    return;
  }
  try {
    respond(await handleConfig(message));
  } catch (error) {
    var safe = await friendly(error);
    console.error('Lumo settings ' + (message && message.type) + ' failed: ' + safe.code);
    respond({ error: safe.message });
  }
});
