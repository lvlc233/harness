# @new-harness/client

The workspace UI: React 19 + Vite. The build output (`dist/`) is served by `apps/web`.

## Layout

- `src/app`: host entry (`main.tsx`, `App.tsx`); layout, state, and content-area assembly only.
- `src/ui`: UI row assembly. `rows.ts` (row types and `resolveRows`), `defaults.ts` (default rows), `UiSlot.tsx` (renders a slot, one ErrorBoundary per row), `overrides.ts` (`/ui.rows.json`), `useUiRows.ts` (assembles default rows → plugin rows → `/ui.rows.json` overrides).
- `src/styles`: global styles, imported once by `main.tsx`.
- `public/ui.rows.example.json`: row override example; only takes effect when renamed to `ui.rows.json`.

The screens themselves live in `packages/client-ui/*`: `core` (store, types, `/api` runtime), `kit` (dialogs and primitives), `shell` (chrome), plus `chat`, `inspector`, `files`, `tasks`, `insights`, `extensions`, `settings`, `terminal`, `palette`.

## UI rows

Content areas are assembled by mount point; a `slot` is one of `stage` (main area), `overlay` (floating panels), or `inspector` (right panel). Each `client-ui` package exports `manifest = { id, slot, component }`; `resolveRows` supports overriding by id, removing with `disabled`, swapping with `use` (another registered row's component), and `order`.

## UI plugins

A plugin is a package directory under `<home>/ui-plugins/<dir>/` with `package.json` and `client.js` (ESM). The host scans the directory and composes a boot graph at `GET /ui-plugins/boot.json`: entries sorted by `inject` topology, with missing/cyclic/disabled plugins removed and reported under `warnings`. The page reads the graph and lazy-loads each `client.js` at first render.

```json
{
  "name": "@local/ui-hello",
  "newHarness": {
    "client": {
      "platform": "web",
      "inject": ["@new-harness/client-ui-core"],
      "rows": [{ "id": "hello", "slot": "stage", "title": "Hello" }]
    }
  },
  "exports": { "./client": "./client.js" }
}
```

```js
export default function apply(api) {
  return { render: { hello: (props) => api.h('div', null, 'hello') } }
}
```

`apply(api)` runs once per plugin, inside its own Cordis fiber. `api` is `{ React, h, Fragment, modules, ctx, provide, get, effect }`:

- `ctx` is the plugin's real Cordis context; `provide/get/effect` proxy to `ctx.provide/ctx.get/ctx.effect`, so unloading the fiber cascades services away and runs effect cleanups. A plugin can declare service-level dependencies itself with `ctx.inject([...], cb)`.
- `modules` is a fixed shared table (`react`, `react-dom`, `react-dom/client`); a plugin lists the ones it needs in `newHarness.client.external` and is skipped when one is missing.
- `provide(name, value)` / `get(name)` are Cordis services; plugins listed in `inject` are applied first.
- the return value is `{ render: { [rowId]: (props) => ReactNode }, dispose? }`; `dispose` and the optional `newHarness.client.styles` links are registered as fiber effects and removed on unload.

Hot swap: the host pushes a new revision over `GET /ui-plugins/events` (SSE). The page diffs entries by `id` and `entry.rev`: new plugins just register rows, changed ones `await fiber.dispose()` (cascading effects/services/styles) and are re-applied, removed ones lose their fiber and rows. A different `release` (host `version` + `commit`) triggers a full page reload instead of a hot swap; a failed sync reloads as a fallback. A row with an existing id replaces the built-in row; new ids are appended, and `ui.rows.json` still applies on top. Disable a plugin with `<home>/ui-plugins/config.json` (`{ "disabled": ["@local/ui-hello"] }`). Plugins are trusted local code — loading a module executes it; the protocol has no sandbox.

## Development

```sh
npm run build:client          # from the repo root: tsc + vite build
npm run web                   # build, then start the host
npm run web:serve             # skip the build and serve the existing dist
```
