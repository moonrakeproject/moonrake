import type { SatteriProcessorOptions } from "@astrojs/markdown-satteri";
import type { Release } from "@moonrake/ui/release";

type MdastPlugin = NonNullable<SatteriProcessorOptions["mdastPlugins"]>[number];

interface Node {
  readonly type: string;
  readonly value?: string;
  readonly children?: readonly Node[];
  readonly data?: { readonly directiveLabel?: boolean | null } | null;
}

const placeholder = "<version>";

/** Text of a node and its children. */
function text(node: Node): string {
  return node.value ?? (node.children ?? []).map(text).join("");
}

/** A `:::caution[Alpha]` aside (or Beta, Release candidate). */
function isPreReleaseNotice(node: {
  readonly name: string;
  readonly children: readonly Node[];
}): boolean {
  if (node.name !== "caution") return false;
  const label = node.children.find((child) => child.data?.directiveLabel);
  return (
    label !== undefined &&
    /^(alpha|beta|release candidate)$/i.test(text(label).trim())
  );
}

/**
 * Fills the docs in from the current release so no page hard-codes a
 * version: `<version>` in text and code becomes the release's version, and
 * pre-release notices (`:::caution[Alpha]`) are dropped once the release is
 * stable. Without a known release, pages stay as written.
 *
 * Starlight adds its own plugins after this one, so notices are still
 * directives here, before they become asides.
 */
function plugin(current: Release | undefined): MdastPlugin {
  if (!current) return null;
  const fill = (value: string) =>
    value.replaceAll(placeholder, current.version);
  return {
    // The version in the name puts it in Astro's config digest, so a new
    // release clears Astro's cache of rendered pages.
    name: `moonrake-release@${current.version}`,
    text(node, ctx) {
      if (node.value.includes(placeholder))
        ctx.replaceNode(node, { type: "text", value: fill(node.value) });
    },
    inlineCode(node, ctx) {
      if (node.value.includes(placeholder))
        ctx.replaceNode(node, { type: "inlineCode", value: fill(node.value) });
    },
    code(node, ctx) {
      if (node.value.includes(placeholder)) {
        ctx.replaceNode(node, {
          type: "code",
          lang: node.lang,
          meta: node.meta,
          value: fill(node.value),
        });
      }
    },
    containerDirective(node, ctx) {
      if (current.stage === "stable" && isPreReleaseNotice(node))
        ctx.removeNode(node);
    },
  };
}

export const releasePlugin = { plugin };
