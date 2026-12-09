# @new-harness/studio

A conversation-first Harness workspace: at rest there is one input and nothing else. On each idle message a routing model decides which Agent mode should answer (unless the session pins one); when the decision differs from the current mode the host rebuilds the same session under the new mode and the UI reshapes. Files, sessions, tasks, usage, trace, extensions, settings and plugin surfaces are summoned when the conversation needs them. React 19 + Vite.

Served by `apps/web` like `apps/client`; the build output is `apps/studio/dist`.

## Layout

- `src/conversation`: the persistent layer — bare empty state, timeline, markdown, tool activity, approvals, plan review, attachments, composer, run state.
- `src/surfaces`: summoned surfaces. `frame.tsx` is the shared panel/sheet/stage/command shell; `content/` holds the built-in surfaces; `content/index.ts` exports the registry entries.
- `src/runtime`: surface stack (`surfaces.tsx`), mode routing helpers (`router.ts`), mode projection (`mode.ts`), Studio appearance (`appearance.ts`), command center, and the UI-plugin bridge (`plugin-surfaces.ts`).
- `src/ui`: icons, session bar, toasts, error boundary.
- `src/styles`: paper-white/neutral tokens, base, frame shell, conversation and surface styles.

## Run

```sh
# host on 4173; the studio dev server proxies /api and /ui-plugins to it
npm run web:serve -- --port 4173
npm run studio            # Vite on 5173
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

- **UI intent**: for “看会话 / 打开文件 / 看任务 / 看用量 / 打开设置” the router returns `ui.open-surface` and the composer opens that surface instead of sending a message; “清空会话” returns `ui.clear-sessions`, which renders an inline two-word confirmation above the composer (no sheet); “新建会话” returns `ui.new-session`; “现在是什么模式” returns `ui.inspect-mode` and opens the 当前方式 card.
- **Mode**: a pinned mode routes zero times and sends in that mode. The pin is read from the host session header (`GET /api/session`, per requested session) right before each idle send, not from the sessions list, so a pin set by another client or left by a previous page applies. Without a pin the session follows its switch policy (`switchPolicy` in the session header, otherwise the host default; `hostd --switch-policy`, default `hybrid`); the UI delivers Hybrid only and shows a `dynamic` value as “等同 Hybrid（未实现）” — there is no policy switch and no queue-participation behaviour. The host only offers modes its current harness can satisfy (`GET /api/modes` reports `routable`); a routed mode outside that set is treated as a routing failure. With no open session the routed mode becomes the draft mode and the session is created with it; with an open session the composer compares the routed mode with the host header's mode and sends directly when they match, otherwise it calls `POST /api/session/mode` with `pin: false` for the requested session, waits for the rebuilt harness, then sends. The host creates the new harness before releasing the old one, so a failed switch leaves the session usable; a failed switch or routing keeps the input and shows the host's error. Queued messages (`Enter` while running, `POST /api/session/queue`) never re-route; they become their own turn in the session's mode. A routing change shows one line above the composer (`方式换成 <name>：<reason>`, no mode id). An explicit switch in the 当前方式 card also pins that mode; “跟随系统选择” clears the pin. Pin and policy live in the session header, never in a second local store.

A routing failure is shown as the host's own error with a retry; the message is not sent and no mode is silently assumed. The same applies when the router names a mode outside the host's routable set, and when the mode switch itself fails — the session keeps serving its old harness. While a run is active, `Enter` still queues (`POST /api/session/queue`), `⌘↵`/`Ctrl ↵` injects into the current turn (`POST /api/session/steer`), and the stop control cancels the run. Clearing sessions is destructive: `DELETE /api/sessions` removes every saved session in the current home and starts a fresh one; it requires idle and the inline confirmation.

## Surfaces

Everything except the dialog is a `SurfaceDef`:

- `panel` — right-side surface (files, tasks, usage, trace, subagents)
- `sheet` — centered surface (sessions, extensions, settings, 当前方式)
- `stage` — full-canvas surface (plugin `stage` rows)
- `command` — the command center; an action search, not the primary door

The first screen is the composer and a weak Enter hint; `⌘K` still opens the command center as a shortcut, but it is not taught on the empty state. `⌘,` opens settings, `⌘I` opens 当前方式, `esc` closes the top surface.

UI plugins are the second supply line: each row in `GET /ui-plugins/boot.json` becomes a surface (`plugin:<rowId>`): `stage` → stage, `overlay` → sheet, `inspector` → panel. Plugins are loaded lazily through the shared Cordis host (`@new-harness/client-ui-plugin-host`) and hot-swap by `entry.rev`; a release change reloads the page.

## Appearance

The Studio keeps its own appearance (`harness.studio.appearance`): paper-white by default, neutral dark as the alternative, no blue glow or gradient. `src/runtime/appearance.ts` is the single writer of `data-theme` / `data-motion`; surfaces and the command center read it rather than the legacy workbench theme.

## Data honesty

Surfaces only render what the host reports: sessions, modes, models, files, tasks, jobs, usage, trace, subagents, plugins and the profile rows. Operations the backend does not expose (settings write, terminal, single-session rename/delete, turn retry, free-text approval answers) have no UI; clearing every session is available through the inline confirmation. Errors show the server's own message; empty states say what is missing instead of inventing data.

## Checks

```sh
npm run check --workspace @new-harness/studio
npm run build --workspace @new-harness/studio
```

The visual contract is verified in the browser against a real host; `apps/client`'s model-row tests and the plugin-host contract tests cover the shared pieces.
