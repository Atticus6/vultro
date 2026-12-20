import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import CodeMirror from "@uiw/react-codemirror";

import { useTheme } from "@/lib/theme";

import type { CodeEditorProps } from "./code-editor";

export default function CodeEditorImpl({
  value,
  onChange,
  language = "javascript",
  readOnly = false,
  height = "18rem",
}: Omit<CodeEditorProps, "className">) {
  const { resolvedTheme } = useTheme();
  return (
    <CodeMirror
      value={value}
      height={height}
      theme={resolvedTheme === "dark" ? "dark" : "light"}
      editable={!readOnly}
      readOnly={readOnly}
      extensions={[
        language === "json" ? json() : javascript({ typescript: true }),
      ]}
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
  );
}
