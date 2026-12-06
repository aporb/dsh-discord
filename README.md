# DSH Discord

A Discord bridge for **DeepSeek Harness 0.2.2 desktop**: mention the bot, pick any DSH
conversation (or start a new one), and follow it live in a Discord thread. The thread's name
tracks the conversation title, and messages typed in the thread go back to the same conversation.

> **Fork.** This project is a fork of
> [addozhang/dsh-discord](https://github.com/addozhang/dsh-discord) (MIT), a mature Discord
> adapter for DeepSeek Harness. This fork targets the DSH **0.2.2-rc.1** desktop host and a
> single-user workflow, and adds conversation picking, attach-to-existing, thread-title sync, a
> one-time token import, live-delta rendering for that host, voice-note transcription, read-aloud
> replies (opt-in engines), an advisory single-orchestrator guardrail, and `present()` file
> delivery. It is not affiliated with addozhang, DeepSeek, or Discord.

The headline difference is the workflow: upstream always creates a new conversation from a
mention and resumes old ones through a slash command. Here a mention can pick any recent
conversation in a workspace, follow it in the thread, and keep its Discord thread name in sync.

## Verified vs inherited

This fork separates what it has personally verified from what it inherited. "Verified" means it
was exercised on a real Discord guild against a 0.2.2-rc.1 host; "inherited" means the upstream
adapter implements it and its upstream tests cover it, but this fork has not re-verified it here.

| Behavior | State |
|---|---|
| Conversation picker: mention → workspace → recent conversations or **New conversation** | **verified here** |
| Attach to an existing conversation, backfill recent turns (~20), follow live | **verified here** |
| Bound-channel mention follows the workspace's newest conversation | **verified here** |
| Thread title follows the conversation title; attach renames the thread immediately | **verified here** |
| Live answer deltas on 0.2.2-rc.1 (`assistant-stream` bridge) | **verified here** |
| A failed turn posts one visible system line | **verified here** |
| One-time bot-token import and guild/member allowlist seeding | **verified here** |
| Nine slash commands registered; gateway READY; category and control channel provisioned | **verified here** |
| Settings card registers as a `settings.section` page (title **DSH Discord**) | **verified here** |
| Voice-note transcription (default on): an inbound thread voice note becomes the prompt | implemented + unit/integration-tested; live real-voice-note check **PENDING** (not live-verified) |
| `present()` file delivery (default on): a turn's presented files attach to the thread | implemented + unit/integration-tested; live default-on attachment check **PASSED** |
| Read-aloud button (`tts`, default off): one silent audio attachment per answer, at most once | implemented + unit/integration-tested; live playback and voice-substitution checks **PENDING** (not live-verified) |
| Approval buttons, question selects/modals, `/steer`, `/stop`, `/queue`, `/model`, `/permission` | inherited (upstream tests; not re-verified here) |
| Image and text-file attachments; restart catch-up; persistent bindings | inherited (upstream tests; not re-verified here) |
| Multi-user conversation sharing | not supported (design position) |

The evidence behind the **verified here** rows, with generic IDs and message contents, is in
[`docs/verification.md`](docs/verification.md).

## Requirements

- **DeepSeek Harness desktop 0.2.2-rc.1.** The package's dependency matrix is pinned to that host
  line. A different host line needs a matching matrix and a rebuild.
- **Node.js `^22.19.0 || >=24`** for building.
- **A Discord application with a bot user** and the **MESSAGE CONTENT** privileged intent enabled
  (Developer Portal → your application → Bot → Privileged Gateway Intents).
- **A bot invite** with: View Channels, Manage Channels (the adapter provisions its category and
  home channel), Send Messages, Create Public Threads, Send Messages in Threads, Attach Files,
  Read Message History.

## Build

```sh
pnpm install
pnpm typecheck
pnpm lint
pnpm test
pnpm build        # lib/ plus the browser card bundle
pnpm pack --pack-destination /tmp
```

`pnpm build` is required before installing: the package ships `lib/`, and a fresh checkout has no
`lib/` directory.

## Install

**Primary: plugin manager, from a DSH session.** Build first, then call the `plugin_manager` tool
with `action: "install_bundle"` and `target` set to this checkout (an absolute directory path) or
to a packed `file:` tarball. The plugin manager installs the bundle into the running profile and
registers its patch row.

**Alternative: CLI install, with the host stopped.** The running host holds the profile lock.

```sh
pnpm pack --pack-destination /tmp
dsh plugin --profile <profile> add file:/tmp/aporb-dsh-discord-0.2.2.tgz
```

Restart the DeepSeek Harness desktop App after installing or replacing the plugin. The host reads
the plugin tree, credentials, and package metadata at start.

## First run

1. Restart the App, then open **Settings → DSH Discord**.
2. **Token.** On first start the adapter tries a one-time import of `DISCORD_BOT_TOKEN` from a
   legacy bot env file. The default path is `~/.hermes/.env`; set
   `DSH_DISCORD_BOOTSTRAP_ENV=/path/to/env` before booting to point at a different file. The value
   is written to the DSH credential service as `DSH_DISCORD_BOT_TOKEN` and never to settings or
   logs. If the import does not happen, paste the token in the card and press **Connect**.
3. **Allowlists.** On the same first start, when both lists are still empty, the adapter seeds
   `allowedGuildIds` from `DISCORD_HOME_CHANNEL`'s guild and `memberUserIds` from
   `DISCORD_ALLOWED_USERS`. Existing values are never overwritten; the card and the profile patch
   stay authoritative afterwards.
4. **Mention.** Send `@your-bot hello` in any server channel. In an unbound channel the bot opens a
   thread and asks for a workspace, then a conversation (or **New conversation**). In a channel
   bound with `/project bind`, the mention follows that workspace's newest conversation.

Settings are ordinary profile overrides, for example:

```yaml
# <profile>/cordis.patch.yml
- id: dsh-discord
  config:
    allowedGuildIds: ["123456789012345678"]
    memberUserIds: ["234567890123456789"]
```

## Commands

| Command | Where | What |
|---|---|---|
| `/project list` | any channel | list registered workspaces, with optional autocomplete filter |
| `/project bind` | any channel | bind this guild to a workspace and provision its home channel (workspace administrators) |
| `/project info` | any channel | show this channel's workspace binding |
| `/session pick` | any channel or thread | open the conversation picker in a fresh or current thread (fork addition) |
| `/session resume` | project channel | resume a past session of this workspace into a new thread |
| `/queue list` / `/queue remove` | session thread | inspect or trim the pending queue |
| `/steer` | session thread | steer the running turn |
| `/stop` | session thread | cancel the running turn |
| `/model show` / `/model select` | session thread | show or switch the session model |
| `/permission show` / `/permission set` | session thread | show or switch the permission preset; `danger-full-access` asks for button confirmation |
| `/info` | any channel | adapter version, connection state, and project link |
| `/guild forget` | any channel | remove adapter records for this guild (Host operators only) |

`/session new` does not exist; the mention is the new-conversation path.

## Settings reference

All keys live in the `dsh-discord` settings namespace. The card edits the token and connection
surface, the allowed servers, and the archive window; everything else is set in the profile patch.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Adapter master switch (the card's Connect starts the runtime) |
| `allowedGuildIds` | `[]` | Guild allowlist; the outer authorization boundary |
| `memberUserIds` / `memberRoleIds` | `[]` | Member-level authorization inside an allowed guild |
| `administratorUserIds` / `administratorRoleIds` | `[]` | Workspace-administrator level, needed for `/project bind` |
| `deniedUserIds` / `deniedRoleIds` | `[]` | Deny entries; they win over every grant |
| `hostOperatorUserIds` | `[]` | Host operators (`/guild forget`; model/permission switching when restricted) |
| `defaultVerbosity` | `essential-tools` | Tool-activity detail: `text-only`, `essential-tools`, or `full-tools` |
| `threadAutoArchiveMinutes` | `1440` | Thread auto-archive: `60`, `1440`, `4320`, or `10080` |
| `streamUpdateIntervalMs` | `800` | Coalescing budget for stream edits, 250–10000 |
| `typingIntervalMs` | `7000` | Typing-indicator heartbeat, 1000–30000 |
| `approvalTimeoutMs` | `600000` | Approval deadline, 30000–86400000; overdue approvals auto-reject |
| `questionTimeoutMs` | `1800000` | Question deadline, 30000–86400000; expiry cancels the owning turn |
| `modelSelectOperatorOnly` | `false` | Restrict `/model select` to `hostOperatorUserIds` |
| `permissionSelectOperatorOnly` | `true` | Restrict `/permission set` to `hostOperatorUserIds` |
| `discordGuidance` | `true` | Add the Discord channel-guidance section to bound sessions' prompts (see below) |
| `orchestratorGuardrail` | `true` | Add the advisory single-orchestrator guardrail to bound sessions' prompts (see below) |
| `fileDelivery.enabled` | `true` | Upload files a turn `present()`s into the bound thread (see below) |
| `voiceInput.enabled` | `true` | Transcribe Discord voice notes in bound threads (see below) |
| `terminalNotifications` | `true` | One unsuppressed message per terminal state, mentioning the invoker (see below) |
| `tts.enabled` | `false` | Add a **🔊 Read aloud** button to the turn's final answer (see below) |
| `tts.engine` | `say` | `say` (on-device, default) or `qwen3` (opt-in warm local server; falls back to `say` when it is down) |
| `tts.voice` | `Ava (Premium)` | A macOS `say` voice name; manual System Settings download for any other |
| `tts.lengthCap` | `1200` | Spoken-text cap in characters, 100–4000; `qwen3` is further capped at 240 |

### File delivery (`fileDelivery.enabled`, default on)

When a turn calls the `present` tool, DSH appends a `deliverables/presented` record; with
`fileDelivery.enabled: true` (the default) the adapter uploads those files into the session's
Discord thread as attachment messages (at most four per message, 10 MiB per file, 20 MiB per turn,
up to eight files). Delivery is live-only: a restart/catch-up replay of the record never re-uploads
a file, an upload whose outcome is unknown is never resent, and a path that is missing, outside the
session working directory, a symlink, or not a regular file is refused with one short line while
the valid files of the same turn still deliver. Files are read from the host under the session root
only — there is no extra-root allowlist in this version and no retroactive catch-up of earlier
turns.

File delivery is the one path where workspace files leave the machine for Discord, so the default
matters: a `present()` call in a bound thread now attaches its files to that thread without any
opt-in. That default was flipped after the live attachment check was re-verified; everything else
(limits, containment, at-most-once) is unchanged. Disable it in the profile patch and reload the
host:

```yaml
# <profile>/cordis.patch.yml
- id: dsh-discord
  config:
    fileDelivery:
      enabled: false
```

An explicit `enabled: false` is preserved through the live settings path; a missing/partial
`fileDelivery` block follows the default (on), and a present but non-boolean value is treated as
off. Rollback per install is the edit above plus a host reload — no migration, nothing stored, so
disabled is byte-identical to not having the feature. To roll back the project default instead,
revert the one-line default flip in `src/settings.ts`.

Because the Discord channel-guidance section gates its `present` sentence on this setting, bound
Discord prompts now include that sentence by default (guidance text 441 → 536 characters); see
below.

### Voice notes (`voiceInput.enabled`, default on)

A Discord voice note posted in an adapter-owned conversation thread is downloaded, decoded locally and
transcribed with the Host's local `sensevoice-local` model, then submitted as the user's prompt (with
the message's typed text first when it has any). The thread shows one line per note: it starts as
“🎙️ Transcribing voice note…”, becomes “🎙️ Heard: …” on success (quote mention-neutralized and
truncated), or is edited into the failure line on failure. Acks are silent and mention-free.

- **Limits:** 4 MiB and **120 seconds** per note; longer or larger audio is refused with one
  actionable line, never truncated. One audio attachment per message.
- **Local and English only:** the provider is pinned to `sensevoice-local` with `en`; a configured
  cloud provider is refused, never used as a fallback. The first note after load may briefly show
  “Preparing the local voice model…”; the pipeline waits up to 60 seconds instead of failing.
- **Decoder:** the local `ffmpeg` binary (Homebrew paths) decodes to raw PCM; the canonical WAV is
  assembled in memory. No audio bytes are written to disk, logged, or sent to the model — only the
  transcript text reaches DSH. If ffmpeg is missing the note fails with a precise line.
- **Thread only:** voice notes outside a conversation thread get one “send it in the thread” line;
  text, images and files on the same message are still processed.
- **Not included:** spoken/TTS replies are a separate work item; this setting only handles inbound
  voice notes.

Turn it off in the profile patch and reload the host (voice notes then get one precise
“voice input is turned off” line; text/images/files are unaffected):

```yaml
# <profile>/cordis.patch.yml
- id: dsh-discord
  config:
    voiceInput:
      enabled: false
```

Rollback per install is the edit above plus a host reload (no migration, nothing stored) or revert
the PR; audio bytes are memory-only either way.

**Live status:** implemented and covered by unit/integration tests with green gates; a real Discord
voice note has **not** yet been accepted live, so the live behavior is **pending** and not claimed
verified.

### Discord channel guidance (`discordGuidance`, default on)

While the adapter is enabled and a session is bound to a Discord thread, the plugin registers one
global `systemPrompt.context` section (`discord:channel-guidance`, literal order 220) that tells the
model it is answering in a mobile Discord thread: lead with the outcome, keep replies short and
phone-readable, do not point the user at the web UI for approvals or questions, and never put
secrets in a reply. The `present` sentence is appended while `fileDelivery.enabled` is true — on
by default (see File delivery) — so bound Discord prompts normally include it (guidance text
441 → 536 characters).

Membership is re-derived on every assembly from the live thread-binding table, so a retired or
forgotten binding stops the directive on the next turn. Non-Discord sessions (including Web turns
and subagent sessions) get an empty contribution, which the host filters out — their prompts are
byte-identical to before. The directive is recorded in the DSH transcript as a durable
`user/message` with `source.kind: 'runtime-context'`; the Discord thread does not show it.

Turn it off in the profile patch and reload the host:

```yaml
# <profile>/cordis.patch.yml
- id: dsh-discord
  config:
    discordGuidance: false
```

If the host does not provide the `systemPrompt` service at all, the plugin still boots and logs one
`discord_guidance_service_absent` diagnostic instead of registering anything. An assembly that
carries no `agent` is skipped the same way; the first one while the directive is enabled logs one
`discord_guidance_agent_absent` record.

### Orchestrator guardrail (`orchestratorGuardrail`, default on)

While the adapter is enabled and a session is bound to a Discord thread, the plugin registers a
second global `systemPrompt.context` section (`discord:orchestrator-guardrail`, literal order 221,
immediately after the channel guidance at 220). It is **advisory text only** — it tells the model
that a Discord thread may not be the only place the project is being worked on, and asks it to
behave accordingly:

- **Cross-session ownership.** Another DSH session (for example a Web lead) may already own the
  project. If work looks under way elsewhere, ask first; do not create project-level artifacts
  (reports, summaries, issues, pull requests, comments, pushes, releases) or duplicate existing work
  from the thread without a direct request and a one-line acknowledgement that this thread owns it.
  If an artifact already exists, summarize or update it instead of duplicating it.
- **One orchestrator.** Do not spawn subagents, Agent Teams, or parallel workstreams unless the
  user explicitly asks in the thread; an explicit request wins and needs no second confirmation
  loop.
- **One short confirmation.** Before a GitHub write or another irreversible action requested here,
  ask one short confirmation question and wait; a clear go-ahead counts. Approvals and questions
  DSH raises as buttons or selects are the only interactive gates — answer them, do not re-ask.

The directive is static English with no interpolation, no user data, and no ids or paths; it is
≤ 900 characters and the bound assembly stays within a 1,500-character guidance+guardrail budget
(pinned by tests).

**What this does not do:** the plugin does not intercept, block, deny, or ask on any tool call,
GitHub write, or subagent spawn. There is no `tools/pre-execute` listener, no command matcher, and
no approval is minted by the plugin. A non-compliant model can ignore the directive: duplicate
GitHub writes/comments and subagent spawns are **not prevented**, and compliance is measured by
observation only. The only hard interactive gate remains the host's own approval/question system,
and only when the host raises one. This limitation is deliberate (a scope decision for this batch):
routine Discord writes should not need an extra tap, and heuristic command matching is fragile.

Membership is re-derived on every assembly from the live thread-binding table, so a retired or
forgotten binding stops the directive on the next turn. Non-Discord sessions (including Web turns
and subagent sessions) get an empty contribution, which the host filters out — their prompts are
byte-identical to before. Like the guidance section, the directive is recorded in the DSH transcript
as a durable `user/message` with `source.kind: 'runtime-context'`; the Discord thread does not show
it.

Turn it off in the profile patch and reload the host (off is byte-identical to not having the
feature; the guidance section is untouched):

```yaml
# <profile>/cordis.patch.yml
- id: dsh-discord
  config:
    orchestratorGuardrail: false
```

If the host does not provide the `systemPrompt` service, the plugin still boots and logs one
`discord_guardrail_service_absent` diagnostic instead of registering anything. Registration logs
`discord_guardrail_registered` once with the measured character count. Rollback is the setting edit
plus a host reload, or reverting the change; no migration and nothing is stored.

### Terminal notifications (`terminalNotifications`, default on)

With `terminalNotifications: true` (the default) the adapter posts exactly one unsuppressed
message for each terminal state, so a locked phone still learns that something needs attention:

- a turn **finished** — one line after the answer settles;
- a turn **failed** — the existing failure line is upgraded to that one unsuppressed message (it is
  never doubled);
- an **approval** is pending — the ask message pings the invoker immediately, before the
  `approvalTimeoutMs` deadline;
- a **question** is pending — likewise, before `questionTimeoutMs`.

The message mentions the Discord user who submitted the turn (the durable thread creator when the
active turn is gone). When there is no Discord invoker — e.g. a Web-origin turn on a bound session —
the line is still unsuppressed, with no mention. Only this message class relaxes mention parsing
(`allowed_mentions: {parse: ['users']}`); streamed edits, the final answer, tool rows, titles, and
every other payload stay silent with `parse: []`.

Notifications are live-only: a restart/catch-up replay of the session journal never re-pings, and a
duplicated terminal record is delivered once per turn. Approval/question expiry still auto-rejects
silently if nobody answers — the ping gives the deadline a chance to be met, it does not remove it.

Disable it in the profile patch and reload the host (off is byte-identical to the previous silent
behavior):

```yaml
# <profile>/cordis.patch.yml
- id: dsh-discord
  config:
    terminalNotifications: false
```

Rollback is the same edit with `true` (or removing the line) plus a host reload; there is no
migration and nothing is stored.

Discord IDs must be snowflakes (17–20 digits).

<p align="center">
  <img src="docs/images/discord-thread-streaming.jpg" alt="An upstream thread render: mention, streamed answer, tool activity rows" width="640"><br>
  <em>Upstream render. The conversation picker and thread-title sync are not shown in this screenshot.</em>
</p>

### Read-aloud (`tts`, default off)

With `tts.enabled: true` the adapter adds **one** `🔊 Read aloud` button to the **last delivered
final-answer message of a turn** (never to a tool row, progress line, approval, question, or an
earlier step's answer). Clicking it synthesizes the answer locally and uploads one silent
OGG/Opus audio attachment into the thread; the text answer is never modified. Nothing is read
automatically and nothing is synthesized until a click.

- **Engine.** The default is the built-in macOS `say` command plus `ffmpeg` (`/opt/homebrew/bin`,
  `/usr/local/bin`, or `/usr/bin`); no extra dependency. The plugin never downloads voices or
  models and ships no audio. If `say`/`ffmpeg` is missing, the click answers with one actionable
  line and the text answer is untouched.
- **Voice.** `Ava (Premium)` is the shipped default because it is the current system voice on the
  reference Mac. Any other voice — including Enhanced/Premium downloads — is a manual step:
  System Settings → Accessibility → Spoken Content → System Voice → Manage Voices. The configured
  voice is validated with a render probe at startup: a voice that is missing, or a listed voice
  that is silently substituted for its compact base (`Samantha (Enhanced)` is the known trap), is
  never used — the system default speaks instead and one actionable line names the voice and the
  download path. Audio quality is never guessed from a quality tier.
  *Residual:* a genuinely installed non-default tier voice whose render matches its base voice is
  conservatively treated as substituted (safe, but the user's choice is not used); byte probes
  cannot distinguish the two cases.
- **Live status.** The feature is implemented and covered by unit/integration tests with green
  gates. Live playback on a phone and the voice-substitution check are **PENDING** (not claimed
  verified); the opt-in Qwen tier's live warm-server check is likewise **PENDING** — that tier is
  unit/integration-verified only.
- **Limits and delivery.** The spoken text is sanitized (fenced code blocks are replaced by "Code
  omitted", links flatten to their label, URLs become "link", markdown/emphasis/HTML are stripped)
  and capped at `tts.lengthCap` characters — or at 240 with `engine: qwen3` (a longer answer is
  read from the start with a one-line notice). One attachment per answer, ≤ 1 MiB, one silent caption. A second click while generating
  says so; after delivery it says the answer was already read. An upload whose outcome Discord
  does not confirm is reconciled once by nonce and then reported as unconfirmed — it is **never
  resent** and never claimed delivered.
- **Qwen3 tier (`engine: qwen3`, opt-in, operator-provided).** The plugin is only a thin client
  for a **warm `mlx_audio.server`** on the fixed loopback address `http://127.0.0.1:8099`. It does
  **not** install, spawn, or download the server, the venv, or the model — the operator does, once:

  ```sh
  # One-time isolated venv (Python 3.12); the plugin never runs this.
  uv venv --python 3.12 ~/dsh-qwen-tts
  uv pip install --python ~/dsh-qwen-tts/bin/python "mlx-audio[server]"

  # Warm server. The VoiceDesign 1.7B weights must already be in the HF cache
  # (HF_HUB_OFFLINE=1 forbids the download); the plugin never fetches weights.
  HF_HUB_OFFLINE=1 ~/dsh-qwen-tts/bin/python -m mlx_audio.server --host 127.0.0.1 --port 8099

  # Load the model once. mlx_audio.server lists a model in /v1/models only
  # while it is loaded, and the plugin requires that identity before speaking,
  # so an un-warmed server counts as unavailable and falls back to say.
  curl -sS -o /dev/null -X POST http://127.0.0.1:8099/v1/audio/speech \
    -H 'content-type: application/json' \
    -d '{"model":"mlx-community/Qwen3-TTS-12Hz-1.7B-VoiceDesign-bf16","input":"Ready.","lang_code":"english","instruct":"A warm, clear adult female voice with a calm, friendly tone and natural conversational pacing.","response_format":"opus"}'
  ```

  Footprint: ~475 MB venv, ~5 GB resident while the 1.7B model is warm. Before every synthesis
  the plugin checks `GET /v1/models` (1.5 s) and requires the identity
  `mlx-community/Qwen3-TTS-12Hz-1.7B-VoiceDesign-bf16`; a different/missing model, a down server,
  or a health timeout counts as unavailable. Synthesis uses
  `POST /v1/audio/speech` with the fixed VoiceDesign instruction and `response_format: "opus"`
  (true Ogg/Opus; the `"ogg"` format is Ogg FLAC and is never requested), a 12 s timeout, and
  accepts only a 200 response that starts with `OggS` and is ≤ 1 MiB. The tier's own speech cap is
  **240 characters** (`min(tts.lengthCap, 240)`; a longer answer is read from the start with the
  notice) because its warm budget is about two short sentences: ~3.0–3.3 s warm for a 22-word
  reply, 4–6 s for the first request after server start, ~8.3 s worst case at the cap (engineering
  figures from implementation; the live acceptance check is pending). On any
  failure/timeout/unavailable/output-invalid the system `say` voice delivers instead and one
  silent line says so; the turn and the text answer are unaffected. Qwen3-TTS weights are
  Apache-2.0; the plugin bundles neither the weights nor the venv.
- **Licence (Apple System Voice).** The macOS licence permits System Voice output only for
  personal, non-commercial use while running the Apple Software, and forbids publishing or
  redistributing the voices or generated clips. Voice notes in a **public** server or any
  commercial context may fall outside it. This is why the feature defaults off, ships no voices or
  generated audio, and is documented rather than bundled.
- **Privacy.** Synthesis is local only: `say`/ffmpeg on this Mac, or the opt-in Qwen server on the
  fixed loopback address (no network beyond `127.0.0.1`; the client rejects redirects and its base
  URL is a constant). With `say`, the answer text is written to a 0600 file inside a private 0700
  temp directory and passed to `say -f` (never argv), the directory is removed on every path, and
  the audio stays in memory until the single upload. With Qwen, the text goes only to the local
  server. Nothing is persisted or logged.
- **Rollback.** Turn it off in the profile patch and reload the host; the answer payloads return to
  their previous bytes and the button disappears:

```yaml
# <profile>/cordis.patch.yml
- id: dsh-discord
  config:
    tts:
      enabled: false
```

## Design notes

- **Single-writer conversations.** A DSH session has no user dimension: `session.create` takes no
  user id and `session.prompt` carries only text and image parts. One bot token maps to one running
  host fiber. Input therefore carries no Discord author identity, and sharing one conversation
  across several members is out of scope. The routing layer does not yet enforce single-writer
  input; any authorized member's message in a bound thread is submitted as a prompt.
- **At-most-once delivery.** Host submission is at-most-once with unknown-preserving reconciliation.
  An ambiguous delivery is never blindly resent; a nonce correlates a submit attempt with its
  outcome.
- **Opaque component ids.** DSH identifiers never reach the Discord wire. Component ids are
  registry keys that carry no host identifier, and picker select values are positional indices.
- **English-only.** One locale file, all copy in English; the upstream `language` setting is gone.
- **Live deltas on 0.2.2-rc.1.** That host emits no durable `assistant/chunk` events. Text deltas
  arrive as `follow` `assistant-stream` frames; the fork re-shapes them into the renderer's durable
  vocabulary, including the snapshot baseline when a thread attaches mid-turn.
- **Thread titles.** The renderer consumes the durable `session/title` event and the translated
  title projection. Renames are deduplicated against the last applied title and the thread's
  current wire name, because Discord allows roughly two renames per ten minutes.
- **Interactive updates.** A picker update is answered through the Discord interaction when
  possible and falls back to posting a fresh message in the thread when the form body is rejected.

## Known limitations

- **Multi-user sharing is not supported.** See the design note; the boundary is not yet enforced.
- **Inherited behaviors are not re-verified here.** The table above marks approval/question buttons,
  queue and turn control, model and permission switching, and attachments as inherited from
  upstream.
- **`/preset`, `/skill`, and `/host` are not registered.** Their modules exist and remain unit-tested
  upstream; the router does not wire them.
- **Verbosity is one global setting.** There is no per-thread verbosity.
- **Attachment scope.** Only images and text-capable files reach the model. Text files are capped at
  256 KiB each and 512 KiB per message (at most 10), must be strict UTF-8, and are sent as plain
  text. PDFs, office documents, archives, and other binaries are not parsed; they produce a notice.
- **Picker bounds.** At most 25 workspaces are listed; one workspace lists at most 24 recent
  conversations plus **New conversation** (Discord's select-menu ceiling).
- **Thread rename throttle.** Discord allows roughly two thread renames per ten minutes. The
  adapter skips no-op renames, but a burst of title changes can leave an older name until the next
  change.
- **Token import source.** The one-time import expects a legacy env file at `~/.hermes/.env` unless
  `DSH_DISCORD_BOOTSTRAP_ENV` points elsewhere. Without it, set the token in the card.
- **No DMs.** Commands are guild-only.
- **GitHub-only distribution.** No npm publish pipeline; install from a checkout or a packed tarball.

## Development

```sh
pnpm typecheck     # tsc --noEmit
pnpm lint          # eslint --max-warnings 0
pnpm test          # vitest — unit + integration suites (Discord wire twin included);
                   # suite size is not pinned here; the gate output is authoritative
pnpm build         # lib/ plus the browser card bundle
```

The test/lint/build output at the head you are verifying is authoritative; this README deliberately
does not pin the test-suite size, because it drifts with every issue.

Debugging: set `DSH_DISCORD_TRACE=1` before starting the host to print mux frames, drop points, and
delivery outcomes to stderr. Boot milestones are appended as JSON lines to
`$TMPDIR/dsh-discord-diag.log`; set `DSH_DISCORD_DIAG=0` to silence it.

Packaging rule: never add a `@deepseek-ai/dsh-*` package to `dependencies`. The host's
exact-version gate disables plugin rows that carry a copy of a host-internal package. Host packages
belong in `devDependencies`, and source imports of them must be type-only.

## Credit and license

Upstream: [addozhang/dsh-discord](https://github.com/addozhang/dsh-discord), MIT, Copyright (c) 2026
addozhang. This fork keeps the original `LICENSE` unchanged, preserves the upstream copyright in
[`NOTICE`](NOTICE), and adds its modifications there. See [`NOTICE`](NOTICE) for the full list.
