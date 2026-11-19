// Extracted from this repository's existing request validator.
type RecordValue = Record<string, unknown>;
const object = (value: unknown): value is RecordValue =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string";
const id = (value: unknown): value is string =>
  text(value) && value.length > 0 && value.length < 500;
const member = (value: unknown, values: string[]) =>
  text(value) && values.includes(value);
const arrayOf = (value: unknown, validate: (item: unknown) => boolean) =>
  Array.isArray(value) && value.every(validate);
const optionalText = (value: unknown) => value === undefined || text(value);
export const validRequest = (value: unknown) => {
  if (
    !object(value) ||
    !id(value.id) ||
    !member(value.status, ["pending", "resolved", "expired"]) ||
    !optionalText(value.error) ||
    !text(value.title)
  )
    return false;
  if (value.kind === "approval")
    return (
      text(value.description) &&
      optionalText(value.command) &&
      (value.status !== "resolved" || member(value.decision, ["allow-once", "deny"])) &&
      (value.decision === undefined ||
        member(value.decision, ["allow-once", "deny"]))
    );
  if (
    value.kind !== "input" ||
    !optionalText(value.description) ||
    !Array.isArray(value.fields) ||
    value.fields.length > 100
  )
    return false;
  if (
    !value.fields.every(
      (field) =>
        object(field) &&
        id(field.id) &&
        text(field.label) &&
        optionalText(field.description) &&
        (field.required === undefined || typeof field.required === "boolean") &&
        (field.multiline === undefined ||
          typeof field.multiline === "boolean") &&
        (field.options === undefined ||
          arrayOf(
            field.options,
            (option) =>
              object(option) && text(option.value) && text(option.label),
          )),
    )
  )
    return false;
  if (
    new Set(value.fields.map((field) => (field as RecordValue).id)).size !==
    value.fields.length
  )
    return false;
  if (value.answers === undefined) return value.status !== "resolved";
  if (!object(value.answers) || !Object.values(value.answers).every(text)) return false;
  const answers = value.answers as Record<string, string>;
  const fields = value.fields as RecordValue[];
  if (Object.keys(answers).some(key => !fields.some(field => field.id === key))) return false;
  return value.status !== "resolved" || !fields.some(field => field.required && !answers[String(field.id)]?.trim());
};
