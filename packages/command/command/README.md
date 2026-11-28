---
description: "Slash commands from <home>/commands/*.md: load templates, expand $ARGUMENTS, and find by name."
kind: "package-reference"
---

# @new-harness/command

English | [中文](README.zh.md)

## Summary

`@new-harness/command` loads prompt templates from `<home>/commands/<name>.md`. Each file may start with front matter containing `description`; the body is the prompt. `$ARGUMENTS` is replaced with the user's text, or appended when the template has no placeholder. Commands are plain files, not code.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

`<home>/commands/review.md`:

```text
---
description: Review a file
---
Review $ARGUMENTS carefully.
```

```text
import { expandCommand, findCommand, loadCommands } from '@new-harness/command'

const commands = await loadCommands(home)
const command = findCommand(commands, 'review')
if (command !== undefined) console.log(expandCommand(command, 'src/a.ts'))
```

CLI: `/review src/a.ts`, `/commands` lists them.

## Understand the implementation

`loadCommands` reads `.md` files, validates names against a safe pattern, parses optional `---` front matter, skips empty bodies, and sorts by name. `expandCommand` replaces every `$ARGUMENTS`; without the placeholder it appends non-empty arguments after a blank line. `findCommand` is a linear lookup.

## Further Exploration

- [`@new-harness/cli`](../../../apps/cli/README.md) — slash-command handling.
- [`@new-harness/preset`](../../preset/preset/README.md) — system prompt presets, a different layer.

## Model Experience

### What the model sees

Only the expanded prompt as a normal user message; it does not know a slash command was used.

### Token effect

The template replaces the typed text; arguments are included once.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Text templates only.** No tool calls, scripts, or variables other than `$ARGUMENTS`.
- **No namespacing.** Command names are global per home.
- **No argument parsing.** Everything after the name is one string.
- **No validation of unknown placeholders.** Other `$NAME` tokens stay literal.
- **Manual discovery.** No autocomplete; `/commands` lists.

## Dev Note

Commands are files so users can add them without rebuilding the CLI. The package only parses and expands; the CLI decides when a slash command is recognized.
