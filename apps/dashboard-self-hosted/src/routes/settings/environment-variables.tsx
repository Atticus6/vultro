import { useEffect, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Copy, Eye, EyeOff, MinusCircle, Pencil, Plus } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { Input } from "@vultro/ui/components/input";
import { useMutation } from "convex/react";
import { useSystemQuery } from "@/lib/deployment";
import { errorMessage } from "@/lib/format";

/**
 * Settings → Environment Variables。
 *
 * 官方默认是只读列表：Name / 掩码后的 Value + 行内编辑 / 复制 / 删除，
 * 底部 Add + Copy All。编辑某一行时才展开输入框，避免误改线上变量。
 * Vultro 把变量持久化到 deployment 的 `_vultro_project_settings`；实际
 * 运行时注入仍由部署平台负责（wrangler vars / .dev.vars / 宿主 env）。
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
      setError("Name is required.");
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
    <section className="rounded-xl border border-border bg-card p-6">
      <h3 className="text-lg font-semibold">Environment Variables</h3>
      <p className="mt-2 text-sm text-muted-foreground">
        View and configure environment variables for your deployment.
      </p>

      <div className="mt-6 flex flex-col">
        {rows.length > 0 || editing !== null ? (
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-3 border-b border-border pb-2 text-xs text-muted-foreground">
            <span>Name</span>
            <span>Value</span>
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
                aria-label={`Name ${index + 1}`}
                value={draftName}
                placeholder="MY_VARIABLE"
                onChange={(event) => setDraftName(event.target.value)}
              />
              <Input
                aria-label={`Value ${index + 1}`}
                value={draftValue}
                placeholder="value"
                onChange={(event) => setDraftValue(event.target.value)}
              />
              <div className="flex w-24 items-center justify-end gap-1">
                <Button size="sm" disabled={saving} onClick={() => void commitEdit()}>
                  Save
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={saving}
                  onClick={() => setEditing(null)}
                >
                  Cancel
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
                <span className="truncate font-mono text-xs text-muted-foreground">
                  {revealed.has(index)
                    ? row.value
                    : "•".repeat(Math.max(15, row.value.length))}
                </span>
              </span>
              <div className="flex w-24 items-center justify-end gap-1">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={revealed.has(index) ? "Hide value" : "Show value"}
                  title={revealed.has(index) ? "Hide value" : "Show value"}
                  onClick={() => toggleReveal(index)}
                >
                  {revealed.has(index) ? <EyeOff /> : <Eye />}
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Edit variable"
                  title="Edit variable"
                  onClick={() => startEdit(index, row)}
                >
                  <Pencil />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Copy value"
                  title="Copy value"
                  onClick={() =>
                    void navigator.clipboard.writeText(row.value).catch(() => undefined)
                  }
                >
                  <Copy />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Delete variable"
                  title="Delete variable"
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
              aria-label="New name"
              value={draftName}
              placeholder="MY_VARIABLE"
              onChange={(event) => setDraftName(event.target.value)}
            />
            <Input
              aria-label="New value"
              value={draftValue}
              placeholder="value"
              onChange={(event) => setDraftValue(event.target.value)}
            />
            <div className="flex w-24 items-center justify-end gap-1">
              <Button size="sm" disabled={saving} onClick={() => void commitEdit()}>
                Save
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => setEditing(null)}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {rows.length > 0 ? (
        <p className="mt-3 text-xs text-muted-foreground">
          Tip: Paste your .env file directly into here!
        </p>
      ) : null}

      <div className="mt-4 flex items-center justify-start gap-2">
        <Button variant="outline" size="sm" onClick={startNew} disabled={saving}>
          <Plus />
          Add
        </Button>
        {rows.length > 0 ? (
          <Button variant="outline" size="sm" onClick={copyAll}>
            <Copy />
            Copy All
          </Button>
        ) : null}
      </div>

      {error ? <p className="mt-2 text-sm text-destructive">{error}</p> : null}
    </section>
  );
}
