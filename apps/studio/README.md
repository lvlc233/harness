# @new-harness/studio

A conversation-first Harness workspace: at rest there is one input and one quiet entry row — current model, command center, settings — with no navigation rail. On each idle message a routing model decides which Agent mode should answer (unless the session pins one); when the decision differs from the current mode the host rebuilds the same session under the new mode and the UI reshapes. Files, sessions, tasks, usage, trace, extensions, settings and plugin surfaces are summoned when the conversation needs them. React 19 + Vite.

This is the only web shell. In the supervised product `apps/web` serves the shell inside the supervisor's current release artifact; `HARNESS_DIST=apps/studio/dist` is the dev override.

## Layout

- `src/conversation`: the persistent layer — bare empty state, timeline, markdown, tool activity, approvals, plan review, attachments, composer, run state.
- `src/surfaces`: summoned surfaces. `frame.tsx` is the shared panel/sheet/stage/command shell; `content/` holds the built-in surfaces; `content/index.ts` exports the registry entries.
- `src/runtime`: surface stack (`surfaces.tsx`), the run projection that settles dock panels from tool calls (`projection.ts`, `surface-projection.ts`), mode routing helpers (`router.ts`), the UI-intent decision (`ui-intent.ts`), mode projection (`mode.ts`), Studio appearance (`appearance.ts`), command center, and the UI-plugin bridge (`plugin-surfaces.ts`).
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

The dialog is the only permanent interface. On every idle send the composer calls `POST /api/session/route` with the message, a short slice of recent conversation, and the list of summonable surfaces. The host runs a real model call and returns `{ mode, reason?, ui? }`. The UI then:

- **UI intent**: for “看会话 / 打开文件 / 看任务 / 看用量 / 打开设置” the router returns `ui.open-surface`; the composer opens that surface and the message still enters the conversation as a user turn and runs. A surface id that is not in the registry is not opened — a toast names it and the message is still sent. “新建会话” returns `ui.new-session`: the composer switches to a new session first, then sends this message into it. “现在是什么模式” returns `ui.inspect-mode` and opens the 当前方式 card; the message is still sent. “清空会话” returns `ui.clear-sessions` and is the only exception: an inline two-word confirmation renders above the composer (no sheet), nothing is sent and the draft stays.
- **Mode**: a pinned mode routes zero times and sends in that mode. The pin is read from the host session header (`GET /api/session`, per requested session) right before each idle send, not from the sessions list, so a pin set by another client or left by a previous page applies. Without a pin the session routes each idle text message once (Hybrid); the 当前方式 card shows that behaviour and never a policy switch or a `dynamic` option. The host only offers modes its current harness can satisfy (`GET /api/modes` reports `routable`); a routed mode outside that set is treated as a routing failure. With no open session the routed mode becomes the draft mode and the session is created with it; with an open session the composer compares the routed mode with the host header's mode and sends directly when they match, otherwise it calls `POST /api/session/mode` with `pin: false` for the requested session, waits for the rebuilt harness, then sends. The host creates the new harness before releasing the old one, so a failed switch leaves the session usable; a failed switch or routing keeps the input and shows the host's error. Queued messages (`Enter` while running, `POST /api/session/queue`) never re-route; they become their own turn in the session's mode. A routing change shows one line above the composer (`方式换成 <name>：<reason>`, no mode id). An explicit switch in the 当前方式 card also pins that mode; “跟随系统选择” clears the pin. The pin lives in the session header, never in a second local store.

A routing failure is shown as the host's own error with a retry; the message is not sent and no mode is silently assumed. The same applies when the router names a mode outside the host's routable set, and when the mode switch itself fails — the session keeps serving its old harness. While a run is active, `Enter` still queues (`POST /api/session/queue`), `⌘↵`/`Ctrl ↵` injects into the current turn (`POST /api/session/steer`), and the stop control cancels the run. Clearing sessions is destructive: `DELETE /api/sessions` removes every saved session in the current home and starts a fresh one; it requires idle and the inline confirmation.

## Surfaces

Everything except the dialog is a `SurfaceDef`:

- `panel` — right-side dock (files, tasks, usage, trace, subagents). Several panels can be open at once: they stack vertically, each with its own head, pin and close. Opening a panel id that is already in the dock updates its params and moves it to the end; a different id joins the dock instead of replacing the others.
- `sheet` — centered surface (sessions, extensions, settings, 当前方式)
- `stage` — full-canvas surface (plugin `stage` rows)
- `command` — the command center; an action search, not the primary door

Sheets, stages and the command center are exclusive overlays: opening one never destroys the dock, and closing it returns to the dock. Overlays always render above the dock.

The run projection (`src/runtime/projection.ts`) turns tool calls into panel claims through a rule table — files (a tool result pointing at a path) and subagents (`tool.kind === 'subagent'` or a `delegate`/`team`/`subagent_*` label). Each claim settles independently per panel id: it opens during a run, updates params when the same panel is claimed with a different target, and closes two seconds after the run ends. Pinned panels are not auto-closed; panels the user opened by hand are never taken over and never auto-closed; switching sessions closes only panels a run opened and keeps manual ones. `useSurfaceProjection` returns one pin control per panel id, and `SurfaceOutlet` renders that pin on each dock panel. Adding a new rule is one entry in the rule array; the projection engine and the surface stack do not know tool names.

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
