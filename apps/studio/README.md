# @new-harness/studio

A conversation-first Harness workspace: at rest there is one input and one quiet entry row — current model, command center, settings — with no navigation rail. On each idle message a routing model decides which Agent mode should answer (unless the session pins one); when the decision differs from the current mode the host rebuilds the same session under the new mode and the UI reshapes. Files, sessions, tasks, usage, trace, extensions, settings and plugin surfaces are summoned when the conversation needs them. React 19 + Vite.

This is the only web shell. In the supervised product `apps/web` serves the shell inside the supervisor's current release artifact; `HARNESS_DIST=apps/studio/dist` is the dev override.

## Layout

- `src/conversation`: the persistent layer — bare empty state, timeline, markdown, tool activity, approvals, plan review, attachments, composer, run state.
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

## Routing: each idle message chooses the mode

The dialog is the only permanent interface. On every idle send the composer calls `POST /api/session/route` with the message and a short slice of recent conversation. The host runs a real model call and returns `{ mode, reason? }`; with no open session the first message routes the same way and the verdict becomes the draft mode. The UI then:

- **Present**: the display is not decided by the router. The host puts a live catalog of states into the system prompt — what exists now, whether it has content, which forms each state supports — and the model may write `<present>{…}</present>` in its reply to put a state on screen: `inline` (grows in the conversation), `focused` (takes the screen; the conversation collapses to a recallable line), or `ambient` (one line at the side), carrying one reason and `by: user|agent`. Every present leaves a non-editable record line in the conversation (`你说 / agent · 打开「…」 · 理由`) plus a block; the row can be collapsed but never removed. A rejected present (unknown state, unavailable form, shell without a component for that state) is a visible failure line, not a silent no-op. The message itself always enters the conversation as a user turn.
- **Action**: capability actions are not decided by the router either. The host puts the catalog of actions the model may start (id, title, description, input schema, examples) into the system prompt, and the model writes `<action>{"action":"<id>","args":{…}}</action>` in its reply. The loop strips the block from the visible text; the host validates and runs it inside the turn (a missing action, one the model may not start, args that do not match the schema, or an action that needs user confirmation all fail on the spot). Both success and failure leave one visible execution line in the conversation, and the result can be expanded as JSON. A confirmation-gated action can only be confirmed by the user in the extension: when the agent starts one it only gets a visible `这个动作需要你在扩展里确认` failure. Actions are not tool calls, so they also work in `chat`, which exposes no tool surface.
- **Mode**: a pinned mode routes zero times and sends in that mode. The pin is read from the host session header (`GET /api/session`, per requested session) right before each idle send, not from the sessions list, so a pin set by another client or left by a previous page applies. Without a pin the session routes each idle text message once (Hybrid); the 当前方式 card shows that behaviour and never a policy switch or a `dynamic` option. The host only offers modes its current harness can satisfy (`GET /api/modes` reports `routable`); a routed mode outside that set is treated as a routing failure. With no open session the routed mode becomes the draft mode and the session is created with it; with an open session the composer compares the routed mode with the host header's mode and sends directly when they match, otherwise it calls `POST /api/session/mode` with `pin: false` for the requested session, waits for the rebuilt harness, then sends. The host creates the new harness before releasing the old one, so a failed switch leaves the session usable; a failed switch or routing keeps the input and shows the host's error. Queued messages (`Enter` while running, `POST /api/session/queue`) never re-route; they become their own turn in the session's mode. A routing change shows one line above the composer (`方式换成 <name>：<reason>`, no mode id). An explicit switch in the 当前方式 card also pins that mode; “跟随系统选择” clears the pin. The pin lives in the session header, never in a second local store.

A routing failure is shown as the host's own error with a retry; the message is not sent and no mode is silently assumed. The same applies when the router names a mode outside the host's routable set, and when the mode switch itself fails — the session keeps serving its old harness. While a run is active, `Enter` still queues (`POST /api/session/queue`), `⌘↵`/`Ctrl ↵` injects into the current turn (`POST /api/session/steer`), and the stop control cancels the run. Clearing sessions is destructive: `DELETE /api/sessions` removes every saved session in the current home and starts a fresh one; it requires idle and the inline confirmation.

## Surfaces

Everything except the dialog is a `SurfaceDef`:

- `panel` — right-side dock (files, tasks, usage, trace, subagents). Several panels can be open at once: they stack vertically, each with its own head and close. Opening a panel id that is already in the dock updates its params and moves it to the end; a different id joins the dock instead of replacing the others.
- `sheet` — centered surface (sessions, extensions, settings, 当前方式)
- `stage` — full-canvas surface (plugin `stage` rows)
- `command` — the command center; an action search, not the primary door

Sheets, stages and the command center are exclusive overlays: opening one never destroys the dock, and closing it returns to the dock. Overlays always render above the dock.

Dock panels are opened by a person (command center, shortcut, plugin entry); nothing opens them from a tool name. What the conversation brings up is `present`: the model writes a `<present>` block, the host validates it against the live catalog and writes `present/action` (or `present/failed`), and the shell renders it by form — `inline` grows a block under a non-editable record line in the conversation, `focused` takes over the screen with the conversation collapsed to a `回到对话` line, `ambient` leaves one line at the top of the conversation column. Every present leaves the record line (`你说 / agent · 打开「…」 · 理由`); it can be collapsed, never removed. A state the shell has no component for shows one explicit line instead of a block; a rejected present shows the host's reason. Blocks presented while the state had content close when that state ends (tasks cleared, subagents finished); blocks presented empty stay until closed or replaced. `PresentProvider` (`src/runtime/present.tsx`) owns the open/close/pin state of blocks.

The first screen is the composer, a weak Enter hint and one quiet entry row: the current `<provider> / <model>` (opens settings→模型), the command center (`⌘K`), and the settings gear. The model entry carries a state dot and, when the model catalog cannot be read or has no rows, a line under the composer shows the host's own reason plus 打开设置 — the same entry is not shown on a normal catalog. `⌘,` opens settings, `⌘I` opens 当前方式, `esc` closes the top overlay and otherwise the panel holding focus.

UI plugins are the second supply line: each row in `GET /ui-plugins/boot.json` becomes a surface (`plugin:<rowId>`): `stage` → stage, `overlay` → sheet, `inspector` → panel. Plugins are loaded lazily through the shared Cordis host (`@new-harness/client-ui-plugin-host`) and hot-swap by `entry.rev`; a release change reloads the page.

## Appearance

The Studio keeps its own appearance (`harness.studio.appearance`): paper-white by default, neutral dark as the alternative, no blue glow or gradient. `src/runtime/appearance.ts` is the single writer of `data-theme` / `data-motion`; surfaces and the command center both read it.

## Data honesty

Surfaces only render what the host reports: sessions, modes, models, provider configuration, files, tasks, jobs, usage, trace, subagents, plugins and the profile rows. Model configuration is the one write surface: settings→模型 lists every provider's `configured` flag and `catalogError` verbatim (a provider that returned no models and no error says 该 provider 没有返回模型), and its 模型配置 section edits `baseURL`, `apiKey` and `apiKeyEnv` through `PUT /api/llm` into `<home>/llm.json` (POSIX mode 0600; on Windows the file has no POSIX mode — its privacy is exactly that of the `<home>` directory ACL, so a home outside the user profile may be readable by other local users). The host answers with the new snapshot; a rejected request — both `apiKey` and `apiKeyEnv`, an empty string, an unknown provider — is shown verbatim and no local state is written. Keys only ever appear as the host's mask. Operations the backend does not expose (terminal, single-session rename/delete, turn retry, free-text approval answers) have no UI; clearing every session is available through the inline confirmation. Errors show the server's own message; empty states say what is missing instead of inventing data.

## Checks

```sh
npm run check --workspace @new-harness/studio
npm run build --workspace @new-harness/studio
```

The visual contract is verified in the browser against a real host; `packages/client-ui/core`'s runtime contract tests and the plugin-host contract tests cover the shared pieces.
