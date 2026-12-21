# @new-harness/studio

Studio is the Web shell for New Harness. The composer is the default direct entry; buttons, the command center, plugin surfaces and external specialist software can also take part in work. The Agent can bring up a plugin surface for a task. When Studio supports it, the user can move a surface or pin one that would otherwise disappear when the current work ends; the same plugin surface then returns to the user's chosen position. See [Product Experience](../../docs/产品体验.md) and [Dynamic Interface Projection](../../docs/界面投影设计.md). React 19 + Vite.

This is the only web shell. In the supervised product `apps/web` serves the shell inside the supervisor's current release artifact; `HARNESS_DIST=apps/studio/dist` is the dev override.

## Layout

- `src/conversation`: the persistent layer — bare empty state, timeline, markdown, tool activity, approvals, attachments, composer, run state.
- `src/surfaces`: summoned surfaces. `frame.tsx` is the shared panel/sheet/stage/command shell; `content/` holds the built-in surfaces; `content/index.ts` exports the registry entries.
- `src/runtime`: surface stack (`surfaces.tsx`), present projection (`present.tsx`: the inline record line, the focused takeover, the ambient strip, and state-end observation), mode routing helpers (`router.ts`), mode projection (`mode.ts`), Studio appearance (`appearance.ts`), command center, and the UI-plugin bridge (`plugin-surfaces.ts`).
- `src/ui`: icons, session bar, toasts, error boundary.
- `src/styles`: paper-white/neutral tokens, base, frame shell, conversation and surface styles.

## Run

```sh
# the host refuses to start without a shell build, so build once first
npm run build:studio
HARNESS_DIST=apps/studio/dist npm run web:serve -- --port 4173   # host on 4173
npm run studio            # Vite on 5173; proxies /api and /ui-plugins to the host
```

The proxy strips `Origin` because the host rejects cross-origin writes and sends no CORS headers; the browser must always see a same-origin request.

For a built deployment:

```sh
npm run build:studio
HARNESS_DIST=apps/studio/dist npm run web:serve -- --port 4173
```

`HARNESS_DIST` must point at a directory with `index.html`.

## Composer: two fixed controls, one action

The docked composer bar holds the same two controls in every mode: the model picker and the attachment button; the right end holds send (or stop). Nothing there appears or disappears because of the current mode.

- **Attachments** are not gated by mode: handing material to the agent is the person's side, reading it is the mode's side. Images reach the model inline in any mode; a file attachment reaches it as a path under the attachment store, so a mode with tools can read it.
- **Planning is a mode, not a switch.** Nothing sits in the composer: the mode picker lists `chat` / `plan` / `react`, and choosing `plan` gets a plan instead of the work. There is no second entry for the same thing.

## `/` in the composer: the same commands, one keystroke away

Typing `/` as the first character opens a menu above the composer. It stays open only while the draft is a single token (`^\/(\S*)$`), so a slash inside a sentence (`价格/成本`) and the argument part after a space are ordinary text. Both kinds of row come from one place: template commands listed by `GET /api/commands` (`<home>/commands/*.md`, read by the host, empty when the directory does not exist) come first, then the same action and surface entries the command center shows — sessions are data and never appear here. `↑`/`↓` move, `↵` or `Tab` runs the highlighted row, `esc` closes the menu and nothing else.

- **A template command** writes `/name ` into the draft and puts the caret at the end: the person adds arguments, and the host expands `/name args` into the prompt once, on the way into the session (`POST /api/chat`, `queue`, `steer`). The conversation shows the expanded body because that is what the model read.
- **An interface action** runs immediately and clears the draft: the `/` was a command, not a message, and no half-typed command is left behind.
- **A failed `GET /api/commands`** shows the host's reason in the menu foot while the interface actions stay usable; nothing pretends the template list is just empty.

## Judging: the host decides the mode once per idle message

When the user sends from the composer while idle, it makes exactly one `POST /api/chat` call (with no open session it first calls `POST /api/session` to create one). The judgement happens on the host side, before answering: every mode's id and its own description are listed for the session model, which is forced to answer through the `decide_mode` tool. A verdict that differs from the current mode is applied inside the session lock; the same verdict goes straight to work; a failed verdict — or a failed switch — answers in the current mode anyway and adds one line saying why. The composer never pre-judges, never rebuilds the session, and never blocks a send because the mode is not known yet. Then:

- **Dynamic interface**: `present` shows content from the catalog of currently displayable states. Its forms, lifetime, relation to manual entry points and failure behavior are defined in [Dynamic Interface Projection](../../docs/界面投影设计.md); current events and HTTP behavior are in [Architecture](../../docs/项目架构.md). `present` displays state; it is not Agent capability dispatch or collaborative editing supplied by a plugin.
- **Action**: capability actions are not decided by the router either. The host puts the catalog of actions the model may start (id, title, description, input schema, examples) into the system prompt, and the model writes `<action>{"action":"<id>","args":{…}}</action>` in its reply. The loop strips the block from the visible text; the host validates and runs it inside the turn (a missing action, one the model may not start, args that do not match the schema, or an action that needs user confirmation all fail on the spot). Both success and failure leave one visible execution line in the conversation, and the result can be expanded as JSON. A confirmation-gated action can only be confirmed by the user in the extension: when the agent starts one it only gets a visible `这个动作需要你在扩展里确认` failure. Actions are not tool calls, so they also work in `chat`, which exposes no tool surface.
- **Mode**: a pinned mode judges zero times and sends in that mode. The pin is read from the host session header (`GET /api/session`, per requested session) right before each idle send, not from the sessions list, so a pin set by another client or left by a previous page applies. Without a pin the host judges once per idle send, waiting at most 8 seconds. The judging model is the session's current model unless `llm.json` has a top-level `judge: { provider, model }`, which sends the judge call to that model instead — it is re-read on every send, so editing the file takes effect on the next message without a restart, and a `judge` provider that is not mounted fails loudly instead of falling back to the session model. A model that cannot answer through the tool, a timeout, or an id outside the list only affects “whether to switch this time”; it never affects whether the message is sent or answered. A switch runs the same implementation as `POST /api/session/mode` with `pin: false`; the host creates the new harness before releasing the old one, so a failed switch leaves the session usable. Queued messages (`Enter` while running, `POST /api/session/queue`) become their own turn in the session's mode and are not judged again. A switch adds one line in the conversation (`换了做法：<reason>`, the reason coming from the verdict, no mode id); a failed judgement adds `这次没法先判断，先按现在的方式接着做。（原因：…）`, and a verdict that could not be applied adds `判成 <mode>，但没换过去，先按现在的方式接着做。（原因：…）`. All three lines are read from the turn's `mode/decided` record event, so they survive a page reload and history replay instead of living only in the stream. An explicit switch in the 当前方式 card also pins that mode; “跟随系统选择” clears the pin. The pin lives in the session header, never in a second local store.

A failed judgement is not a failed send: the message enters the turn, the answer streams in as usual, and one line next to it says what happened. There is no “retry the judgement” action, and no mode is silently assumed. While a run is active, `Enter` still queues (`POST /api/session/queue`), `⌘↵`/`Ctrl ↵` injects into the current turn (`POST /api/session/steer`), and the stop control cancels the run.

## Finding and deleting sessions

Open the command center with `Ctrl+K` or `⌘K`. With an empty query it lists actions, including 会话 (Sessions). Type a title or session ID to select a session directly. In 会话, a query of at least two characters also searches message and tool text.

Studio loads the full session directory from `GET /api/sessions` on connection. Opening or refreshing 会话 updates the same rows used by the command center and the sidebar. The sidebar appears on wide screens when the open session's mode uses a tool loop. Both lists include sessions whose messages have never been loaded, ordered by most recent update. A failed refresh shows the error and keeps the last known rows.

In either list, click the trash icon and check the title and ID before choosing 确认删除. Deletion permanently removes that session. Running and waiting sessions have deletion disabled. If the host refuses the request, the row stays in place with the error. Deleting the selected session returns Studio to a blank composer. If the host has no other session open, it creates an empty session with a new ID that appears in the refreshed directory. Clearing all sessions requires a separate confirmation while idle and calls `DELETE /api/sessions` for the current home.

## Context and usage

With [Context and usage](../../packages/plugin/context-audit/README.md) installed, open 上下文与用量 (`plugin:context-audit`) from the command center. Switching sessions changes the request breakdown, token and cost totals by model, and the budget you can set or clear. Unpriced calls are marked as unknown.

Open plugin surfaces receive `props.session` with the selected `id` (empty on the draft page), directory `rows`, `select`, `refresh` and `error`. The same object exposes `readRecordView`, `readUsage`, `readSessionBudget` and `writeSessionBudget`. Pass the open session ID explicitly to each call.

## Surfaces

Everything except the dialog is a `SurfaceDef`:

- `panel` — right-side dock (files, tasks, trace, subagents). Several panels can be open at once: they stack vertically, each with its own head and close. Opening a panel id that is already in the dock updates its params and moves it to the end; a different id joins the dock instead of replacing the others.
- `sheet` — centered surface (sessions, extensions, settings, 当前方式)
- `stage` — full-canvas surface (plugin `stage` rows)
- `popover` — floating window (plugin `dock` rows)
- `command` — the command center for actions and session search

Sheets, stages, popovers and the command center are exclusive overlays. Opening one never destroys the dock, and closing it returns to the dock. Overlays always render above the dock.

Dock panels open from the command center, shortcuts or plugin entry points; dynamic state is shown through `present`. Studio follows [Dynamic Interface Projection](../../docs/界面投影设计.md) for state catalogs, forms, closing and failures. Showing a page does not mean its operation has completed.

The first screen is the composer, a weak Enter hint and one quiet entry row: the current `<provider> / <model>` (opens settings→模型), the command center (`⌘K`), and the settings gear. The model entry carries a state dot and, when the model catalog cannot be read or has no rows, a line under the composer shows the host's own reason plus 打开设置 — the same entry is not shown on a normal catalog. `⌘,` opens settings, `⌘I` opens 当前方式, `esc` closes the top overlay and otherwise the panel holding focus.

Model configuration in settings is split in two layers instead of mixed together: **endpoints** are connections (a baseURL, one credential, one protocol, plus the model catalog it reports), and **roles** are assignments (which route does the work, which one judges). The roles section has exactly two rows — work writes `llm.json`'s `default`, judging writes `judge`; leaving the judging row empty means the judge uses the same model as the work route. Endpoint cards carry chips naming the roles that endpoint serves, so the catalog and who is using it are visible in one place. Changing the judge needs no restart and does not touch the open session: the host re-reads that line on every send.

Each plugin row in `GET /ui-plugins/boot.json` becomes a `plugin:<rowId>` surface. The `stage`, `overlay`, `inspector` and `dock` slots map to stage, sheet, panel and popover respectively. Plugins are loaded lazily through the shared Cordis host (`@new-harness/client-ui-plugin-host`) and hot-swap by `entry.rev`; a release change reloads the page.

## Appearance

The Studio keeps its own appearance (`harness.studio.appearance`): paper-white by default, neutral dark as the alternative, no blue glow or gradient. `src/runtime/appearance.ts` is the single writer of `data-theme` / `data-motion`; surfaces and the command center both read it.

## Data honesty

Surfaces only render what the host reports: sessions, modes, models, provider configuration, files, tasks, jobs, trace, subagents, plugins and the profile rows. Under 设置 → 模型, Studio lists every provider's `configured` flag and `catalogError` verbatim (a provider that returned no models and no error says 该 provider 没有返回模型), and its 模型配置 section edits `baseURL`, `apiKey` and `apiKeyEnv` through `PUT /api/llm` into `<home>/llm.json` (POSIX mode 0600; on Windows the file has no POSIX mode — its privacy is exactly that of the `<home>` directory ACL, so a home outside the user profile may be readable by other local users). The host answers with the new snapshot; a rejected request — both `apiKey` and `apiKeyEnv`, an empty string, an unknown provider — is shown verbatim and no local state is written. Keys only ever appear as the host's mask. Operations the backend does not expose (terminal, session rename, turn retry, free-text approval answers) have no UI. Errors show the server's own message; empty states say what is missing instead of inventing data.

## Checks

```sh
npm run check --workspace @new-harness/studio
npm run build --workspace @new-harness/studio
```

The visual contract is verified in the browser against a real host; `packages/client-ui/core`'s runtime contract tests and the plugin-host contract tests cover the shared pieces.
