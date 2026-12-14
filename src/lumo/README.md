# Lumo plugin for Pebble / Index 01

Sends your Index 01 voice notes to **Lumo**, Proton's private AI assistant, using your own Lumo API
key, and shows Lumo's answer in the Pebble app. Unofficial: not made or endorsed by Proton or Core
Devices.

It is an Index **agent destination**, built the same way as Core Devices' own ChatGPT, Claude and
Grok Bot plugins: it declares a `send_to_agent` action and an `agent/configured` source, so the
Pebble app offers it wherever it offers those agents.

## What you need

- The Pebble app with plugins (version 2.0.0 or later, or Settings → Plugins turned on in 1.16–1.18).
- A Proton plan with Lumo API access (Lumo Ultra, a Lumo business plan or Proton Visionary) and API
  credits.
- A Lumo API key: in Lumo on the web or desktop, open **API → Manage keys** and create one. Lumo
  shows it only once.

## Install

1. Build `build/lumo.pbw` with either:
   - `python3 scripts/pack.py` (no SDK needed), or
   - `pebble build` (Pebble SDK 4.44+ / pebble-tool 5.1.0+).
2. Copy `lumo.pbw` to your Android phone and open it in the Pebble app (**Apps → Sideload App**), or
   run `pebble install --phone <phone-ip>` with the Developer Connection on.
3. Open the Lumo plugin, allow **Connect to lumo-api.proton.me** under Permissions, then open its
   settings: paste your key, pick a model and tap **Save & test**. The key is checked with a
   one-word request before it is saved.
4. In the app's Index settings, set a recording gesture (hold, or click-then-hold) to send to
   **Lumo**. Speak; the transcript goes to Lumo and its answer is stored with the recording.

The Index agent can also call Lumo as a tool ("ask Lumo …") if you allow the plugin's actions for
the agent.

## Settings

- **Model**: `lumo-lite` (default, fastest), `lumo-max`, or any other model ID. Proton's docs only
  show `lumo-lite` by name; `lumo-max` follows Proton's "Lumo Max" naming, and **Save & test**
  tells you straight away if an ID isn't accepted.
- **Your instructions**: added to the built-in prompt, which asks for short plain-text answers
  suited to a phone or watch, and tells Lumo the text is a speech transcript.
- **Remember the conversation**: follow-ups include your last three exchanges, for 10 minutes.
  Saying "start a new conversation" (`chat_id: "new"`) or **Forget conversation** clears it.

## Limits and privacy

- The Pebble app gives each plugin action **20 seconds**. Long answers or Lumo Max can run out of
  time; the plugin then reports an error and nothing is lost but the answer.
- Your transcript leaves the phone: it goes to Proton's Lumo API over HTTPS, not to Core Devices.
  The plugin only contacts `lumo-api.proton.me`.
- The API key is stored with `Pebble.secureStorage` (encrypted by the phone's keystore, private to
  this plugin) and is never put in results, errors or logs. Recent exchanges for conversation
  memory are kept in the plugin's `localStorage` on the phone.
- Proton's own docs advise against putting API keys in client-side code. That's aimed at apps that
  ship a developer's key to other people; here each user enters their own key on their own phone.

## Develop

```sh
npm test            # node --test, no dependencies
python3 scripts/pack.py
```

Files: `src/plugin/index.js` (the plugin), `src/config.html` (settings page), `package.json` (the
manifest, under `pebble`). API reference: <https://proton.me/support/lumo-api-get-started>; plugin
guide: <https://developer.repebble.com/guides/plugins/preview/>.
