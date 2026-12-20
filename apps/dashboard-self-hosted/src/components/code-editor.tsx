import { lazy, Suspense } from "react";

const CodeEditorImpl = lazy(() => import("./code-editor-impl"));

export interface CodeEditorProps {
  value: string;
  onChange?: (value: string) => void;
  language?: "json" | "javascript";
  readOnly?: boolean;
  height?: string;
  className?: string;
}

/** 只有打开编辑器时才加载 CodeMirror 和语法解析器。 */
export function CodeEditor({
  className,
  height = "18rem",
  ...props
}: CodeEditorProps) {
  return (
    <div
      className={`border-border overflow-hidden rounded-lg border ${className ?? ""}`}
    >
      <Suspense
        fallback={
          <div
            aria-busy="true"
            className="bg-surface-soft"
            style={{ height }}
          />
        }
      >
        <CodeEditorImpl {...props} height={height} />
      </Suspense>
    </div>
  );
}
