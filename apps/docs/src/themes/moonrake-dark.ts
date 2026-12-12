interface ShikiThemeDefinition {
  readonly name: string;
  readonly type: "dark" | "light";
  readonly colors: Record<string, string>;
  readonly tokenColors: readonly {
    readonly scope: readonly string[];
    readonly settings: {
      readonly foreground?: string;
      readonly fontStyle?: string;
    };
  }[];
}

export const moonrakeDarkTheme: ShikiThemeDefinition = {
  name: "moonrake-dark",
  type: "dark",
  colors: {
    "editor.background": "#0a0c0d",
    "editor.foreground": "#d8dfe2",
  },
  tokenColors: [
    {
      scope: ["comment", "punctuation.definition.comment"],
      settings: { foreground: "#606b70", fontStyle: "italic" },
    },
    {
      scope: [
        "keyword",
        "keyword.control",
        "keyword.operator.new",
        "keyword.operator.expression",
        "storage.type",
        "storage.modifier",
      ],
      settings: { foreground: "#e57a5b" },
    },
    {
      scope: [
        "string",
        "string.quoted",
        "string.template",
        "punctuation.definition.string",
      ],
      settings: { foreground: "#9dc9b2" },
    },
    {
      scope: [
        "entity.name.function",
        "support.function",
        "meta.function-call entity.name.function",
      ],
      settings: { foreground: "#f2f4f4" },
    },
    {
      scope: [
        "entity.name.type",
        "entity.name.class",
        "support.type",
        "support.class",
      ],
      settings: { foreground: "#d8b48a" },
    },
    {
      scope: [
        "variable.other.property",
        "variable.object.property",
        "meta.object-literal.key",
        "entity.name.tag",
        "support.type.property-name",
      ],
      settings: { foreground: "#a6bcc7" },
    },
    {
      scope: [
        "constant.numeric",
        "constant.language",
        "constant.character",
        "variable.language",
      ],
      settings: { foreground: "#e69d78" },
    },
    {
      scope: ["variable", "variable.parameter", "variable.other.readwrite"],
      settings: { foreground: "#d8dfe2" },
    },
    {
      scope: [
        "punctuation",
        "keyword.operator",
        "meta.brace",
        "punctuation.separator",
        "punctuation.accessor",
      ],
      settings: { foreground: "#78848a" },
    },
  ],
};
