/**
 * Export-documentation gate for `src/**`: every exported declaration needs a
 * JSDoc block with description prose above its tags, and every exported
 * function, exported callable const, and public class method needs one
 * `@param` per parameter plus `@returns` when it returns a value.
 *
 * The walk is syntax-only (`ts.createSourceFile`), so it needs no type checker
 * or configured program. It intentionally skips what cannot be attributed to a
 * declaration in the file being read: `export *` and `export { ... }`
 * re-exports (the defining module is checked on its own) and `declare module`
 * augmentation bodies (those declare contracts elsewhere).
 *
 * @module scripts/verify-export-jsdoc
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'

/** JSDoc facts extracted from one leading block comment. */
interface DocBlock {
  /** Comment body lines with the leading `*` marker removed. */
  readonly lines: readonly string[]
  /** Parameter names named by `@param` tags, in tag order. */
  readonly params: readonly string[]
  /** Whether an `@returns` (or `@return`) tag is present. */
  readonly returns: boolean
}

/**
 * Read the JSDoc block immediately above one declaration.
 * @param text - the file's full text.
 * @param node - the declaration whose leading comments are inspected.
 * @returns the parsed block, or undefined when no `/** ... *\/` comment leads it.
 */
function leadingDoc(text: string, node: ts.Node): DocBlock | undefined {
  const ranges = ts.getLeadingCommentRanges(text, node.getFullStart())
  if (ranges === undefined) return undefined
  for (let index = ranges.length - 1; index >= 0; index -= 1) {
    const range = ranges[index]
    if (range === undefined) continue
    const raw = text.slice(range.pos, range.end)
    if (raw.startsWith('/**')) return parseDoc(raw)
  }
  return undefined
}

/**
 * Split one raw JSDoc comment into body lines and tags.
 * @param raw - the comment text including its `/**` and `*\/` delimiters.
 * @returns the parsed documentation block.
 */
function parseDoc(raw: string): DocBlock {
  const body = raw.slice('/**'.length, raw.endsWith('*/') ? -('*/'.length) : undefined)
  const lines = body.split(/\r?\n/).map((line) => line.replace(/^\s*\* ?/, '').trimEnd())
  const params: string[] = []
  let returns = false
  for (const line of lines) {
    const param = /^@param\s+([A-Za-z_$][\w$]*)/.exec(line)
    if (param?.[1] !== undefined) params.push(param[1])
    if (/^@returns?\b/.test(line)) returns = true
  }
  return { lines, params, returns }
}

/**
 * Whether the block carries description prose above its first block tag.
 * @param doc - the parsed block, if any.
 * @returns true when at least one non-empty line precedes the tags.
 */
function hasDescription(doc: DocBlock | undefined): boolean {
  if (doc === undefined) return false
  for (const line of doc.lines) {
    if (line.startsWith('@')) return false
    if (line.trim() !== '') return true
  }
  return false
}

/**
 * Whether a declared result must be documented with `@returns`. An
 * unannotated return fails closed: the gate cannot prove it is void.
 * @param type - the declaration's return type annotation, if any.
 * @returns true when a `@returns` tag is required.
 */
function returnsValue(type: ts.TypeNode | undefined): boolean {
  if (type === undefined) return true
  const text = type.getText().replace(/\s+/g, '')
  return !/^(void|undefined|never)$/.test(text) && !/^Promise<(void|undefined|never)>$/.test(text)
}

/**
 * Check description prose for one labeled declaration.
 * @param where - the offender label violations open with.
 * @param doc - the declaration's parsed JSDoc block.
 * @param violations - the list violations append to.
 * @returns true when description prose is present.
 */
function checkDescribed(where: string, doc: DocBlock | undefined, violations: string[]): boolean {
  if (doc === undefined) {
    violations.push(`${where} has no JSDoc.`)
    return false
  }
  if (!hasDescription(doc)) {
    violations.push(`${where} has no description prose above its block tags.`)
    return false
  }
  return true
}

/**
 * Check the function contract of one callable signature.
 * @param where - the offender label violations open with.
 * @param doc - the declaration's parsed JSDoc block.
 * @param parameters - the callable's parameter list.
 * @param returnType - the callable's return type annotation, if any.
 * @param sf - the source file the callable lives in (for parameter text).
 * @param violations - the list violations append to.
 */
function checkCallable(
  where: string,
  doc: DocBlock | undefined,
  parameters: readonly ts.ParameterDeclaration[],
  returnType: ts.TypeNode | undefined,
  sf: ts.SourceFile,
  violations: string[],
): void {
  if (!checkDescribed(where, doc, violations)) return
  const documented = doc === undefined ? [] : [...doc.params]
  for (const parameter of parameters) {
    if (ts.isIdentifier(parameter.name) && parameter.name.text === 'this') continue
    const name = parameter.name.getText(sf)
    if (documented.includes(name)) continue
    violations.push(`${where} is missing @param ${name}.`)
  }
  const names = parameters.map((parameter) => parameter.name.getText(sf))
  for (const name of documented) {
    if (name !== 'this' && !names.includes(name)) {
      violations.push(`${where} has a stale @param ${name}; no such parameter.`)
    }
  }
  if (returnsValue(returnType) && doc?.returns !== true) {
    const label = returnType === undefined ? 'inferred' : returnType.getText(sf)
    violations.push(`${where} is missing @returns (return type: ${label}).`)
  }
}

/**
 * Whether one class member is private or protected (including `#name`).
 * @param member - the class element to classify.
 * @returns true when the member is not public API.
 */
function isNonPublic(member: ts.ClassElement): boolean {
  const name = 'name' in member ? member.name : undefined
  if (name !== undefined && ts.isPrivateIdentifier(name)) return true
  const modifiers = ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined
  return modifiers?.some(
    (modifier) =>
      modifier.kind === ts.SyntaxKind.PrivateKeyword
      || modifier.kind === ts.SyntaxKind.ProtectedKeyword,
  ) ?? false
}

/**
 * Check one exported class: class prose plus the function contract of every
 * public method. Constructors, accessors, and properties carry no own
 * signature and are not checked here.
 * @param stmt - the exported class declaration.
 * @param where - the offender label prefix.
 * @param sf - the source file the class lives in.
 * @param violations - the list violations append to.
 */
function checkClass(
  stmt: ts.ClassDeclaration,
  where: string,
  sf: ts.SourceFile,
  violations: string[],
): void {
  checkDescribed(where, leadingDoc(sf.text, stmt), violations)
  for (const member of stmt.members) {
    if (!ts.isMethodDeclaration(member)) continue
    if (isNonPublic(member)) continue
    const name = member.name.getText(sf)
    checkCallable(
      `${where} method '${name}'`,
      leadingDoc(sf.text, member),
      member.parameters,
      member.type,
      sf,
      violations,
    )
  }
}

/**
 * Peel wrappers that define no API of their own so a wrapped function
 * expression is still recognized as callable.
 * @param expression - the expression to unwrap.
 * @returns the innermost non-wrapper expression.
 */
function unwrapExpression(expression: ts.Expression): ts.Expression {
  let inner = expression
  while (
    ts.isParenthesizedExpression(inner)
    || ts.isAsExpression(inner)
    || ts.isSatisfiesExpression(inner)
    || ts.isNonNullExpression(inner)
    || ts.isTypeAssertionExpression(inner)
  ) inner = inner.expression
  return inner
}

/**
 * Check one exported variable statement and each of its declarators.
 * @param stmt - the exported variable statement.
 * @param where - the offender label prefix.
 * @param sf - the source file the statement lives in.
 * @param violations - the list violations append to.
 */
function checkVariable(
  stmt: ts.VariableStatement,
  where: string,
  sf: ts.SourceFile,
  violations: string[],
): void {
  const doc = leadingDoc(sf.text, stmt)
  for (const declaration of stmt.declarationList.declarations) {
    const name = declaration.name.getText(sf)
    const at = `${where} const '${name}'`
    if (declaration.type !== undefined && ts.isFunctionTypeNode(declaration.type)) {
      checkCallable(at, doc, declaration.type.parameters, declaration.type.type, sf, violations)
      continue
    }
    if (declaration.initializer === undefined) {
      checkDescribed(at, doc, violations)
      continue
    }
    const init = unwrapExpression(declaration.initializer)
    if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
      checkCallable(at, doc, init.parameters, init.type, sf, violations)
      continue
    }
    checkDescribed(at, doc, violations)
  }
}

/**
 * Walk one source file and collect documentation violations for its exports.
 * @param rel - the file path shown in violation messages.
 * @param sf - the parsed source file.
 * @param violations - the list violations append to.
 */
function checkSourceFile(rel: string, sf: ts.SourceFile, violations: string[]): void {
  for (const stmt of sf.statements) {
    if (ts.isModuleDeclaration(stmt)) continue // `declare module 'cordis'` augmentation
    if (ts.isExportDeclaration(stmt)) continue // `export *` / `export { ... } from ...`
    if (ts.isExportAssignment(stmt)) continue // `export default` expression
    const modifiers = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined
    const exported = modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false
    if (!exported) continue

    const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1
    const at = `${rel}:${line}`
    const doc = leadingDoc(sf.text, stmt)
    if (ts.isFunctionDeclaration(stmt)) {
      const name = stmt.name?.text ?? 'default'
      checkCallable(`${at} exported function '${name}'`, doc, stmt.parameters, stmt.type, sf, violations)
      continue
    }
    if (ts.isClassDeclaration(stmt)) {
      const name = stmt.name?.text ?? 'default'
      checkClass(stmt, `${at} exported class '${name}'`, sf, violations)
      continue
    }
    if (ts.isInterfaceDeclaration(stmt)) {
      checkDescribed(`${at} exported interface '${stmt.name.text}'`, doc, violations)
      continue
    }
    if (ts.isTypeAliasDeclaration(stmt)) {
      checkDescribed(`${at} exported type '${stmt.name.text}'`, doc, violations)
      continue
    }
    if (ts.isEnumDeclaration(stmt)) {
      checkDescribed(`${at} exported enum '${stmt.name.text}'`, doc, violations)
      continue
    }
    if (ts.isVariableStatement(stmt)) {
      checkVariable(stmt, at, sf, violations)
      continue
    }
  }
}

/**
 * Collect every `.ts` file under `<root>/packages/<group>/<pkg>/src`, in
 * stable path order.
 * @param root - the scan root.
 * @returns paths relative to `root`, using `/` separators.
 */
function sourceFiles(root: string): string[] {
  const found: string[] = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name)
      if (entry.isDirectory()) walk(absolute)
      else if (entry.isFile() && entry.name.endsWith('.ts')) {
        const rel = relative(root, absolute).split(sep).join('/')
        if (rel.includes('/src/')) found.push(rel)
      }
    }
  }
  walk(join(root, 'packages'))
  return found.sort()
}

/**
 * Walk every TypeScript file under `packages/<group>/<pkg>/src` and collect documentation
 * violations for its exports. Returns findings instead of throwing so tests
 * can assert on the list; the CLI entry turns a non-empty list into exit 1.
 * @param root - the project root to scan; tests pass a fixture directory.
 * @returns every violation, in file order, one human-readable line each.
 */
export function collectExportJsdocViolations(root: string = resolve(import.meta.dirname, '..')): string[] {
  const violations: string[] = []
  for (const rel of sourceFiles(root)) {
    const text = readFileSync(resolve(root, rel), 'utf8')
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true)
    checkSourceFile(rel, sf, violations)
  }
  return violations
}

/** CLI entry: list every violation and exit 1, or confirm a documented API. */
function main(): void {
  const violations = collectExportJsdocViolations()
  if (violations.length === 0) {
    console.log('verify-export-jsdoc: every export under packages/**/src is documented.')
    return
  }
  console.error(`verify-export-jsdoc: ${violations.length} JSDoc completeness violation(s):`)
  for (const violation of violations) console.error(`  ${violation}`)
  process.exit(1)
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) {
  main()
}
