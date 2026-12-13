import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import { json } from "@codemirror/lang-json";
import { sql } from "@codemirror/lang-sql";
import {
  bracketMatching,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers as lineNumbersExt,
  placeholder as placeholderExt,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useEffect, useRef } from "react";
import { cn } from "../lib/utils";

export type CodeEditorLanguage = "sql" | "json" | "text";

export interface CodeEditorProps {
  value: string;
  onChange?: (value: string) => void;
  language?: CodeEditorLanguage;
  readOnly?: boolean;
  placeholder?: string;
  lineNumbers?: boolean;
  wrapLines?: boolean;
  minHeight?: string | number;
  maxHeight?: string | number;
  onSubmit?: (value: string) => void;
  ariaLabel?: string;
  className?: string;
}

const moonrakeHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword], color: "var(--syntax-key)", fontWeight: "500" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--syntax-key)" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--syntax-val)" },
  { tag: [tags.number, tags.bool, tags.atom], color: "var(--syntax-num)" },
  { tag: [tags.typeName, tags.className, tags.standard(tags.name)], color: "var(--syntax-kind)" },
  { tag: [tags.comment, tags.punctuation, tags.bracket, tags.null], color: "var(--syntax-dim)" },
]);

function buildMoonrakeTheme(
  minHeight: string | number | undefined,
  maxHeight: string | number | undefined,
): Extension {
  const minH = typeof minHeight === "number" ? `${minHeight}px` : minHeight;
  const maxH = typeof maxHeight === "number" ? `${maxHeight}px` : maxHeight;

  return EditorView.theme({
    "&": {
      backgroundColor: "var(--surface)",
      color: "var(--foreground)",
      fontFamily: "var(--font-mono)",
      fontSize: "12.5px",
      lineHeight: "1.6",
      minHeight: minH ?? "140px",
      maxHeight: maxH ?? "none",
    },
    ".cm-scroller": {
      fontFamily: "var(--font-mono)",
      overflow: "auto",
      minHeight: minH ?? "140px",
      maxHeight: maxH ?? "none",
    },
    ".cm-content": {
      padding: "10px 12px",
      caretColor: "var(--primary)",
    },
    ".cm-focused": {
      outline: "none",
    },
    ".cm-gutters": {
      backgroundColor: "var(--surface)",
      color: "var(--muted-foreground)",
      borderRight: "1px solid var(--border)",
      userSelect: "none",
    },
    ".cm-lineNumbers .cm-gutterElement": {
      padding: "0 8px 0 10px",
      minWidth: "2.25rem",
      opacity: "0.65",
    },
    ".cm-activeLine": {
      backgroundColor: "color-mix(in oklch, var(--foreground) 3%, transparent)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "color-mix(in oklch, var(--foreground) 4%, transparent)",
      color: "var(--foreground)",
    },
    ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection":
      {
        backgroundColor: "color-mix(in oklch, var(--primary) 20%, transparent)",
      },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "var(--primary)",
    },
    ".cm-placeholder": {
      color: "var(--muted-foreground)",
    },
  });
}

function resolveLanguageExtension(language: CodeEditorLanguage): Extension {
  switch (language) {
    case "sql":
      return sql();
    case "json":
      return json();
    case "text":
      return [];
  }
}

export interface CodeEditorDocView {
  state: {
    doc: {
      toString(): string;
    };
  };
  dispatch(spec: {
    changes: { from: number; to: number; insert: string };
  }): void;
}

export interface CodeEditorDocUpdate {
  docChanged: boolean;
  state: {
    doc: {
      toString(): string;
    };
  };
}

export interface SyncControlledValueArgs {
  view: CodeEditorDocView;
  value: string;
  syncingRef: { current: boolean };
}

export interface HandleDocUpdateArgs {
  update: CodeEditorDocUpdate;
  syncingRef: { current: boolean };
  onChange?: (value: string) => void;
}

function syncControlledValue({
  view,
  value,
  syncingRef,
}: SyncControlledValueArgs): boolean {
  const currentDoc = view.state.doc.toString();
  if (value === currentDoc) return false;
  syncingRef.current = true;
  try {
    view.dispatch({
      changes: { from: 0, to: currentDoc.length, insert: value },
    });
  } finally {
    syncingRef.current = false;
  }
  return true;
}

function handleDocUpdate({
  update,
  syncingRef,
  onChange,
}: HandleDocUpdateArgs): void {
  if (update.docChanged && !syncingRef.current) {
    onChange?.(update.state.doc.toString());
  }
}

const codeEditor = {
  syncControlledValue,
  handleDocUpdate,
};

function CodeEditor({
  value,
  onChange,
  language = "text",
  readOnly = false,
  placeholder,
  lineNumbers = true,
  wrapLines = false,
  minHeight = "140px",
  maxHeight,
  onSubmit,
  ariaLabel = "Code editor",
  className,
}: CodeEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const syncingRef = useRef(false);
  const onChangeRef = useRef(onChange);
  const onSubmitRef = useRef(onSubmit);
  const languageCompartmentRef = useRef(new Compartment());
  const readOnlyCompartmentRef = useRef(new Compartment());
  const lineNumbersCompartmentRef = useRef(new Compartment());
  const wrapCompartmentRef = useRef(new Compartment());
  const themeCompartmentRef = useRef(new Compartment());
  const placeholderCompartmentRef = useRef(new Compartment());
  const initialValueRef = useRef(value);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    onSubmitRef.current = onSubmit;
  }, [onSubmit]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const submitKeymap = keymap.of([
      {
        key: "Mod-Enter",
        run: (view) => {
          if (!onSubmitRef.current) return false;
          onSubmitRef.current(view.state.doc.toString());
          return true;
        },
      },
    ]);

    const state = EditorState.create({
      doc: initialValueRef.current,
      extensions: [
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        syntaxHighlighting(moonrakeHighlightStyle),
        submitKeymap,
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
        EditorView.contentAttributes.of({ "aria-label": ariaLabel }),
        languageCompartmentRef.current.of(resolveLanguageExtension(language)),
        readOnlyCompartmentRef.current.of([
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
        ]),
        lineNumbersCompartmentRef.current.of(
          lineNumbers ? lineNumbersExt() : [],
        ),
        wrapCompartmentRef.current.of(
          wrapLines ? EditorView.lineWrapping : [],
        ),
        themeCompartmentRef.current.of(buildMoonrakeTheme(minHeight, maxHeight)),
        placeholderCompartmentRef.current.of(
          placeholder ? placeholderExt(placeholder) : [],
        ),
        EditorView.updateListener.of((update) => {
          codeEditor.handleDocUpdate({
            update,
            syncingRef,
            onChange: onChangeRef.current,
          });
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Mount once; dynamic config updates are reconfigured via compartments below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    codeEditor.syncControlledValue({
      view,
      value,
      syncingRef,
    });
  }, [value]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: languageCompartmentRef.current.reconfigure(
        resolveLanguageExtension(language),
      ),
    });
  }, [language]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: readOnlyCompartmentRef.current.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  }, [readOnly]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: lineNumbersCompartmentRef.current.reconfigure(
        lineNumbers ? lineNumbersExt() : [],
      ),
    });
  }, [lineNumbers]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: wrapCompartmentRef.current.reconfigure(
        wrapLines ? EditorView.lineWrapping : [],
      ),
    });
  }, [wrapLines]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: themeCompartmentRef.current.reconfigure(
        buildMoonrakeTheme(minHeight, maxHeight),
      ),
    });
  }, [minHeight, maxHeight]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: placeholderCompartmentRef.current.reconfigure(
        placeholder ? placeholderExt(placeholder) : [],
      ),
    });
  }, [placeholder]);

  return (
    <div
      data-slot="code-editor"
      data-language={language}
      data-readonly={readOnly || undefined}
      className={cn(
        "overflow-hidden rounded-lg border border-border bg-surface transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30",
        className,
      )}
    >
      <div ref={hostRef} className="w-full" />
    </div>
  );
}

export { CodeEditor, codeEditor };
