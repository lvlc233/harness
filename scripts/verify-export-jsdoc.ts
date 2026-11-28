/**
 * `src/**` 的导出注释门禁：每个导出声明都需要一个 JSDoc 块，且块内标签上方
 * 要有描述性文字；每个导出函数、导出的可调用常量与公共类方法，需要为每个
 * 参数各写一个 `@param`，并在有返回值时写 `@returns`。
 *
 * 遍历只做语法层（`ts.createSourceFile`），因此不需要类型检查器或配置好的
 * program。它会刻意跳过无法归属到所读文件内声明的部分：`export *` 与
 * `export { ... }` 再导出（定义模块会单独检查），以及 `declare module`
 * 增强体（它们声明的是别处的契约）。`packages/client-ui` 是浏览器 UI 包，
 * 导出即组件与模块，不构成本门禁要求的包 API，交给 client 项目的 tsc 与
 * 页面验收。
 *
 * @module scripts/verify-export-jsdoc
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'

/** 从一个前置块注释里提取出的 JSDoc 事实。 */
interface DocBlock {
  /** 去掉行首 `*` 标记后的注释正文行。 */
  readonly lines: readonly string[]
  /** `@param` 标签点名的参数名，按标签顺序。 */
  readonly params: readonly string[]
  /** 是否存在 `@returns`（或 `@return`）标签。 */
  readonly returns: boolean
}

/**
 * 读取紧贴某个声明上方的 JSDoc 块。
 * @param text - 文件的完整文本。
 * @param node - 要检查其前置注释的声明。
 * @returns 解析后的块；前面没有 `/** ... *\/` 注释时为 undefined。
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
 * 把一段原始 JSDoc 注释拆成正文行与标签。
 * @param raw - 含 `/**` 与 `*\/` 定界符的注释文本。
 * @returns 解析后的文档块。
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
 * 该块在第一个块标签之前是否带有描述性文字。
 * @param doc - 解析后的块（可能不存在）。
 * @returns 标签之前至少有一行非空内容时为 true。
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
 * 声明的返回值是否必须用 `@returns` 记录。未标注返回类型时按失败处理：
 * 门禁无法证明它是 void。
 * @param type - 声明的返回类型标注（可能不存在）。
 * @returns 需要 `@returns` 标签时为 true。
 */
function returnsValue(type: ts.TypeNode | undefined): boolean {
  if (type === undefined) return true
  const text = type.getText().replace(/\s+/g, '')
  return !/^(void|undefined|never)$/.test(text) && !/^Promise<(void|undefined|never)>$/.test(text)
}

/**
 * 检查一个带标签声明的描述性文字。
 * @param where - 违规项开头的定位标签。
 * @param doc - 该声明解析后的 JSDoc 块。
 * @param violations - 违规项追加到的列表。
 * @returns 存在描述性文字时为 true。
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
 * 检查一个可调用签名的函数契约。
 * @param where - 违规项开头的定位标签。
 * @param doc - 该声明解析后的 JSDoc 块。
 * @param parameters - 可调用对象的参数列表。
 * @param returnType - 可调用对象的返回类型标注（可能不存在）。
 * @param sf - 可调用对象所在的源文件（用于取参数文本）。
 * @param violations - 违规项追加到的列表。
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
 * 某个类成员是否为 private 或 protected（含 `#name`）。
 * @param member - 待判定的类元素。
 * @returns 该成员不属于公共 API 时为 true。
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
 * 检查一个导出类：类本身的描述文字，以及每个公共方法的函数契约。
 * 构造函数、访问器与属性没有自己的签名，不在此检查。
 * @param stmt - 导出的类声明。
 * @param where - 违规项标签前缀。
 * @param sf - 类所在的源文件。
 * @param violations - 违规项追加到的列表。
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
 * 剥掉本身不定义 API 的包装，使被包装的函数表达式仍能被识别为可调用。
 * @param expression - 待拆包的表达式。
 * @returns 最内层的非包装表达式。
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
 * 检查一个导出变量语句及其每个声明符。
 * @param stmt - 导出的变量语句。
 * @param where - 违规项标签前缀。
 * @param sf - 语句所在的源文件。
 * @param violations - 违规项追加到的列表。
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
 * 遍历一个源文件，收集其导出上的文档违规项。
 * @param rel - 违规消息中显示的文件路径。
 * @param sf - 解析后的源文件。
 * @param violations - 违规项追加到的列表。
 */
function checkSourceFile(rel: string, sf: ts.SourceFile, violations: string[]): void {
  for (const stmt of sf.statements) {
    if (ts.isModuleDeclaration(stmt)) continue // `declare module 'cordis'` 增强体
    if (ts.isExportDeclaration(stmt)) continue // `export *` / `export { ... } from ...` 再导出
    if (ts.isExportAssignment(stmt)) continue // `export default` 表达式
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
 * 收集 `<root>/packages/<group>/<pkg>/src` 下的所有 `.ts` 文件，
 * 按稳定的路径顺序。
 * @param root - 扫描根目录。
 * @returns 相对 `root` 的路径，使用 `/` 作分隔符。
 */
function sourceFiles(root: string): string[] {
  const found: string[] = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name)
      // `client-ui` 组是浏览器 UI 包，导出的是 React 组件，不按包 API 记文档。
      if (entry.isDirectory() && entry.name === 'client-ui') continue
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
 * 遍历 `packages/<group>/<pkg>/src` 下的每个 TypeScript 文件，收集其导出上的
 * 文档违规项。返回结果而不抛出，便于测试对列表做断言；CLI 入口把非空列表
 * 转为退出码 1。
 * @param root - 要扫描的项目根；测试会传入 fixture 目录。
 * @returns 全部违规项，按文件顺序，每项一行人类可读文本。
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

/** CLI 入口：列出全部违规项并以退出码 1 结束，或确认 API 已记录。 */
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
