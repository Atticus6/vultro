import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import { Textarea } from "@vultro/ui/components/textarea";
import { cn } from "@vultro/ui/lib/utils";
import { Play, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

/** Text used by the shared function runner. */
export interface FunctionRunnerLabels {
  title: string;
  argsValidator: string;
  noValidator: string;
  argumentsJson: string;
  run: (type: string) => string;
  running: string;
  success: string;
  output: string;
  close: string;
  invalidJson: string;
}

const DEFAULT_LABELS: FunctionRunnerLabels = {
  title: "Function input",
  argsValidator: "Args validator",
  noValidator: "This function has no argument validator.",
  argumentsJson: "Arguments (JSON)",
  run: (type) => "Run " + type,
  running: "Running…",
  success: "Success",
  output: "Output",
  close: "Close function runner",
  invalidJson: "Arguments must be a JSON object.",
};

/**
 * Shared bottom-sheet function runner.
 *
 * The embedded dashboard and the hosted console use the same panel: path/type,
 * optional validator, a JSON argument editor, and the result or error. Data
 * access stays in the caller through `onRun`.
 */
export function FunctionRunnerPanel({
  open,
  onOpenChange,
  functionPath,
  functionType,
  component,
  validator,
  labels,
  onRun,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  functionPath: string;
  functionType: string;
  component?: string | null;
  validator?: unknown;
  labels?: Partial<FunctionRunnerLabels>;
  onRun: (args: Record<string, unknown>) => Promise<unknown>;
}) {
  const l = { ...DEFAULT_LABELS, ...labels };
  const [args, setArgs] = useState("{}");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<unknown>(undefined);
  const [error, setError] = useState<string | null>(null);
  // 每次打开 / 切换函数都开启新会话；旧请求完成后不能写入新面板。
  const sessionRef = useRef(0);

  useEffect(() => {
    if (!open) return;
    sessionRef.current += 1;
    setArgs("{}");
    setResult(undefined);
    setError(null);
    setRunning(false);
  }, [open, functionPath]);

  if (!open) return null;

  async function run() {
    setError(null);
    setResult(undefined);
    let parsed: unknown;
    try {
      parsed = JSON.parse(args.trim() || "{}");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : l.invalidJson);
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setError(l.invalidJson);
      return;
    }
    const session = sessionRef.current;
    setRunning(true);
    try {
      const value = await onRun(parsed as Record<string, unknown>);
      if (session === sessionRef.current) setResult(value);
    } catch (cause) {
      if (session === sessionRef.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (session === sessionRef.current) setRunning(false);
    }
  }

  return (
    <div className="border-border bg-canvas fixed inset-x-0 bottom-0 z-40 flex h-[46vh] min-h-72 flex-col border-t shadow-[0_-8px_24px_rgb(0_0_0/0.08)]">
      <div className="border-border flex h-10 shrink-0 items-center justify-between border-b px-4">
        <span className="text-[13px] font-medium">{l.title}</span>
        <div className="flex items-center gap-2">
          {running ? (
            <span className="text-muted-foreground text-[11px]">
              {l.running}
            </span>
          ) : result !== undefined ? (
            <span className="text-success text-[11px]">{l.success}</span>
          ) : null}
          <span className="text-muted-foreground text-[11px]">{l.output}</span>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={l.close}
            onClick={() => onOpenChange(false)}
          >
            <X />
          </Button>
        </div>
      </div>
      <div className="divide-border grid min-h-0 flex-1 grid-cols-1 divide-y md:grid-cols-2 md:divide-x md:divide-y-0">
        <div className="thin-scrollbar flex min-h-0 flex-col gap-3 overflow-y-auto p-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="border-border text-muted-foreground rounded-sm border px-1.5 py-0.5 font-mono text-[11px]">
              {component ? component + "/" : ""}
              {functionPath}
            </span>
            <Badge variant="secondary">{functionType}</Badge>
          </div>
          <label className="flex flex-col gap-1">
            <span className="text-label-md text-muted-foreground">
              {l.argsValidator}
            </span>
            {validator == null ? (
              <p className="text-caption-md text-muted-foreground">
                {l.noValidator}
              </p>
            ) : (
              <pre className="thin-scrollbar border-border bg-surface-soft max-h-24 overflow-auto rounded-sm border p-2 font-mono text-[11px]">
                {JSON.stringify(validator, null, 2)}
              </pre>
            )}
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-label-md text-muted-foreground">
              {l.argumentsJson}
            </span>
            <Textarea
              value={args}
              onChange={(event) => setArgs(event.target.value)}
              spellCheck={false}
              className="min-h-40 font-mono text-[12px]"
            />
          </label>
          <Button
            className="w-full"
            onClick={() => void run()}
            disabled={running}
          >
            <Play />
            {running ? l.running : l.run(functionType)}
          </Button>
        </div>
        <div className="thin-scrollbar min-h-0 overflow-auto p-4">
          {error ? (
            <p className="text-destructive text-[12px]">{error}</p>
          ) : result !== undefined ? (
            <pre className="font-mono text-[11px] leading-relaxed">
              {JSON.stringify(
                result,
                (_key, item) =>
                  typeof item === "bigint" ? item.toString() : item,
                2,
              )}
            </pre>
          ) : (
            <p className={cn("text-muted-foreground text-[12px]")}>
              {l.output}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
