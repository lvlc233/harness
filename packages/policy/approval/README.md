---
description: "Command approval rules: deny matches win, allow matches next, otherwise a fallback decision. The policy decides; the host asks or executes."
kind: "package-reference"
---

# @new-harness/approval-policy

English | [中文](README.zh.md)

## Summary

PolicyApprovalProvider adapts this policy to ctx.approval; the pure createApprovalPolicy function remains available.

`@new-harness/approval-policy` turns a command line into `allow`, `deny`, or `ask`. Rules are regular expressions; every `deny` rule is checked first, then every `allow` rule, and the fallback (default `ask`) applies when nothing matches. The policy does not execute commands or prompt users; the host maps `ask` to its own prompt.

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

```text
import { createApprovalPolicy } from '@new-harness/approval-policy'

const policy = createApprovalPolicy({
  allow: [/^git (status|diff)\b/, /^npm test$/],
  deny: [/rm -rf/],
  fallback: 'ask',
})

policy.decide('git status --short') // 'allow'
policy.decide('rm -rf /')           // 'deny'
policy.decide('curl example.com')   // 'ask'
```

CLI:

```sh
npm run chat -- --allow "^git (status|diff)" --deny "rm -rf"
```

`--yes` sets the fallback to `allow`; explicit `--deny` rules still win.

## Understand the implementation

Rules are tested against the raw command string with `RegExp.test`. `deny` rules are evaluated before `allow`, so a broad allow cannot override an explicit deny. The fallback is returned unchanged when no rule matches. The policy is a pure object with one method; there is no state, no I/O, and no rule ordering beyond deny/allow groups.

## Further Exploration

- [`@new-harness/tool-shell`](../../shell/tool-shell/README.md) — the tool whose approval hook consumes these decisions.
- [`@new-harness/cli`](../../../apps/cli/README.md) — maps `ask` to a `y/N` prompt.

## Model Experience

### What the model sees

Nothing directly. The model sees the shell result; the policy only decides whether the command runs or is rejected.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Raw-string regex.** No shell parsing, quoting awareness, or argument normalization; `node -v` and `node   -v` are different.
- **No path or cwd scope.** Rules match the whole command line only.
- **No persistence.** Rules come from host code or a preset's `approval` block; there is no standalone approval config file.
- **No rule explanation.** A denial is a plain rejection; the model is not told which rule fired.
- **Regex risk.** A poorly written pattern can match more than intended.

## Dev Note

The package is a decision function, not an approval UI. Keeping it pure lets the CLI, a future Web host, and tests share the same rule semantics while each owns its prompt.
