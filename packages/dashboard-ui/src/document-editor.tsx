import { Button } from "@vultro/ui/components/button";
import { Input } from "@vultro/ui/components/input";
import { Label } from "@vultro/ui/components/label";
import { Textarea } from "@vultro/ui/components/textarea";
import { cn } from "@vultro/ui/lib/utils";
import { Info } from "lucide-react";
/**
 * Document editor used by "Add documents" and "Edit document".
 *
 * The editor renders a form generated from the table schema (see
 * `lib/document-form`) and keeps the JSON editor as a second tab: a form is much
 * easier for everyday edits, while JSON is still the only way to insert several
 * documents at once or touch a value the schema does not describe.
 *
 * The two tabs share one document model:
 * - the form owns per-field text drafts plus the keys the schema does not know
 *   (`extras`), so saving never drops data;
 * - switching to JSON serialises that model, switching back parses the JSON into
 *   it again. Both switches validate first, so an invalid value is never silently
 *   replaced by the other representation.
 */
import { useState } from "react";

import {
  type DocumentFormLocale,
  documentOfTexts,
  type FormField,
  formFieldsOf,
  parseJsonDocuments,
  parseJsonObject,
  splitDocument,
  stringifyJson,
  textsOf,
  translate,
} from "./document-form";

/** Which tab is active. */
type EditorMode = "form" | "json";

export interface DocumentEditorProps {
  /** Validator JSON of the table (`schemaTable.documentType`). */
  documentType: unknown;
  /** Starting document; system fields are ignored and re-added by the caller. */
  initial: Record<string, unknown>;
  /** Whether the table has a schema at all, only used for the JSON-only hint. */
  hasSchema: boolean;
  /** Allow a JSON array in the JSON tab to insert several documents at once. */
  allowArray?: boolean;
  /** Called with the parsed documents when the user saves. */
  onSubmit: (documents: Record<string, unknown>[]) => void;
  /** Renders a cancel button; the add panel closes through its own header instead. */
  onCancel?: () => void;
  /** Server error from the caller, shown above the buttons. */
  error?: string | null;
  /** Disables the save button while a request is in flight. */
  saving?: boolean;
  /** Read-only admin keys may browse but not save. */
  readOnly?: boolean;
  /** Submit button label. */
  submitLabel: string;
  /** Placeholder of the JSON tab, usually a template of the document. */
  jsonTemplate?: string;
  /** Error language; defaults to English. */
  locale?: DocumentFormLocale;
}

/**
 * Schema-driven document editor with a JSON fallback.
 *
 * `documentType` is passed instead of a prepared field list so the component can
 * derive the fields and the JSON placeholder consistently in one place.
 */
export function DocumentEditor({
  documentType,
  initial,
  hasSchema,
  allowArray = false,
  onSubmit,
  onCancel,
  error,
  saving = false,
  readOnly = false,
  submitLabel,
  jsonTemplate,
  locale = "en",
}: DocumentEditorProps) {
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const fields = formFieldsOf(documentType);
  const formAvailable = fields.length > 0;
  const [mode, setMode] = useState<EditorMode>(formAvailable ? "form" : "json");
  /*
   * Keys the schema does not describe (plus any value the form cannot show) are
   * carried through untouched: a schema change must never make the next save drop
   * data that was already in the document.
   */
  const [extras, setExtras] = useState<Record<string, unknown>>(
    () => splitDocument(fields, initial).extras,
  );
  const [texts, setTexts] = useState<Record<string, string>>(() =>
    textsOf(fields, initial),
  );
  const [jsonText, setJsonText] = useState<string>(() =>
    stringifyJson(initial),
  );
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  /** Tab-level problem: an invalid JSON draft or a bulk array the form cannot show. */
  const [notice, setNotice] = useState<string | null>(null);

  /**
   * Assemble the document the form currently describes (without system fields).
   *
   * `allowIncomplete` is used when switching tabs: required fields the user has not
   * filled in yet must not block the JSON view, only unparseable text must.
   */
  function currentDocument(allowIncomplete = false): {
    document: Record<string, unknown>;
    errors: Record<string, string>;
  } {
    const { document, errors } = documentOfTexts(
      fields,
      texts,
      locale,
      allowIncomplete,
      initial,
    );
    return { document: { ...extras, ...document }, errors };
  }

  function switchToJson() {
    const { document, errors } = currentDocument(true);
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      setNotice(t("documentForm.fixFields"));
      return;
    }
    setFieldErrors({});
    setNotice(null);
    setJsonText(stringifyJson(document));
    setMode("json");
  }

  function switchToForm() {
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText.trim() || "{}");
    } catch (cause) {
      setNotice(
        t("parseJson.failed", {
          message: cause instanceof Error ? cause.message : String(cause),
        }),
      );
      return;
    }
    if (Array.isArray(parsed)) {
      setNotice(t("documentForm.bulkOnlyJson"));
      return;
    }
    if (!parsed || typeof parsed !== "object") {
      setNotice(t("parseJson.expectedObject"));
      return;
    }
    const document = parsed as Record<string, unknown>;
    setExtras(splitDocument(fields, document).extras);
    setTexts(textsOf(fields, document));
    setFieldErrors({});
    setNotice(null);
    setMode("form");
  }

  function submit() {
    setNotice(null);
    if (mode === "form") {
      const { document, errors } = currentDocument();
      if (Object.keys(errors).length > 0) {
        setFieldErrors(errors);
        setNotice(t("documentForm.fixFields"));
        return;
      }
      setFieldErrors({});
      onSubmit([document]);
      return;
    }
    try {
      const documents = allowArray
        ? parseJsonDocuments(jsonText, locale)
        : [parseJsonObject(jsonText, locale)];
      onSubmit(documents);
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {formAvailable ? (
        <div className="border-border flex gap-4 border-b">
          {(
            [
              ["form", t("documentForm.tabForm")],
              ["json", t("documentForm.tabJson")],
            ] as Array<[EditorMode, string]>
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              onClick={() => {
                // Clicking the active tab must not rebuild the other side's text:
                // that would overwrite a JSON draft (for example a bulk array) with
                // the form's version.
                if (value === mode) return;
                if (value === "form") switchToForm();
                else switchToJson();
              }}
              className={cn(
                "-mb-px border-b-2 px-1 pb-2 text-sm",
                mode === value
                  ? "border-primary text-foreground font-medium"
                  : "text-muted-foreground border-transparent",
              )}
            >
              {label}
            </button>
          ))}
        </div>
      ) : (
        <p className="text-muted-foreground text-xs">
          {hasSchema
            ? t("documentForm.jsonOnlyNoFields")
            : t("documentForm.jsonOnlyNoSchema")}
        </p>
      )}

      {notice ? <p className="text-destructive text-xs">{notice}</p> : null}

      {mode === "form" ? (
        <div className="thin-scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
          {fields.map((field) => (
            <FieldRow
              key={field.name}
              field={field}
              value={texts[field.name] ?? ""}
              error={fieldErrors[field.name]}
              disabled={readOnly}
              locale={locale}
              onChange={(next) => {
                setTexts((current) => ({ ...current, [field.name]: next }));
                setFieldErrors((current) => {
                  if (!(field.name in current)) return current;
                  const { [field.name]: _removed, ...rest } = current;
                  return rest;
                });
              }}
            />
          ))}
        </div>
      ) : (
        <Textarea
          value={jsonText}
          spellCheck={false}
          disabled={readOnly}
          placeholder={jsonTemplate ?? t("documentForm.jsonPlaceholder")}
          onValueChange={(value) => setJsonText(value)}
          className="thin-scrollbar min-h-64 flex-1 font-mono text-xs"
        />
      )}

      {error ? <p className="text-destructive text-sm">{error}</p> : null}
      {readOnly ? (
        <p className="text-xs text-amber-600 dark:text-amber-300">
          {t("data.readOnlyNoSave")}
        </p>
      ) : null}

      <div className="flex shrink-0 justify-end gap-2">
        {onCancel ? (
          <Button variant="outline" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
        ) : null}
        <Button onClick={submit} disabled={saving || readOnly}>
          {saving ? t("common.saving") : submitLabel}
        </Button>
      </div>
    </div>
  );
}

/**
 * One field of the generated form.
 *
 * Every control keeps the raw text of the field; parsing happens on save (and on
 * a tab switch), so a half-typed number such as `1.` never round-trips through a
 * JS value and gets rewritten under the cursor.
 */
function FieldRow({
  field,
  value,
  error,
  disabled,
  onChange,
  locale,
}: {
  field: FormField;
  value: string;
  error?: string;
  disabled: boolean;
  onChange: (next: string) => void;
  locale: DocumentFormLocale;
}) {
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const id = `document-field-${field.name}`;
  // Placeholder explains what an empty input means for this field, which differs
  // between optional ("not set") and nullable ("null") fields.
  const emptyHint = field.nullable
    ? t("documentForm.emptyNullable")
    : field.optional
      ? t("documentForm.emptyOptional")
      : undefined;
  const placeholder =
    field.kind === "id"
      ? t("documentForm.idPlaceholder", { table: field.tableName ?? "id" })
      : emptyHint;
  const invalid = error ? true : undefined;
  /*
   * A schema field with `.meta({ title, description })` is labelled with the title
   * and keeps the description on hover: the form stays compact instead of repeating
   * every description under its input, and the raw key stays discoverable for users
   * who mirror the same values in JSON or a query.
   */
  const hint = [field.title ? field.name : null, field.description]
    .filter(Boolean)
    .join("\n");

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <Label
          htmlFor={id}
          className="gap-1 text-xs"
          title={hint || undefined}
          aria-describedby={field.description ? `${id}-description` : undefined}
        >
          {field.title ?? field.name}
          {field.description ? (
            <Info
              aria-hidden
              className="text-muted-foreground size-3 shrink-0"
            />
          ) : null}
        </Label>
        {field.optional ? (
          <span className="text-muted-foreground text-[10px]">
            {t("documentForm.optional")}
          </span>
        ) : null}
      </div>
      {field.description ? (
        <span id={`${id}-description`} className="sr-only">
          {field.description}
        </span>
      ) : null}

      {field.kind === "boolean" ? (
        <select
          id={id}
          disabled={disabled}
          aria-invalid={invalid}
          className="border-input bg-muted focus-visible:border-ring focus-visible:ring-ring/50 h-8 w-full rounded-sm border px-2 text-xs outline-none focus-visible:ring-1 disabled:opacity-50"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          {field.optional ? (
            <option value="">{t("documentForm.booleanUnset")}</option>
          ) : null}
          {field.nullable ? <option value="null">null</option> : null}
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      ) : field.kind === "literal" || field.kind === "null" ? (
        <div className="text-muted-foreground flex items-center gap-2 font-mono text-xs">
          <code>
            {stringifyJson(field.kind === "null" ? null : field.fixed)}
          </code>
          <span className="text-[10px]">{t("documentForm.fixedValue")}</span>
        </div>
      ) : field.kind === "json" ? (
        <Textarea
          id={id}
          rows={3}
          spellCheck={false}
          disabled={disabled}
          aria-invalid={invalid}
          placeholder={field.sample ?? "{}"}
          className="thin-scrollbar font-mono text-xs"
          value={value}
          onValueChange={(next) => onChange(next)}
        />
      ) : (
        <Input
          id={id}
          disabled={disabled}
          aria-invalid={invalid}
          placeholder={placeholder}
          // Raw text plus `inputMode`, not `type="number"`: a number input reports
          // an empty value for partial text such as `1.`, which would wipe the draft
          // while the user is still typing. Parsing happens on save instead.
          type="text"
          inputMode={
            field.kind === "number"
              ? "decimal"
              : field.kind === "bigint"
                ? "numeric"
                : undefined
          }
          className={cn(
            "h-8 text-xs",
            (field.kind === "id" ||
              field.kind === "number" ||
              field.kind === "bigint") &&
              "font-mono",
          )}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}

      {error ? <p className="text-destructive text-[11px]">{error}</p> : null}
    </div>
  );
}
