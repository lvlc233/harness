/**
 * Negative-path tests for the export-documentation gate
 * (`scripts/verify-export-jsdoc.ts`). Each fixture is a throwaway project root
 * whose `packages/group/fix/src/` holds the exported API under test.
 */

import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { collectExportJsdocViolations } from '../../../../scripts/verify-export-jsdoc.ts'

const roots: string[] = []

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true })
})

/**
 * Create one fixture project root.
 * @param files - `src/`-relative paths mapped to file contents.
 * @returns the fixture project root.
 */
function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'export-jsdoc-'))
  roots.push(root)
  for (const [rel, content] of Object.entries(files)) {
    const absolute = join(root, 'packages', 'group', 'fix', 'src', rel)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, content)
  }
  return root
}

test('accepts a fully documented API', () => {
  const root = fixture({
    'index.ts': `
/**
 * A documented interface.
 */
export interface Shape {
  /** Width in pixels. */
  width: number
}

/** A documented type. */
export type Kind = 'a' | 'b'

/** A documented constant. */
export const LIMIT = 10

/**
 * Add one to a count.
 * @param n - the count to bump.
 * @returns the count plus one.
 */
export function bump(n: number): number { return n + 1 }

/** A documented class. */
export class Counter {
  /**
   * Increment the counter.
   * @param by - amount to add.
   * @returns the new total.
   */
  add(by: number): number { return by }
}
`,
  })
  assert.deepEqual(collectExportJsdocViolations(root), [])
})

test('flags an exported declaration with no JSDoc', () => {
  const root = fixture({ 'index.ts': 'export interface Bare { value: number }\n' })
  const violations = collectExportJsdocViolations(root)
  assert.equal(violations.length, 1)
  assert.match(violations[0]!, /exported interface 'Bare' has no JSDoc\./)
})

test('flags a missing @param and a missing @returns', () => {
  const root = fixture({
    'index.ts': `
/**
 * Adds two numbers.
 */
export function add(a: number, b: number): number { return a + b }
`,
  })
  const violations = collectExportJsdocViolations(root)
  assert.deepEqual(violations.map((violation) => violation.replace(/^\S+\s/, '')), [
    "exported function 'add' is missing @param a.",
    "exported function 'add' is missing @param b.",
    "exported function 'add' is missing @returns (return type: number).",
  ])
})

test('flags tags-only JSDoc with no description prose', () => {
  const root = fixture({
    'index.ts': `
/**
 * @param n - the count.
 */
export function bump(n: number): void { void n }
`,
  })
  const violations = collectExportJsdocViolations(root)
  assert.equal(violations.length, 1)
  assert.match(violations[0]!, /has no description prose above its block tags\./)
})

test('flags a public class method with no JSDoc', () => {
  const root = fixture({
    'index.ts': `
/** A documented class. */
export class Counter {
  add(by: number): number { return by }
}
`,
  })
  const violations = collectExportJsdocViolations(root)
  assert.equal(violations.length, 1)
  assert.match(violations[0]!, /exported class 'Counter' method 'add' has no JSDoc\./)
})

test('skips re-exports and declare-module augmentation bodies', () => {
  const root = fixture({
    'index.ts': "export * from './other.ts'\nexport type { Shape } from './shape.ts'\n",
    'other.ts': `
declare module 'cordis' {
  interface Context {
    flag: boolean
  }
}
export {}
`,
    'shape.ts': `
/** A documented shape. */
export interface Shape {
  /** Width in pixels. */
  width: number
}
`,
  })
  assert.deepEqual(collectExportJsdocViolations(root), [])
})

