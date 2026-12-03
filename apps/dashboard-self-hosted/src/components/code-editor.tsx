import CodeMirror from "@uiw/react-codemirror";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { useTheme } from "@/lib/theme";

/**
 * 官方 dashboard 的代码编辑器替代。
 *
 * 官方用 Monaco；这里用 CodeMirror 6（组件库允许不同），能力保持一致：
 * - 行号 / 当前行高亮 / 括号匹配 / 折叠；
 * - JSON / JavaScript(TypeScript) 语法高亮；
 * - 深浅色跟随 dashboard 主题；
 * - 只读模式用于 Schema / Generated 视图。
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
