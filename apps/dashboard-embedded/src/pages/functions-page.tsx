import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@vultro/ui/components/card";
import { cn } from "@vultro/ui/lib/utils";
import { FieldLabel, JsonEditor } from "../components/json-editor";
import {
  isRecord,
  type DashboardClient,
  type DashboardFunction,
  type DashboardFunctionKind,
} from "../lib/api";
import { errorMessage, prettyJson } from "../lib/format";

interface FunctionsPageProps {
  client: DashboardClient;
  readOnly: boolean;
  refreshToken: number;
}

/** 函数类型对应的 Badge 颜色，让 query / mutation / action 一眼可区分。 */
const KIND_VARIANT: Record<DashboardFunctionKind, "secondary" | "default" | "outline"> = {
  query: "secondary",
  mutation: "default",
  action: "outline",
};

/**
 * 「函数」页：列出注册表里的所有函数，并用 JSON 参数直接执行。
 *
 * 执行走 `runtime.runDashboardFunction`，因此 internal 函数也可以在本地调试；
 * 只读模式下只允许跑 query，避免误触写入。
 */
export function FunctionsPage({ client, readOnly, refreshToken }: FunctionsPageProps) {
  const [functions, setFunctions] = useState<DashboardFunction[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [argsText, setArgsText] = useState("{}");
  const [result, setResult] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const runRequest = useRef(0);
  const [listError, setListError] = useState<string | null>(null);

  const loadFunctions = useCallback(async () => {
    setLoading(true);
    try {
      const response = await client.functions();
      setFunctions(response.functions);
      setSelectedPath((current) => current ?? response.functions[0]?.path ?? null);
      setListError(null);
    } catch (loadError) {
      setListError(errorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void loadFunctions();
  }, [loadFunctions, refreshToken]);

  const selected = useMemo(
    () => functions.find((fn) => fn.path === selectedPath) ?? null,
    [functions, selectedPath],
  );

  const blockedByReadOnly = readOnly && selected !== null && selected.kind !== "query";

  const selectFunction = (fn: DashboardFunction) => {
    runRequest.current += 1;
    setRunning(false);
    setSelectedPath(fn.path);
    setArgsText("{}");
    setResult(null);
    setRunError(null);
  };

  const run = async () => {
    if (!selected) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(argsText || "{}");
    } catch (parseError) {
      setRunError(`参数 JSON 解析失败：${errorMessage(parseError)}`);
      return;
    }
    if (!isRecord(parsed)) {
      setRunError("函数参数必须是一个 JSON 对象");
      return;
    }

    const requestId = ++runRequest.current;
    const isCurrent = () => requestId === runRequest.current;
    setRunning(true);
    setRunError(null);
    setResult(null);
    try {
      const response = await client.runFunction(selected.path, parsed);
      if (!isCurrent()) return;
      setResult(
        prettyJson({
          kind: response.kind,
          value: response.value,
          ...(response.version !== undefined ? { version: response.version } : {}),
        }),
      );
    } catch (executeError) {
      if (!isCurrent()) return;
      setRunError(errorMessage(executeError));
    } finally {
      if (isCurrent()) setRunning(false);
    }
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
      <Card size="sm" className="h-fit">
        <CardHeader>
          <CardTitle>函数</CardTitle>
          <CardDescription>{functions.length} 个已注册函数</CardDescription>
        </CardHeader>
        <CardContent className="space-y-1 p-2 pt-0">
          {loading && functions.length === 0 ? (
            <p className="px-2 py-3 text-xs text-muted-foreground">加载中…</p>
          ) : functions.length === 0 ? (
            <p className="px-2 py-3 text-xs text-muted-foreground">还没有注册函数</p>
          ) : (
            functions.map((fn) => (
              <button
                key={fn.path}
                type="button"
                onClick={() => selectFunction(fn)}
                className={cn(
                  "flex w-full flex-col gap-1 rounded-lg px-2 py-1.5 text-left transition-colors",
                  fn.path === selectedPath
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                )}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-xs">{fn.path}</span>
                  <Badge variant={KIND_VARIANT[fn.kind]}>{fn.kind}</Badge>
                </span>
                <span className="text-[11px] text-muted-foreground">
                  {fn.public ? "public" : "internal"}
                </span>
              </button>
            ))
          )}
        </CardContent>
      </Card>

      <div className="min-w-0 space-y-4">
        {listError && (
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {listError}
          </div>
        )}

        <Card size="sm">
          <CardHeader>
            <CardTitle className="font-mono text-sm">
              {selected?.path ?? "选择左侧函数"}
            </CardTitle>
            <CardDescription>
              {selected
                ? `${selected.module}.${selected.exportName} · ${selected.public ? "公开函数" : "internal 函数"}`
                : "选择函数后填写 JSON 参数并执行"}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="space-y-1">
              <FieldLabel>参数（JSON 对象）</FieldLabel>
              <JsonEditor
                value={argsText}
                onChange={setArgsText}
                rows={8}
                placeholder='{ "text": "hello" }'
                readOnly={blockedByReadOnly}
              />
            </div>

            {(blockedByReadOnly || runError) && (
              <p className={cn("text-xs", runError ? "text-destructive" : "text-muted-foreground")}>
                {runError ?? "Dashboard 处于只读模式，只能运行 query。"}
              </p>
            )}

            <div className="flex items-center gap-2">
              <Button onClick={run} disabled={!selected || running || blockedByReadOnly}>
                {running ? "运行中…" : "运行"}
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  runRequest.current += 1;
                  setRunning(false);
                  setArgsText("{}");
                  setResult(null);
                  setRunError(null);
                }}
                disabled={!selected}
              >
                重置
              </Button>
            </div>

            {result && (
              <div className="space-y-1">
                <FieldLabel>结果</FieldLabel>
                <pre className="max-h-96 overflow-auto rounded-lg border border-border/60 bg-muted/30 p-3 text-xs">
                  {result}
                </pre>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
