---
description: "Type-only nominal brands for strings and numbers: `Branded`, `BrandedNumber`, `brandString()`, and `brandNumber()`, with no service, no runtime state, and no dependencies."
kind: "package-reference"
---

# @new-harness/brand

English | [中文](README.zh.md)

## Summary

`@new-harness/brand` makes structurally identical values non-interchangeable at the type level: a record id cannot be passed where a call id is expected, and a tick count cannot be passed where a price is expected. It exports two types, `Branded<B>` and `BrandedNumber<B>`, and two constructors, `brandString<T>()` and `brandNumber<T>()`, which apply a brand without wrapping anything — the value at runtime is exactly the string or number that went in. The package has no service, no context binding, no runtime state, and no dependencies. The brand lives only in the type system, and the value stays the primitive it was, so code that handles the primitive keeps working.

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

There is nothing to mount: the package provides no service and no context key, so a consumer imports the constructor and the type directly, and the only export entry is `./src/index.ts`.

### Brand a string

The owning package declares the alias and exports it; the constructor exists only to hand a plain string that type.

```text
import { brandString } from '@new-harness/brand'
import type { Branded } from '@new-harness/brand'

type AccountId = Branded<'AccountId'>

const id: AccountId = brandString<AccountId>('acc-1')
id === 'acc-1'        // true: nothing is wrapped
typeof id             // 'string'

const bare: AccountId = 'acc-2' // type error: a bare string is not an AccountId
```

`brandString()` accepts `string | T`, so a value that already carries the brand can be passed through unchanged.

### Brand a number

```text
import { brandNumber } from '@new-harness/brand'
import type { BrandedNumber } from '@new-harness/brand'

type Tick = BrandedNumber<'Tick'>

const tick: Tick = brandNumber<Tick>(42)
tick === 42                        // true
brandNumber<Tick>(tick) === tick   // already-branded values pass through
```

### Ownership: who declares a brand

The package owns no domain value. Each owning package declares its own alias from `Branded` and calls the constructor where a raw string enters the domain — `@new-harness/record` declares `RecordId` and `CallId`, `@new-harness/agent` declares `AgentId`. Today the brand string equals the alias name (`Branded<'RecordId'>`), which keeps an id type readable in editor hints and error messages.

Declaring the same brand string in two unrelated packages recreates the confusion the package removes: two `Branded<'UserId'>` declarations are the same type, so the domain boundary has to be drawn by naming, not by modules.

### Where the brand stops

The constructor does not validate. `brandString<AccountId>('')` compiles, and nothing checks that the string came from the account system. A brand is the owner's claim about provenance; the owner is what enforces it.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The mechanism is a phantom property on the primitive. `src/index.ts` declares one ambient symbol and intersects it into the primitive:

```text
type Branded<B extends string>       = string & { readonly [BRAND]: B }
type BrandedNumber<B extends string> = number & { readonly [BRAND]: B }
```

`declare const BRAND: unique symbol` emits no JavaScript. Nothing exports it, nothing assigns it, and no value can carry a property under it, so the property is unconstructible and the only way to obtain the type is through the constructors. That is what makes the brand nominal while the value stays a primitive.

### The constructors are identity functions

Both constructors are a single type assertion:

```text
brandString<T>(value) { return value as T }
brandNumber<T>(value) { return value as T }
```

Input and output are the same reference, the same length, the same numeric precision. There is no parsing, trimming, freezing, cloning, or allocation. A brand adds nothing to the value and takes nothing away; at runtime it is invisible.

### Invariants

- A branded value is always the primitive it was constructed from; there is no wrapper object to unwrap.
- Nothing global is involved: no registry, no symbol table, no state that a second import could disagree with.
- The type disappears at emit, so no runtime check can ask whether a value is branded.
- Branding is one-way: `brandString()` and `brandNumber()` brand, neither strips a brand, and none of the four exports validates anything.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `Branded`, `BrandedNumber`, `brandString`, `brandNumber`, and the module-private `BRAND` symbol |
| [`tests/brand.spec.ts`](tests/brand.spec.ts) | The four contracts: string identity, number identity, re-branding, and cross-brand rejection |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The public surface is four exports; read these when the contract above is not enough.

- [`src/index.ts`](src/index.ts) — 35 lines, no imports; the whole package is the type declaration and the two casts.
- [`tests/brand.spec.ts`](tests/brand.spec.ts) — the runtime assertions plus the two `@ts-expect-error` lines that guard nominal separation. The type errors are enforced by `npm run check`, not by the test run.
- [DSH reference implementation](../../../../deepseek-harness/packages/util/brand/README.md) — the equivalent package in the reference implementation.

-----

<a id="model-experience"></a>
## Model Experience

This package has no model path. It can only change the type of a string or a number before that value enters one.

### What the model sees

Nothing. A branded value is the same primitive a provider would serialize; the brand is erased before any message is built. The package adds no field to a message, a prompt, or a tool schema.

### Token effect

None. Branding adds no characters, no wrapper, and no metadata; the string keeps the length the owner gave it, and the number keeps its value.

### KV Cache effect

None. Nothing here touches a prompt prefix, a message array, or a request.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

These are current constraints of the type contract, not a task backlog.

- **A brand is an assertion, not a check.** `brandString<AccountId>(input)` accepts every string; nothing verifies provenance, and validation belongs to the owning package.
- **No runtime marker.** The brand is erased, so `typeof`, equality, and `JSON.stringify` see only the primitive, and no function can answer "is this branded".
- **Strings and numbers only.** There is no branded boolean, object, or symbol; an object-shaped id has to carry a branded string inside it.
- **Nothing is generated.** The package never mints an id; `record-<n>`-style allocation belongs to the owning service.
- **No parsing or formatting.** There is no converter back to the raw form and no format check; a brand says nothing about what the string looks like.
- **Brand identity follows the declaration site.** Two installed copies each declare their own `BRAND` symbol, so an alias declared against the second copy is a distinct type even though the runtime values still compare equal.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate; these four exports are documented with `@param`/`@returns` like every other export under `packages/**/src`.
- `npm test` — runs `tsx --test "packages/**/tests/*.spec.ts"`; this package's four tests assert identity and re-branding at runtime.
- `package.json` has no `dependencies` and no `peerDependencies`; the only export is `./src/index.ts`, and there is no build step.

The package is deliberately the smallest one in the repository. If a consumer reaches for a runtime helper — validation, a registry, a formatter — the answer is usually that the owning package should do it, because a shared brand runtime would become a coupling point between every domain.

</details>
