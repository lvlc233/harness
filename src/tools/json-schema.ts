/**
 * 强制 JSON Schema 子集：工具声明与输入共用。
 *
 * 移植自 @deepseek-ai/dsh-tools 的 `types/json-schema`（MIT），保留了它的
 * 判定口径：接受任意 JSON 根；只有一种标量 `type`；对象只认
 * properties/required/boolean additionalProperties；数组只认 items；
 * 标量 enum/const 必须与 type 相符；oneOf 必须是"恰好一支成立"。
 * 子集之外的写法在声明时就拒绝，不静默放行。
 *
 * 与原文的差异：去掉 typert/Util 依赖，改成独立的 TypeScript；错误类不再
 * 继承 HarnessError。
 */
const CONSTRAINT_KEYWORDS = [
  "type",
  "oneOf",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
] as const

const ANNOTATION_KEYWORDS = ["description", "title", "default", "examples"] as const

const SCHEMA_TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"] as const

type SchemaType = (typeof SCHEMA_TYPES)[number]

/** 声明超出子集时抛出；violations 按路径列出全部问题，不只报第一处。 */
export class JsonSchemaError extends Error {
  readonly violations: readonly string[]

  constructor(violations: readonly string[]) {
    super(`不支持的 JSON schema：${violations.join("；")}`)
    this.name = "JsonSchemaError"
    this.violations = violations
  }
}

export function isPlainJsonRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  try {
    const prototype = Object.getPrototypeOf(value)
    return prototype === null || prototype === Object.prototype
  } catch {
    return false
  }
}

export function isJsonSchemaRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainJsonRecord(value)) return false
  return Reflect.ownKeys(value).every(
    key => typeof key === "string" && Object.prototype.propertyIsEnumerable.call(value, key),
  )
}

export function isPlainJsonArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false
  try {
    if (Reflect.ownKeys(value).length !== value.length + 1) return false
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) return false
    }
    return true
  } catch {
    return false
  }
}

function isJsonNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0)
}

function scalarMatches(type: SchemaType, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string"
    case "number":
      return isJsonNumber(value)
    case "integer":
      return isJsonNumber(value) && Number.isInteger(value)
    case "boolean":
      return typeof value === "boolean"
    case "null":
      return value === null
    default:
      return false
  }
}

function isObjectType(type: SchemaType | undefined): boolean {
  return type === "object"
}

const ONE_OF_SIBLING_KEYWORDS = ["properties", "required", "additionalProperties", "items", "enum", "const"]

/** 声明检查：把不在子集里的写法一次收齐。 */
export function assertSupportedJsonSchema(schema: unknown, path = "schema"): void {
  const violations: string[] = []
  checkSchemaNode(schema, path, violations, new WeakSet<object>())
  if (violations.length > 0) throw new JsonSchemaError(violations)
}

/** 声明检查之外，还要求根是 object（结构化输出用）。 */
export function assertObjectJsonSchema(schema: unknown): void {
  assertSupportedJsonSchema(schema)
  if (!isJsonSchemaRecord(schema) || schema["type"] !== "object") {
    throw new JsonSchemaError(["schema 的根必须是 type 为 object 的对象"])
  }
}

function checkSchemaNode(schema: unknown, path: string, violations: string[], seen: WeakSet<object>): void {
  if (!isJsonSchemaRecord(schema)) {
    violations.push(`${path} 必须是 schema 对象`)
    return
  }
  if (seen.has(schema)) {
    violations.push(`${path} 不能循环引用`)
    return
  }
  seen.add(schema)
  try {
    for (const key of Object.keys(schema)) {
      const allowed =
        (CONSTRAINT_KEYWORDS as readonly string[]).includes(key) ||
        (ANNOTATION_KEYWORDS as readonly string[]).includes(key)
      if (!allowed) {
        violations.push(`${path}.${key} 不在支持的子集里`)
        continue
      }
    }

    const hasType = Object.hasOwn(schema, "type")
    const declaredType = schema["type"]
    let schemaType: SchemaType | undefined
    if (hasType) {
      if (typeof declaredType !== "string" || !(SCHEMA_TYPES as readonly string[]).includes(declaredType)) {
        violations.push(`${path}.type 必须是 ${SCHEMA_TYPES.join("/")} 之一`)
      } else {
        schemaType = declaredType as SchemaType
      }
    }

    const hasOneOf = Object.hasOwn(schema, "oneOf")
    if (hasType && hasOneOf) {
      violations.push(`${path} 不能同时声明 type 与 oneOf`)
    }
    if (hasOneOf) {
      for (const sibling of ONE_OF_SIBLING_KEYWORDS) {
        if (Object.hasOwn(schema, sibling)) violations.push(`${path}.${sibling} 不能与 oneOf 并列`)
      }
      const oneOf = schema["oneOf"]
      if (!isPlainJsonArray(oneOf) || oneOf.length === 0) {
        violations.push(`${path}.oneOf 必须是非空 schema 数组`)
      } else {
        for (const [index, branch] of oneOf.entries()) {
          checkSchemaNode(branch, `${path}.oneOf[${index}]`, violations, seen)
        }
      }
    }

    if (!hasType && !hasOneOf) {
      const hasConstraint = CONSTRAINT_KEYWORDS.some(
        key => key !== "type" && key !== "oneOf" && Object.hasOwn(schema, key),
      )
      if (hasConstraint) violations.push(`${path} 未声明 type 却带了约束关键字`)
      return
    }

    if (schemaType && isObjectType(schemaType)) {
      const properties = schema["properties"]
      if (Object.hasOwn(schema, "properties")) {
        if (!isJsonSchemaRecord(properties)) {
          violations.push(`${path}.properties 必须是 schema 对象表`)
        } else {
          for (const [name, child] of Object.entries(properties)) {
            checkSchemaNode(child, `${path}.properties.${name}`, violations, seen)
          }
        }
      }
      const required = schema["required"]
      if (Object.hasOwn(schema, "required")) {
        if (!isPlainJsonArray(required) || required.some(entry => typeof entry !== "string")) {
          violations.push(`${path}.required 必须是字符串数组`)
        } else if (isJsonSchemaRecord(properties)) {
          for (const name of required) {
            if (!Object.hasOwn(properties, name as string)) {
              violations.push(`${path}.required 里的 ${String(name)} 不在 properties 里`)
            }
          }
        }
      }
      if (Object.hasOwn(schema, "additionalProperties") && typeof schema["additionalProperties"] !== "boolean") {
        violations.push(`${path}.additionalProperties 只支持布尔值`)
      }
    } else if (schemaType === "array") {
      if (Object.hasOwn(schema, "items")) {
        checkSchemaNode(schema["items"], `${path}.items`, violations, seen)
      }
    } else if (schemaType) {
      const enumValues = schema["enum"]
      if (Object.hasOwn(schema, "enum")) {
        const valid =
          isPlainJsonArray(enumValues) &&
          enumValues.length > 0 &&
          enumValues.every(entry => scalarMatches(schemaType, entry))
        if (!valid) violations.push(`${path}.enum 必须是 ${schemaType} 的非空数组`)
      }
      if (Object.hasOwn(schema, "const") && !scalarMatches(schemaType, schema["const"])) {
        violations.push(`${path}.const 必须是 ${schemaType} 值`)
      }
    }
  } finally {
    seen.delete(schema)
  }
}

/** 校验一个值；返回按路径列出的违规。 */
export function validateJsonSchemaValue(schema: unknown, value: unknown, path = "value"): string[] {
  const violations: string[] = []
  validateNode(schema, value, path, violations)
  return violations
}

function validateNode(schema: unknown, value: unknown, path: string, violations: string[]): void {
  if (!isJsonSchemaRecord(schema)) {
    violations.push(`${path} 的 schema 不是对象`)
    return
  }
  if (Object.hasOwn(schema, "oneOf")) {
    const branches = isPlainJsonArray(schema["oneOf"]) ? schema["oneOf"] : []
    const passing = branches.filter(branch => validateJsonSchemaValue(branch, value, path).length === 0)
    if (passing.length !== 1) violations.push(`${path} 必须恰好匹配 oneOf 的一支（实际 ${passing.length} 支）`)
    return
  }

  const type = schema["type"]
  if (typeof type !== "string") {
    // 只带注解的 schema：不约束，任何 JSON 值都收。
    return
  }
  const schemaType = type as SchemaType
  if (schemaType === "object") {
    if (!isPlainJsonRecord(value)) {
      violations.push(`${path} 必须是对象`)
      return
    }
    const properties = isJsonSchemaRecord(schema["properties"]) ? schema["properties"] : {}
    const required = isPlainJsonArray(schema["required"]) ? schema["required"] : []
    for (const name of required) {
      if (typeof name === "string" && !Object.hasOwn(value, name)) {
        violations.push(`${path}.${name} 是必填参数`)
      }
    }
    for (const [name, child] of Object.entries(properties)) {
      if (Object.hasOwn(value, name)) validateNode(child, value[name], `${path}.${name}`, violations)
    }
    if (schema["additionalProperties"] === false) {
      for (const name of Object.keys(value)) {
        if (!Object.hasOwn(properties, name)) violations.push(`${path}.${name} 是未声明的参数`)
      }
    }
    return
  }
  if (schemaType === "array") {
    if (!isPlainJsonArray(value)) {
      violations.push(`${path} 必须是数组`)
      return
    }
    if (Object.hasOwn(schema, "items")) {
      for (const [index, item] of value.entries()) {
        validateNode(schema["items"], item, `${path}[${index}]`, violations)
      }
    }
    return
  }
  if (!scalarMatches(schemaType, value)) {
    violations.push(`${path} 必须是 ${schemaType}`)
    return
  }
  if (Object.hasOwn(schema, "enum") && isPlainJsonArray(schema["enum"])) {
    if (!schema["enum"].includes(value)) violations.push(`${path} 必须是 enum 里的值`)
  }
  if (Object.hasOwn(schema, "const") && schema["const"] !== value) {
    violations.push(`${path} 必须等于 const`)
  }
}
