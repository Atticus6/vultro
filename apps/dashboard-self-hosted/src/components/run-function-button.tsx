import { useEffect, useMemo, useState } from "react";
import { Play, Terminal } from "lucide-react";
import { useConvex } from "convex/react";
import { Button } from "@vultro/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@vultro/ui/components/dialog";
import { Label } from "@vultro/ui/components/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@vultro/ui/components/select";
import { Textarea } from "@vultro/ui/components/textarea";
import { JsonBlock } from "@/components/ui-kit";
import { useDeployment, useSystemQuery } from "@/lib/deployment";
import { errorMessage, parseJsonObject } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { parseComponentModules } from "@/lib/system-types";

/**
 * The official dashboard's "Run functions" shortcut in the bottom-right corner.
 *
 * Opens with `⌘/Ctrl + \``, listing every query / mutation / action across components / modules;
 * arguments are JSON and results show in the dialog. It reuses the same dynamic
 * FunctionReference (string path + componentPath) as the Functions page.
 */
export function RunFunctionButton() {
  const client = useConvex();
  const { target } = useDeployment();
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const [argsText, setArgsText] = useState("{}");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<unknown>(undefined);
  const [error, setError] = useState<string | null>(null);

  const moduleTree = useSystemQuery<unknown>(
    "_system/frontend/modules:listForAllComponents",
  );

  const functions = useMemo(() => {
    const entries: Array<{
      value: string;
      label: string;
      path: string;
      component: string | null;
      udfType: string;
    }> = [];
    for (const component of parseComponentModules(moduleTree)) {
      for (const module of component.modules) {
        const moduleName = module.fileName.replace(/\.js$/, "");
        for (const fn of module.module.functions) {
          const path = `${moduleName}:${fn.name}`;
          entries.push({
            value: component.component ? `${component.component}/${path}` : path,
            label: `${component.component ? `${component.component}/` : ""}${path} (${fn.udfType})`,
            path,
            component: component.component,
            udfType: fn.udfType,
          });
        }
      }
    }
    return entries.sort((a, b) => a.label.localeCompare(b.label));
  }, [moduleTree]);

  const current = functions.find((fn) => fn.value === selected);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        (event.key === "`" || event.code === "Backquote")
      ) {
        event.preventDefault();
        setOpen((value) => !value);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  async function run() {
    if (!current) return;
    setRunning(true);
    setError(null);
    setResult(undefined);
    try {
      const args = parseJsonObject(argsText, locale);
      const componentPath = current.component ?? undefined;
      let output: unknown;
      if (current.udfType === "Query") {
        output = await (
          client.query as unknown as (
            path: string,
            args: Record<string, unknown>,
            options?: { componentPath?: string },
          ) => Promise<unknown>
        )(current.path, args, componentPath ? { componentPath } : undefined);
      } else if (current.udfType === "Mutation") {
        output = await (
          client.mutation as unknown as (
            path: string,
            args: Record<string, unknown>,
            options?: { componentPath?: string },
          ) => Promise<unknown>
        )(current.path, args, componentPath ? { componentPath } : undefined);
      } else {
        output = await (
          client.action as unknown as (
            path: string,
            args: Record<string, unknown>,
            componentPath?: string,
          ) => Promise<unknown>
        )(current.path, args, componentPath);
      }
      setResult(output);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setRunning(false);
    }
  }

  return (
    <>
      <Button
        size="lg"
        className="fixed right-4 bottom-4 z-40 gap-2"
        onClick={() => setOpen(true)}
        title={
          target
            ? t("runFunction.connectedTo", { url: target.url })
            : t("runFunction.title")
        }
      >
        <Terminal />
        {t("runFunction.title")}
        <kbd className="rounded border border-primary-foreground/30 px-1 text-[10px] opacity-80">
          ⌘ + `
        </kbd>
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="w-[min(44rem,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>{t("runFunction.title")}</DialogTitle>
            <DialogDescription>{t("runFunction.description")}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <Label className="text-xs text-muted-foreground">
                {t("runFunction.function")}
              </Label>
              <Select
                items={functions.map((fn) => ({
                  value: fn.value,
                  label: fn.label,
                }))}
                value={selected || null}
                onValueChange={(value) => setSelected(value ?? "")}
              >
                <SelectTrigger aria-label={t("runFunction.function")} className="w-full">
                  <SelectValue placeholder={t("runFunction.selectFunction")} />
                </SelectTrigger>
                <SelectContent>
                  {functions.map((fn) => (
                    <SelectItem key={fn.value} value={fn.value}>
                      {fn.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <Label
                htmlFor="run-function-args"
                className="text-xs text-muted-foreground"
              >
                {t("runFunction.argumentsJson")}
              </Label>
              <Textarea
                id="run-function-args"
                aria-label={t("runFunction.argumentsJson")}
                className="thin-scrollbar min-h-32 font-mono text-xs"
                value={argsText}
                spellCheck={false}
                onValueChange={(value) => setArgsText(value)}
              />
            </div>
            {error ? (
              <p className="text-sm text-destructive">
                {t("runFunction.runFailed", { message: error })}
              </p>
            ) : null}
            {result !== undefined ? (
              <div className="flex flex-col gap-1">
                <Label className="text-xs text-muted-foreground">
                  {t("runFunction.result")}
                </Label>
                <JsonBlock value={result} maxHeight="16rem" />
              </div>
            ) : null}
            {!target ? (
              <p className="text-sm text-destructive">{t("runFunction.noDeployment")}</p>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              {t("common.close")}
            </Button>
            <Button
              data-agent-confirm={
                current && current.udfType !== "Query"
                  ? t("agent.confirm.runFunction", { name: current.label })
                  : undefined
              }
              onClick={() => void run()}
              disabled={!current || running || !target}
            >
              <Play />
              {running ? t("runFunction.running") : t("runFunction.run")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
