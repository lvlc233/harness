import Ajv from "ajv";
import Ajv2019 from "ajv/dist/2019.js";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

export function compileToolSchema(schema: Record<string, unknown>) {
  const dialect = typeof schema.$schema === "string" ? schema.$schema : "";
  const Validator = dialect.includes("2020-12")
    ? Ajv2020
    : dialect.includes("2019-09")
      ? Ajv2019
      : Ajv;
  // Unknown annotation keywords do not discard the known validation constraints.
  const validator = new Validator({ allErrors: true, strict: false });
  addFormats(validator);
  return validator.compile(schema);
}

export function validateOutputSchema(schema: unknown): asserts schema is Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema) ||
      Buffer.byteLength(JSON.stringify(schema)) > 128 * 1024)
    throw new Error("Output schema requires a JSON Schema object within 128 KiB");
  try {
    compileToolSchema(schema as Record<string, unknown>);
  } catch {
    throw new Error("Invalid output JSON Schema");
  }
}
