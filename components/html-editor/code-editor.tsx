"use client";

import { closeCompletion } from "@codemirror/autocomplete";
import { indentWithTab } from "@codemirror/commands";
import { html } from "@codemirror/lang-html";
import { syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState } from "@codemirror/state";
import { closeSearchPanel } from "@codemirror/search";
import { keymap } from "@codemirror/view";
import { classHighlighter } from "@lezer/highlight";
import { EditorView, basicSetup } from "codemirror";
import { useTheme } from "next-themes";
import { useEffect, useRef } from "react";

// CodeMirror 6 in HTML mode. Only the editor dialog imports this, and the
// dialog is itself loaded on demand, so none of CodeMirror reaches a page until
// someone opens the editor.
//
// Uncontrolled: the document lives in CodeMirror, `initial` seeds it once, and
// every change is reported through `onChange`.

// Chrome from the app's tokens, so the editor follows the theme with no
// per-theme copy. Syntax colors are the one place that needs both: they're
// GitHub's light and dark palettes, every one at least 4.5:1 on --background.
const chrome = EditorView.baseTheme({
  "&": {
    height: "100%",
    fontSize: "0.8125rem",
    backgroundColor: "hsl(var(--background))",
    color: "hsl(var(--foreground))",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily:
      'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
    lineHeight: "1.6",
  },
  ".cm-content": { caretColor: "hsl(var(--foreground))" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "hsl(var(--foreground))" },
  ".cm-gutters": {
    backgroundColor: "hsl(var(--background))",
    color: "hsl(var(--muted-foreground))",
    borderRight: "1px solid hsl(var(--border))",
  },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "hsl(var(--accent) / 0.6)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    { backgroundColor: "hsl(var(--foreground) / 0.15)" },
  ".cm-matchingBracket": { backgroundColor: "hsl(var(--foreground) / 0.12)", outline: "none" },
  ".cm-tooltip": {
    backgroundColor: "hsl(var(--popover))",
    color: "hsl(var(--popover-foreground))",
    border: "1px solid hsl(var(--border))",
    borderRadius: "calc(var(--radius) - 2px)",
  },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "hsl(var(--accent))",
    color: "hsl(var(--accent-foreground))",
  },
  ".cm-panels": {
    backgroundColor: "hsl(var(--background))",
    color: "hsl(var(--foreground))",
  },
  "&light .tok-typeName, &light .tok-tagName": { color: "#116329" },
  "&light .tok-propertyName, &light .tok-attributeName": { color: "#0550ae" },
  "&light .tok-string, &light .tok-attributeValue": { color: "#0a3069" },
  "&light .tok-comment": { color: "#57606a", fontStyle: "italic" },
  "&light .tok-keyword, &light .tok-operator": { color: "#cf222e" },
  "&light .tok-number, &light .tok-atom, &light .tok-bool": { color: "#0550ae" },
  "&light .tok-meta, &light .tok-processingInstruction": { color: "#6639ba" },
  "&light .tok-invalid": { color: "#82071e" },
  "&dark .tok-typeName, &dark .tok-tagName": { color: "#7ee787" },
  "&dark .tok-propertyName, &dark .tok-attributeName": { color: "#79c0ff" },
  "&dark .tok-string, &dark .tok-attributeValue": { color: "#a5d6ff" },
  "&dark .tok-comment": { color: "#8b949e", fontStyle: "italic" },
  "&dark .tok-keyword, &dark .tok-operator": { color: "#ff7b72" },
  "&dark .tok-number, &dark .tok-atom, &dark .tok-bool": { color: "#79c0ff" },
  "&dark .tok-meta, &dark .tok-processingInstruction": { color: "#d2a8ff" },
  "&dark .tok-invalid": { color: "#ffa198" },
});

const darkness = (dark: boolean) => EditorView.theme({}, { dark });

export default function CodeEditor({
  initial,
  label,
  describedBy,
  onChange,
  onSave,
}: {
  initial: string;
  // The accessible name of the editing surface.
  label: string;
  describedBy?: string;
  onChange: (source: string) => void;
  // Mod-S.
  onSave: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const theme = useRef(new Compartment());
  // The latest callbacks, read by the listeners CodeMirror holds from mount.
  const handlers = useRef({ onChange, onSave });
  handlers.current = { onChange, onSave };
  const dark = useTheme().resolvedTheme === "dark";
  const initialDark = useRef(dark);

  useEffect(() => {
    if (!host.current) return;
    const contentAttributes: Record<string, string> = { "aria-label": label };
    if (describedBy) contentAttributes["aria-describedby"] = describedBy;
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: initial,
        extensions: [
          basicSetup,
          html({ autoCloseTags: true }),
          syntaxHighlighting(classHighlighter),
          chrome,
          theme.current.of(darkness(initialDark.current)),
          // Tab indents. Escape, then Tab, leaves the editor (see below).
          keymap.of([
            indentWithTab,
            {
              key: "Mod-s",
              preventDefault: true,
              run: () => {
                handlers.current.onSave();
                return true;
              },
            },
          ]),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of(contentAttributes),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) handlers.current.onChange(update.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = editor;
    editor.focus();

    // Escape is CodeMirror's: it closes autocomplete or the search panel, and
    // otherwise lets the next Tab leave the editor instead of indenting. The
    // dialog around the editor listens for Escape on the document in the
    // capture phase and marks the event handled, so CodeMirror never sees it.
    // Taking it at the window, one step earlier, keeps it here.
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !editor.contentDOM.contains(e.target as Node)) return;
      e.stopPropagation();
      e.preventDefault();
      if (!closeCompletion(editor) && !closeSearchPanel(editor)) editor.setTabFocusMode(2000);
    };
    window.addEventListener("keydown", onEscape, true);
    return () => {
      window.removeEventListener("keydown", onEscape, true);
      editor.destroy();
      view.current = null;
    };
    // Mount once: `initial` only seeds the document, and the label doesn't change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    view.current?.dispatch({ effects: theme.current.reconfigure(darkness(dark)) });
  }, [dark]);

  return <div ref={host} className="h-full min-h-0 overflow-hidden" />;
}
