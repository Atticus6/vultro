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
export type DocumentFormLocale = "en" | "zh";

export function stringifyJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, item) => (typeof item === "bigint" ? item.toString() : item),
    2,
  );
}

const MESSAGES: Record<string, { en: string; zh: string }> = {
  "common.cancel": { en: "Cancel", zh: "取消" },
  "common.saving": { en: "Saving…", zh: "保存中…" },
  "data.readOnlyNoSave": {
    en: "This admin key is read-only, so changes cannot be saved.",
    zh: "该 Admin Key 为只读，无法保存修改。",
  },
  "documentForm.required": {
    en: "This field is required.",
    zh: "此字段为必填项。",
  },
  "documentForm.notANumber": { en: "Enter a number.", zh: "请输入数字。" },
  "documentForm.notAnInteger": { en: "Enter an integer.", zh: "请输入整数。" },
  "documentForm.invalidJson": { en: "Invalid JSON.", zh: "JSON 无效。" },
  "documentForm.booleanUnset": { en: "Not set", zh: "不设置" },
  "documentForm.bulkOnlyJson": {
    en: "Bulk insert (a JSON array) is only available in the JSON tab.",
    zh: "批量插入（JSON 数组）只能在 JSON 标签页中使用。",
  },
  "documentForm.emptyNullable": { en: "Empty = null", zh: "留空 = null" },
  "documentForm.emptyOptional": { en: "Empty = not set", zh: "留空 = 不设置" },
  "documentForm.fixFields": {
    en: "Fix the highlighted fields before saving.",
    zh: "请先修正标红的字段。",
  },
  "documentForm.fixedValue": { en: "Fixed value", zh: "固定值" },
  "documentForm.idPlaceholder": {
    en: "Id from {table}",
    zh: "{table} 中的 id",
  },
  "documentForm.jsonOnlyNoFields": {
    en: "The schema declares no fields for this table, so documents are edited as JSON.",
    zh: "该表的 schema 没有声明字段，只能编辑 JSON。",
  },
  "documentForm.jsonOnlyNoSchema": {
    en: "This table has no schema, so documents are edited as JSON.",
    zh: "该表没有 schema，只能编辑 JSON。",
  },
  "documentForm.jsonPlaceholder": { en: "JSON", zh: "JSON" },
  "documentForm.optional": { en: "optional", zh: "可选" },
  "documentForm.tabForm": { en: "Form", zh: "表单" },
  "documentForm.tabJson": { en: "JSON", zh: "JSON" },
  "parseJson.enterAtLeastOne": {
    en: "Enter at least one JSON document.",
    zh: "请至少输入一个 JSON 文档。",
  },
  "parseJson.failed": {
    en: "Failed to parse JSON: {message}",
    zh: "JSON 解析失败：{message}",
  },
  "parseJson.emptyArray": { en: "The array is empty.", zh: "数组为空。" },
  "parseJson.itemNotObject": {
    en: "Item {index} is not an object.",
    zh: "第 {index} 项不是对象。",
  },
  "parseJson.expectedObject": {
    en: 'Expected a JSON object, e.g. { "text": "hello" }',
    zh: '需要一个 JSON 对象，例如 { "text": "hello" }',
  },
};

export function translate(
  locale: DocumentFormLocale,
  key: string,
  params?: Record<string, string | number>,
): string {
  let template = MESSAGES[key]?.[locale] ?? MESSAGES[key]?.en ?? key;
  for (const [name, value] of Object.entries(params ?? {})) {
    template = template.replaceAll("{" + name + "}", String(value));
  }
  return template;
}

/** Control used for one schema field. */
export type FormFieldKind =
  | "string"
  | "number"
  | "bigint"
  | "boolean"
  | "id"
  | "literal"
  | "null"
  | "json";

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
  if (
    shape?.type !== "object" ||
    !shape.value ||
    typeof shape.value !== "object"
  ) {
    return [];
  }
  return Object.entries(shape.value as Record<string, unknown>).map(
    ([name, raw]) => {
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
        ...(described.kind === "json"
          ? { sample: sampleOf(entry.fieldType) }
          : {}),
      } satisfies FormField;
    },
  );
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
        ...(typeof shape.tableName === "string"
          ? { tableName: shape.tableName }
          : {}),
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
      for (const [name, raw] of Object.entries(
        fields as Record<string, unknown>,
      )) {
        const entry = (raw ?? {}) as { fieldType?: ValidatorShape };
        template[name] = sampleValue(entry.fieldType);
      }
      return stringifyJson(template);
    }
    case "record":
      return "{}";
    case "union": {
      const members = Array.isArray(shape.value)
        ? (shape.value as ValidatorShape[])
        : [];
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
  if (field.kind === "boolean" && value === null) {
    return field.nullable ? "null" : "";
  }
  if (field.kind === "boolean" && value === undefined) {
    return field.optional ? "" : "false";
  }
  if (value === undefined || value === null) return "";
  if (field.kind === "json") return stringifyJson(value);
  if (field.kind === "boolean") return value === true ? "true" : "false";
  return String(value);
}

/** 当前控件能否无损表示这个值；不能表示时保留在 extras 里，避免保存时丢失。 */
function isRepresentable(field: FormField, value: unknown): boolean {
  if (value === undefined) return true;
  if (value === null) return field.nullable || field.kind === "null";
  switch (field.kind) {
    case "string":
    case "id":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "bigint":
      return typeof value === "bigint" || typeof value === "number";
    case "boolean":
      return typeof value === "boolean";
    case "literal":
      return value === field.fixed;
    case "null":
      return value === null;
    default:
      return true;
  }
}

/** Build the per-field text drafts for a whole document. */
export function textsOf(
  fields: FormField[],
  document: Record<string, unknown>,
): Record<string, string> {
  const texts: Record<string, string> = {};
  for (const field of fields) {
    if (!isRepresentable(field, document[field.name])) continue;
    texts[field.name] = textOf(field, document[field.name]);
  }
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
  locale: DocumentFormLocale = "en",
  allowIncomplete = false,
): unknown {
  const trimmed = text.trim();
  if (field.kind === "literal") return field.fixed;
  if (field.kind === "null") return null;
  if (trimmed === "") {
    // 可选项的“空”首先是“不设置”；只有非可选的 nullable 字段才把空当成 null。
    if (field.optional) return ABSENT;
    if (field.nullable) return null;
    if (field.kind === "string") return text;
    if (allowIncomplete) return ABSENT;
    throw new Error(
      translate(locale, "documentForm.required", { field: field.name }),
    );
  }
  switch (field.kind) {
    case "string":
      return text;
    case "id":
      return trimmed;
    case "boolean":
      if (trimmed === "null" && field.nullable) return null;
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
      if (!/^-?\d+$/.test(trimmed)) {
        throw new Error(
          translate(locale, "documentForm.notAnInteger", { field: field.name }),
        );
      }
      // BigInt 解析不经过 Number，避免超过 2^53 的整数被静默取整。
      return BigInt(trimmed);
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
  locale: DocumentFormLocale = "en",
  allowIncomplete = false,
  initial?: Record<string, unknown>,
): { document: Record<string, unknown>; errors: Record<string, string> } {
  const document: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  for (const field of fields) {
    // 没有草稿说明这个值无法由表单表示，交给 extras 原样保留。
    if (!(field.name in texts)) continue;
    try {
      const text = texts[field.name] ?? "";
      const empty = text.trim() === "";
      if (empty && field.optional) {
        // 固定值字段没有输入控件：初始存在就保留，缺失则继续省略。
        if (field.kind === "literal" || field.kind === "null") {
          if (initial && Object.hasOwn(initial, field.name)) {
            document[field.name] =
              field.kind === "literal" ? field.fixed : null;
          }
          continue;
        }
        // optional + nullable 的显式 null 不能在空输入时丢失。
        if (
          field.nullable &&
          initial &&
          Object.hasOwn(initial, field.name) &&
          initial[field.name] === null
        ) {
          document[field.name] = null;
          continue;
        }
      }
      const value = textToValue(field, text, locale, allowIncomplete);
      if (value !== ABSENT) document[field.name] = value;
    } catch (error) {
      errors[field.name] =
        error instanceof Error ? error.message : String(error);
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
    const field = fields.find((entry) => entry.name === key);
    if (!known.has(key) || (field && !isRepresentable(field, value))) {
      extras[key] = value;
    }
  }
  return { extras };
}

/** Whether the schema gives the form anything to render. */
export function hasFormFields(fields: FormField[]): boolean {
  return fields.length > 0;
}

/** Parse a JSON object entered by the user. */
export function parseJsonObject(
  text: string,
  locale: DocumentFormLocale = "en",
): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      translate(locale, "parseJson.failed", {
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(translate(locale, "parseJson.expectedObject"));
  }
  return parsed as Record<string, unknown>;
}

/** Parse one document or an array of documents. */
export function parseJsonDocuments(
  text: string,
  locale: DocumentFormLocale = "en",
): Record<string, unknown>[] {
  const trimmed = text.trim();
  if (!trimmed) throw new Error(translate(locale, "parseJson.enterAtLeastOne"));
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      translate(locale, "parseJson.failed", {
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  const documents = Array.isArray(parsed) ? parsed : [parsed];
  if (documents.length === 0)
    throw new Error(translate(locale, "parseJson.emptyArray"));
  for (const [index, document] of documents.entries()) {
    if (!document || typeof document !== "object" || Array.isArray(document)) {
      throw new Error(
        translate(locale, "parseJson.itemNotObject", { index: index + 1 }),
      );
    }
  }
  return documents as Record<string, unknown>[];
}
