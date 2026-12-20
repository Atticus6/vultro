import { SettingsCard } from "@vultro/dashboard-ui";
import { useEffect, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Copy, Eye, EyeOff, MinusCircle, Pencil, Plus } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { Input } from "@vultro/ui/components/input";
import { useMutation } from "convex/react";
import { useSystemQuery } from "@/lib/deployment";
import { errorMessage } from "@/lib/format";
import { useI18n } from "@/lib/i18n";

/**
 * Settings → Environment Variables。
 *
 * The official UI is a read-only list by default: Name / masked Value + inline edit / copy / delete,
 * with Add + Copy All below. The input only expands while editing a row, avoiding accidental changes to live variables.
 * Vultro persists the variables in the deployment's `_vultro_project_settings`; the actual
 * runtime injection is still handled by the deployment platform (wrangler vars / .dev.vars / host env).
 */
export const Route = createFileRoute("/settings/environment-variables")({
  component: EnvironmentVariables,
});

interface EnvRow {
  name: string;
  value: string;
}

type SaveMutation = (args: { variables: EnvRow[] }) => Promise<unknown>;

function EnvironmentVariables() {
  const { t } = useI18n();
  const variables = useSystemQuery<EnvRow[]>(
    "_system/frontend/listEnvironmentVariables:default",
  );
  const save = useMutation(
    "_system/frontend/listEnvironmentVariables:set" as never,
  ) as unknown as SaveMutation;

  const [rows, setRows] = useState<EnvRow[]>([]);
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftValue, setDraftValue] = useState("");
  const [revealed, setRevealed] = useState<Set<number>>(new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!variables) return;
    setRows(variables.map((entry) => ({ name: entry.name, value: entry.value })));
  }, [variables]);

  async function persist(next: EnvRow[]) {
    setSaving(true);
    setError(null);
    try {
      await save({ variables: next.filter((row) => row.name.trim()) });
      setRows(next.filter((row) => row.name.trim()));
      return true;
    } catch (cause) {
      setError(errorMessage(cause));
      return false;
    } finally {
      setSaving(false);
    }
  }

  function startNew() {
    setEditing("new");
    setDraftName("");
    setDraftValue("");
    setError(null);
  }

  function startEdit(index: number, row: EnvRow) {
    setEditing(index);
    setDraftName(row.name);
    setDraftValue(row.value);
    setError(null);
  }

  async function commitEdit() {
    const entry = { name: draftName.trim(), value: draftValue };
    if (!entry.name) {
      setError(t("settings.env.nameRequired"));
      return;
    }
    const next =
      editing === "new"
        ? [...rows, entry]
        : rows.map((row, index) => (index === editing ? entry : row));
    if (await persist(next)) setEditing(null);
  }

  async function remove(index: number) {
    const next = rows.filter((_, rowIndex) => rowIndex !== index);
    await persist(next);
    setRevealed((current) => {
      const copy = new Set<number>();
      for (const value of current) {
        if (value < index) copy.add(value);
        else if (value > index) copy.add(value - 1);
      }
      return copy;
    });
  }

  function toggleReveal(index: number) {
    setRevealed((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }

  function copyAll() {
    const text = rows
      .filter((row) => row.name.trim())
      .map((row) => `${row.name}=${row.value}`)
      .join("\n");
    void navigator.clipboard.writeText(text).catch(() => undefined);
  }

  return (
    <SettingsCard>
      <h3 className="text-section-title">{t("settings.env.title")}</h3>
      <p className="mt-2 text-sm text-muted-foreground">
        {t("settings.env.description")}
      </p>

      <div className="mt-6 flex flex-col">
        {rows.length > 0 || editing !== null ? (
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-3 border-b border-border pb-2 text-xs text-muted-foreground">
            <span>{t("settings.env.name")}</span>
            <span>{t("settings.env.value")}</span>
            <span className="w-24" />
          </div>
        ) : null}

        {rows.map((row, index) =>
          editing === index ? (
            <div
              key={`edit-${index}`}
              className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-3 border-b border-border py-2 last:border-b-0"
            >
              <Input
                autoFocus
                aria-label={t("settings.env.nameAria", { index: index + 1 })}
                value={draftName}
                placeholder={t("settings.env.placeholderName")}
                onChange={(event) => setDraftName(event.target.value)}
              />
              <Input
                aria-label={t("settings.env.valueAria", { index: index + 1 })}
                data-agent-secret
                value={draftValue}
                placeholder={t("settings.env.placeholderValue")}
                onChange={(event) => setDraftValue(event.target.value)}
              />
              <div className="flex w-24 items-center justify-end gap-1">
                <Button size="sm" disabled={saving} onClick={() => void commitEdit()}>
                  {t("settings.env.save")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={saving}
                  onClick={() => setEditing(null)}
                >
                  {t("settings.env.cancel")}
                </Button>
              </div>
            </div>
          ) : (
            <div
              key={`${row.name}-${index}`}
              className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-3 border-b border-border py-3 last:border-b-0"
            >
              <span className="truncate font-mono text-sm font-medium">{row.name}</span>
              <span className="flex min-w-0 items-center gap-2">
                <span
                  className="truncate font-mono text-xs text-muted-foreground"
                  data-agent-secret
                >
                  {revealed.has(index)
                    ? row.value
                    : "•".repeat(Math.max(15, row.value.length))}
                </span>
              </span>
              <div className="flex w-24 items-center justify-end gap-1">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={
                    revealed.has(index)
                      ? t("settings.env.hideValue")
                      : t("settings.env.showValue")
                  }
                  title={
                    revealed.has(index)
                      ? t("settings.env.hideValue")
                      : t("settings.env.showValue")
                  }
                  onClick={() => toggleReveal(index)}
                >
                  {revealed.has(index) ? <EyeOff /> : <Eye />}
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("settings.env.editVariable")}
                  title={t("settings.env.editVariable")}
                  onClick={() => startEdit(index, row)}
                >
                  <Pencil />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("settings.env.copyValue")}
                  title={t("settings.env.copyValue")}
                  onClick={() =>
                    void navigator.clipboard.writeText(row.value).catch(() => undefined)
                  }
                >
                  <Copy />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("settings.env.deleteVariableAria", { name: row.name })}
                  title={t("settings.env.deleteVariable")}
                  data-agent-confirm={t("agent.confirm.deleteEnvVar", { name: row.name })}
                  className="text-destructive"
                  disabled={saving}
                  onClick={() => void remove(index)}
                >
                  <MinusCircle />
                </Button>
              </div>
            </div>
          ),
        )}

        {editing === "new" ? (
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-3 border-b border-border py-2">
            <Input
              autoFocus
              aria-label={t("settings.env.newName")}
              value={draftName}
              placeholder={t("settings.env.placeholderName")}
              onChange={(event) => setDraftName(event.target.value)}
            />
            <Input
              aria-label={t("settings.env.newValue")}
              value={draftValue}
              placeholder={t("settings.env.placeholderValue")}
              onChange={(event) => setDraftValue(event.target.value)}
            />
            <div className="flex w-24 items-center justify-end gap-1">
              <Button size="sm" disabled={saving} onClick={() => void commitEdit()}>
                {t("settings.env.save")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => setEditing(null)}
              >
                {t("settings.env.cancel")}
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {rows.length > 0 ? (
        <p className="mt-3 text-xs text-muted-foreground">{t("settings.env.tip")}</p>
      ) : null}

      <div className="mt-4 flex items-center justify-start gap-2">
        <Button variant="outline" size="sm" onClick={startNew} disabled={saving}>
          <Plus />
          {t("settings.env.add")}
        </Button>
        {rows.length > 0 ? (
          <Button variant="outline" size="sm" onClick={copyAll}>
            <Copy />
            {t("settings.env.copyAll")}
          </Button>
        ) : null}
      </div>

      {error ? <p className="mt-2 text-sm text-destructive">{error}</p> : null}
    </SettingsCard>
  );
}
