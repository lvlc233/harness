# @new-harness/client

The workspace UI: React 19 + Vite. The build output (`dist/`) is served by `apps/web`.

## Layout

- `src/app`: host entry (`main.tsx`, `App.tsx`); layout, state, and content-area assembly only.
- `src/ui`: UI row assembly. `rows.ts` (row types and `resolveRows`), `defaults.ts` (default rows), `UiSlot.tsx` (renders a slot, one ErrorBoundary per row), `overrides.ts` (`/ui.rows.json`), `plugins.ts` (runtime plugins from `/ui-plugins/`).
- `src/styles`: global styles, imported once by `main.tsx`.
- `public/ui.rows.example.json`: row override example; only takes effect when renamed to `ui.rows.json`.

The screens themselves live in `packages/client-ui/*`: `core` (store, types, `/api` runtime), `kit` (dialogs and primitives), `shell` (chrome), plus `chat`, `inspector`, `files`, `tasks`, `insights`, `extensions`, `settings`, `terminal`, `palette`.

## UI rows

Content areas are assembled by mount point; a `slot` is one of `stage` (main area), `overlay` (floating panels), or `inspector` (right panel). Each `client-ui` package exports `manifest = { id, slot, component }`; `resolveRows` supports overriding by id, removing with `disabled`, swapping with `use` (another registered row's component), and `order`.

## UI plugins

ESM files under `<home>/ui-plugins/*.js` are served at `/ui-plugins/` by `apps/web`. At boot the page reads `/ui-plugins/index.json` and imports each module at runtime. A plugin default-exports:

```js
export default {
  id: 'hello',
  rows: [{
    id: 'hello',
    slot: 'stage',
    title: 'Hello',
    render: (props, api) => api.h('div', null, 'hello'),
  }],
}
```

`api` is `{ React, h, Fragment }` (the host's React 19, so plugins do not bundle their own copy). A row with an existing id replaces the built-in row; new ids are appended. A plugin that fails to load is skipped with a warning and does not affect the page. Plugins are trusted local code — loading a module executes it; the protocol has no sandbox.

## Development

```sh
npm run build:client          # from the repo root: tsc + vite build
npm run web                   # build, then start the host
npm run web:serve             # skip the build and serve the existing dist
```
