import CodeMirror from "@uiw/react-codemirror";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { useTheme } from "@/lib/theme";

/**
 * Drop-in replacement for the official dashboard's code editor.
 *
 * The official one uses Monaco; this uses CodeMirror 6 (the component library may differ), with the same capabilities:
 * - line numbers / active line highlight / bracket matching / folding;
 * - JSON / JavaScript (TypeScript) syntax highlighting;
 * - light and dark follow the dashboard theme;
 * - a read-only mode for the Schema / Generated views.
 */
export function CodeEditor({
  value,
  onChange,
  language = "javascript",
  readOnly = false,
  height = "18rem",
  className,
}: {
  value: string;
  onChange?: (value: string) => void;
  language?: "json" | "javascript";
  readOnly?: boolean;
  height?: string;
  className?: string;
}) {
  const { resolvedTheme } = useTheme();
  return (
    <div className={`overflow-hidden rounded-lg border border-border ${className ?? ""}`}>
      <CodeMirror
        value={value}
        height={height}
        theme={resolvedTheme === "dark" ? "dark" : "light"}
        editable={!readOnly}
        readOnly={readOnly}
        extensions={[language === "json" ? json() : javascript({ typescript: true })]}
        basicSetup={{
          lineNumbers: true,
          highlightActiveLine: true,
          highlightActiveLineGutter: true,
          foldGutter: true,
          bracketMatching: true,
          closeBrackets: true,
          autocompletion: true,
          indentOnInput: true,
        }}
        onChange={(next) => onChange?.(next)}
      />
    </div>
  );
}
