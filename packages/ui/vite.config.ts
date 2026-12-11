import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const externalPatterns = [
  /^node:/,
  /^react($|\/)/,
  /^react-dom($|\/)/,
  /^react-aria-components($|\/)/,
  /^@codemirror\//,
  /^@lezer\//,
  /^class-variance-authority($|\/)/,
  /^clsx($|\/)/,
  /^lucide-react($|\/)/,
  /^sonner($|\/)/,
  /^tailwind-merge($|\/)/,
];

function isExternal(id: string): boolean {
  return externalPatterns.some((pattern) => pattern.test(id));
}

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
    lib: {
      entry: {
        index: path.resolve(import.meta.dirname, "src/index.ts"),
        brand: path.resolve(import.meta.dirname, "src/brand.ts"),
        release: path.resolve(import.meta.dirname, "src/release.ts"),
      },
      formats: ["es"],
    },
    rolldownOptions: {
      external: isExternal,
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
      },
    },
  },
});
