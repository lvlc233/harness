# @new-harness/web

English | [中文](README.zh.md)

## Summary

A web host for the harness: a static client (`src/client.html`), the `@new-harness/host-api` routes, and a `SessionHost` that can switch sessions. It reuses `createHarness` from `@new-harness/base`; the server owns no page markup.

## Usage

```sh
npm run web
npm run web -- --port 4173 --cwd ./project --home ./.harness
npm run web -- --preset coder --yes
```

Open the printed URL. `Ctrl+C` stops the server and disposes the harness. With a token configured, open `<url>/?token=<secret>` so the page can authorize its API calls.

## API

- `GET /` — inline chat page;
- `GET /api/subagents`, `POST /api/subagents/stop` — active child agents and stop;
- `GET/POST /api/subagents/mode` — default child preset;
- `GET /api/modes`, `POST /api/modes` — mode list/editor;
- `POST /api/chat` with `{ "message": "..." }` — `text/event-stream`:
  - `delta { text }` — streaming assistant text;
  - `tool { name }` — a tool call;
  - `tool-result { content, isError }` — the result;
  - `error { message }` — turn failure;
  - `done { sessionId }`.

One message is processed at a time; a second concurrent POST gets `409`.

## Options

| Option | Meaning |
|---|---|
| `--port <n>` | listen port, default 4173, 0 = random |
| `--home <dir>` | harness home, default `.harness` |
| `--cwd <dir>` | working directory for tools |
| `--model <name>` | model, default `deepseek-chat` |
| `--preset <name>` | system prompt preset |
| `--title <text>` | session title |
| `--yes` | allow shell commands without approval (default deny) |
| `--token <secret>` | require `Authorization: Bearer`; also `HARNESS_WEB_TOKEN` |

## Known Limitations

- Single session, single user, no auth; binds `127.0.0.1` by default.
- No approval UI; shell is denied unless `--yes`.
- No `ask_user`; there is no dialog.
- `TAVILY_API_KEY` enables `web_search` when the server starts.
- No session picker or resume button.
- Disconnecting cancels the turn, but the page does not reconnect automatically.
