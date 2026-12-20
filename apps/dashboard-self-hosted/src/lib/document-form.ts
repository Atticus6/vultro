/**
 * Schema-driven document form helpers.
 *
 * The dashboard edits documents as raw JSON, which is awkward for everyday work:
 * the user has to remember field names, optionality and which fields are ids.
 * The table schema already carries everything needed to render a real form, so
 * this module turns the validator JSON of `_system/frontend/getSchemas` into a
 * flat list of form fields and maps values in both directions.
 *
 * The mapping is pure (no React, no DOM) so it is tested directly in
 * `test/document-form.test.ts`, and so the same description can drive both the
 * form and the JSON fallback.
 */
import { stringifyJson } from "./format";
import { translate, type Locale } from "./i18n/messages";

/** Control used for one schema field. */
export type FormFieldKind =
  "string" | "number" | "bigint" | "boolean" | "id" | "literal" | "null" | "json";

/** One field of a generated document form. */
export interface FormField {
  /** Document key, as declared in the schema. */
  name: string;
  /** Which input to render. */
  kind: FormFieldKind;
  /** `v.optional(...)`: an empty input removes / omits the field. */
  optional: boolean;
  /** The validator accepts `null` (a union with `v.null()`): an empty input saves null. */
  nullable: boolean;
  /** `.meta({ title })` from the schema, when present. */
  title?: string;
  /** `.meta({ description })` from the schema, when present. */
  description?: string;
  /** Target table of `v.id("table")`, used as an input hint. */
  tableName?: string;
  /** Fixed value of `v.literal(...)` / `v.null()`, rendered read-only. */
  fixed?: unknown;
  /** Placeholder JSON for array / object / record fields. */
  sample?: string;
}

/** Validator JSON as produced by the core `validatorJson` helper. */
interface ValidatorShape {
  type?: string;
  value?: unknown;
  tableName?: string;
}

/** Marker returned by {@link textToValue} when a field should not be written at all. */
export const ABSENT = Symbol("document-form.absent");

/**
 * Describe the fields of a table's document validator.
 *
 * The document type is `{ type: "object", value: { fieldName: entry } }` where each
 * entry is `{ fieldType, optional, title?, description? }`; a missing or malformed
 * schema yields an empty list, which makes the editor fall back to JSON.
 */
export function formFieldsOf(documentType: unknown): FormField[] {
  const shape = documentType as { type?: string; value?: unknown } | undefined;
  if (shape?.type !== "object" || !shape.value || typeof shape.value !== "object") {
    return [];
  }
  return Object.entries(shape.value as Record<string, unknown>).map(([name, raw]) => {
    const entry = (raw ?? {}) as {
      fieldType?: unknown;
      optional?: boolean;
      title?: unknown;
      description?: unknown;
    };
    const described = describeValidator(entry.fieldType);
    return {
      name,
      ...described,
      optional: entry.optional === true,
      ...(typeof entry.title === "string" ? { title: entry.title } : {}),
      ...(typeof entry.description === "string"
        ? { description: entry.description }
        : {}),
      ...(described.kind === "json" ? { sample: sampleOf(entry.fieldType) } : {}),
    } satisfies FormField;
  });
}

/**
 * Reduce one validator to the control that can edit it.
 *
 * `v.union(v.string(), v.null())` is the common "optional string" spelling, so a
 * union with exactly one non-null member is described as that member plus
 * `nullable`; anything more complex (multiple real types, records, nested
 * objects, arrays) is edited as JSON.
 */
function describeValidator(
  validator: unknown,
): Pick<FormField, "kind" | "nullable" | "tableName" | "fixed"> {
  const shape = (validator ?? {}) as ValidatorShape;
  if (shape.type === "union" && Array.isArray(shape.value)) {
    const members = shape.value as ValidatorShape[];
    const nullable = members.some((member) => member?.type === "null");
    const rest = members.filter((member) => member?.type !== "null");
    if (rest.length === 1) {
      const inner = describeValidator(rest[0]);
      return { ...inner, nullable: nullable || inner.nullable };
    }
    return { kind: "json", nullable };
  }
  switch (shape.type) {
    case "string":
      return { kind: "string", nullable: false };
    case "number":
      return { kind: "number", nullable: false };
    case "bigint":
      return { kind: "bigint", nullable: false };
    case "boolean":
      return { kind: "boolean", nullable: false };
    case "id":
      return {
        kind: "id",
        nullable: false,
        ...(typeof shape.tableName === "string" ? { tableName: shape.tableName } : {}),
      };
    case "literal":
      return { kind: "literal", nullable: false, fixed: shape.value };
    case "null":
      return { kind: "null", nullable: true };
    default:
      return { kind: "json", nullable: false };
  }
}

/** Minimal valid JSON for a complex validator, used as the textarea placeholder. */
function sampleOf(validator: unknown): string {
  const shape = (validator ?? {}) as ValidatorShape;
  switch (shape.type) {
    case "array":
      return "[]";
    case "object": {
      const fields = shape.value;
      if (!fields || typeof fields !== "object") return "{}";
      const template: Record<string, unknown> = {};
      for (const [name, raw] of Object.entries(fields as Record<string, unknown>)) {
        const entry = (raw ?? {}) as { fieldType?: ValidatorShape };
        template[name] = sampleValue(entry.fieldType);
      }
      return stringifyJson(template);
    }
    case "record":
      return "{}";
    case "union": {
      const members = Array.isArray(shape.value) ? (shape.value as ValidatorShape[]) : [];
      const first = members.find((member) => member?.type !== "null");
      return first ? sampleOf(first) : "null";
    }
    case "bytes":
      return '""';
    default:
      return "null";
  }
}

/** Sample value of a validator, used to build the object placeholder above. */
function sampleValue(validator: unknown): unknown {
  const shape = (validator ?? {}) as ValidatorShape;
  switch (shape.type) {
    case "string":
    case "id":
      return "";
    case "number":
    case "bigint":
      return 0;
    case "boolean":
      return false;
    case "array":
      return [];
    case "object":
      return {};
    case "null":
      return null;
    default:
      return null;
  }
}

/**
 * Text shown in the control for an existing value.
 *
 * `undefined` and `null` both render as an empty input: for optional fields that
 * means "not set", for nullable ones it means null. Literal / null fields have no
 * control at all and therefore no text.
 */
export function textOf(field: FormField, value: unknown): string {
  if (field.kind === "literal" || field.kind === "null") return "";
  // A required boolean has no "empty" state: it must start as a real value so the
  // select does not display `true` while the draft is still empty.
  if (field.kind === "boolean" && value === undefined) {
    return field.optional ? "" : "false";
  }
  if (value === undefined || value === null) return "";
  if (field.kind === "json") return stringifyJson(value);
  if (field.kind === "boolean") return value === true ? "true" : "false";
  return String(value);
}

/** Build the per-field text drafts for a whole document. */
export function textsOf(
  fields: FormField[],
  document: Record<string, unknown>,
): Record<string, string> {
  const texts: Record<string, string> = {};
  for (const field of fields) texts[field.name] = textOf(field, document[field.name]);
  return texts;
}

/**
 * Parse one field's text into a document value.
 *
 * Returns {@link ABSENT} when the field must not be written (empty optional). Throws
 * an `Error` with a localised message when the text cannot represent the field's
 * type, so callers can show it next to the input.
 *
 * `allowIncomplete` keeps an empty required field as "not set" instead of raising
 * "required": the JSON tab must always be reachable while a form is still being
 * filled in, and a required field the user simply has not reached yet is not a
 * broken value.
 */
export function textToValue(
  field: FormField,
  text: string,
  locale: Locale = "en",
  allowIncomplete = false,
): unknown {
  const trimmed = text.trim();
  if (field.kind === "literal") return field.fixed;
  if (field.kind === "null") return null;
  if (trimmed === "") {
    // Empty means "remove / do not set" for optional fields, `null` for nullable
    // ones, and an empty string for a required string (a valid value).
    if (field.nullable) return null;
    if (field.optional) return ABSENT;
    if (field.kind === "string") return "";
    if (allowIncomplete) return ABSENT;
    throw new Error(translate(locale, "documentForm.required", { field: field.name }));
  }
  switch (field.kind) {
    case "string":
      return text;
    case "id":
      return trimmed;
    case "boolean":
      return trimmed === "true";
    case "number": {
      const value = Number(trimmed);
      if (!Number.isFinite(value)) {
        throw new Error(
          translate(locale, "documentForm.notANumber", { field: field.name }),
        );
      }
      return value;
    }
    case "bigint": {
      const value = Number(trimmed);
      if (!Number.isFinite(value) || !Number.isInteger(value)) {
        throw new Error(
          translate(locale, "documentForm.notAnInteger", { field: field.name }),
        );
      }
      return value;
    }
    default: {
      try {
        return JSON.parse(text);
      } catch (error) {
        throw new Error(
          translate(locale, "documentForm.invalidJson", {
            field: field.name,
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
  }
}

/**
 * Build the document described by the form.
 *
 * Fields that fail validation are reported in `errors` (keyed by field name) and
 * left out of `document`; callers must check `errors` before saving so a half
 * filled form never reaches the server. `allowIncomplete` keeps empty required
 * fields out of `errors`, which is what the JSON tab needs.
 */
export function documentOfTexts(
  fields: FormField[],
  texts: Record<string, string>,
  locale: Locale = "en",
  allowIncomplete = false,
): { document: Record<string, unknown>; errors: Record<string, string> } {
  const document: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  for (const field of fields) {
    try {
      const value = textToValue(field, texts[field.name] ?? "", locale, allowIncomplete);
      if (value !== ABSENT) document[field.name] = value;
    } catch (error) {
      errors[field.name] = error instanceof Error ? error.message : String(error);
    }
  }
  return { document, errors };
}

/**
 * Split a document into the values the form knows and the keys it does not.
 *
 * Fields outside the schema are kept verbatim: the dashboard must not drop data a
 * schema change did not cover, and the form can only show what the schema declares.
 */
export function splitDocument(
  fields: FormField[],
  document: Record<string, unknown>,
): { extras: Record<string, unknown> } {
  const known = new Set(fields.map((field) => field.name));
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(document)) {
    // `_id` / `_creationTime` are managed by the runtime and never edited here.
    if (key === "_id" || key === "_creationTime") continue;
    if (!known.has(key)) extras[key] = value;
  }
  return { extras };
}

/** Whether the schema gives the form anything to render. */
export function hasFormFields(fields: FormField[]): boolean {
  return fields.length > 0;
}
