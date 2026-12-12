// @ts-check

import { satteri } from "@astrojs/markdown-satteri";
import starlight from "@astrojs/starlight";
import { release } from "@moonrake/ui/release";
import { defineConfig } from "astro/config";
import starlightThemeBlack from "starlight-theme-black";
import { releasePlugin } from "./src/plugins/release.ts";
import { moonrakeDarkTheme } from "./src/themes/moonrake-dark.ts";

// https://astro.build/config
export default defineConfig({
  site: "https://moonrake.io",
  base: "/docs",
  prefetch: true,
  markdown: {
    // Fills in <version> and drops pre-release notices once stable.
    processor: satteri({
      mdastPlugins: [releasePlugin.plugin(release.current())],
    }),
  },
  integrations: [
    starlight({
      title: "Moonrake",
      description:
        "Documentation for Moonrake — open source platform for deploying apps and plugins on Kubernetes.",
      favicon: "/favicon.svg",
      logo: {
        dark: "./src/assets/logo-dark.svg",
        light: "./src/assets/logo-light.svg",
      },
      components: {
        Sidebar: "./src/components/Sidebar.astro",
        TableOfContents: "./src/components/TableOfContents.astro",
      },
      expressiveCode: {
        themes: [
          moonrakeDarkTheme,
          "vesper",
          "github-dark-default",
          "min-dark",
          "poimandres",
          "night-owl",
          "github-light-default",
        ],
        themeCssSelector: (theme) =>
          theme.name === "github-light-default"
            ? '[data-theme="light"]'
            : `:not([data-theme="light"])[data-ec-theme="${theme.name}"]`,
      },
      customCss: ["./src/styles/custom.css"],
      head: [
        {
          tag: "meta",
          attrs: { name: "theme-color", content: "#0e1011" },
        },
        {
          tag: "link",
          attrs: { rel: "preconnect", href: "https://fonts.googleapis.com" },
        },
        {
          tag: "link",
          attrs: {
            rel: "preconnect",
            href: "https://fonts.gstatic.com",
            crossorigin: "",
          },
        },
        {
          tag: "link",
          attrs: {
            rel: "stylesheet",
            href: "https://fonts.googleapis.com/css2?family=Newsreader:opsz,wght@6..72,500&display=swap",
          },
        },
        {
          tag: "script",
          content:
            "(() => { try { if (!localStorage.getItem('starlight-theme')) { localStorage.setItem('starlight-theme', 'dark'); document.documentElement.dataset.theme = 'dark'; } document.documentElement.dataset.ecTheme = localStorage.getItem('moonrake-ec-theme') || 'moonrake-dark'; const p = location.pathname; document.documentElement.dataset.docsSection = p.startsWith('/docs/plugins') ? 'plugins' : p.startsWith('/docs/reference') ? 'reference' : 'docs'; } catch {} })();",
        },
      ],
      plugins: [
        starlightThemeBlack({
          navLinks: [
            {
              label: "Home",
              link: process.argv.includes("dev")
                ? "http://localhost:4321/"
                : "https://moonrake.io/",
            },
            { label: "Docs", link: "/" },
            { label: "Plugins", link: "/plugins/" },
            { label: "Reference", link: "/reference/api/" },
          ],
        }),
      ],
      social: [
        {
          icon: "github",
          label: "GitHub",
          href: "https://github.com/moonrakeproject/moonrake",
        },
      ],
      sidebar: [
        {
          label: "Getting Started",
          items: [
            { label: "Introduction", slug: "getting-started/introduction" },
            { label: "Installation", slug: "getting-started/installation" },
            { label: "Quickstart", slug: "getting-started/quickstart" },
          ],
        },
        {
          label: "Guides",
          items: [
            {
              label: "Deployments & Promotion",
              slug: "guides/deployments-and-promotion",
            },
            {
              label: "Domains & Gateway API",
              slug: "guides/domains-and-gateway",
            },
            { label: "Access & SSO", slug: "guides/access-and-sso" },
          ],
        },
        {
          label: "Using Plugins",
          items: [{ label: "Plugins Overview", slug: "plugins" }],
        },
        {
          label: "Authoring Plugins",
          items: [{ label: "Build a Plugin", slug: "plugins/build-a-plugin" }],
        },
        {
          label: "Reference",
          items: [
            { label: "API Reference", slug: "reference/api" },
            { label: "Helm Configuration", slug: "reference/helm-values" },
            { label: "Troubleshooting", slug: "reference/troubleshooting" },
          ],
        },
      ],
    }),
  ],
});
