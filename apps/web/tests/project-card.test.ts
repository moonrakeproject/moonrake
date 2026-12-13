import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(testsDir, "../src");
const projectCardPath = path.join(webSrcDir, "components/project/card.tsx");

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (/\.(ts|tsx|css)$/.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

test("ProjectCard renders MiniIcon with local ComponentIcon instead of simpleicons CDN", () => {
  const source = readFileSync(projectCardPath, "utf8");

  assert.doesNotMatch(source, /cdn\.simpleicons\.org/);
  assert.doesNotMatch(source, /\bimageSlugMap\b/);
  assert.doesNotMatch(source, /\bgetIconSlug\b/);
  assert.match(
    source,
    /import\s*\{\s*ComponentIcon\s*\}\s*from\s*"@\/components\/component\/node"/,
  );
  assert.match(
    source,
    /<ComponentIcon\s+image=\{image\}\s+name=\{name\}\s+size="xs"\s*\/>/,
  );
  assert.match(
    source,
    /<MiniIcon\s+image=\{data\.image\}\s+name=\{data\.label\}\s*\/>/,
  );
});

test("apps/web/src contains no CSP-blocked external simpleicons or CSS url() references", () => {
  const sourceFiles = collectSourceFiles(webSrcDir);
  assert.ok(sourceFiles.length > 0, "expected web source files");

  for (const filePath of sourceFiles) {
    const relPath = path.relative(webSrcDir, filePath);
    const content = readFileSync(filePath, "utf8");

    assert.doesNotMatch(
      content,
      /cdn\.simpleicons\.org/i,
      `${relPath} must not reference cdn.simpleicons.org`,
    );
    assert.doesNotMatch(
      content,
      /url\(\s*['"]?https?:\/\//i,
      `${relPath} must not use external http(s) CSS url() blocked by CSP img-src`,
    );
  }
});
