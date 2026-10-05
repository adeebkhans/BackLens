import fs from "fs";
import path from "path";

export const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".vscode-test",
  ".svelte-kit",
]);

// Declaration files have no bodies and minified bundles are generated code.
const IGNORED_SUFFIXES = [".d.ts", ".d.mts", ".d.cts", ".min.js"];

/**
 * Recursively collects analyzable source files under `dir`.
 * Entries are sorted so output order is the same on every OS / filesystem.
 */
export function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;

  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) out.push(...collectSourceFiles(full));
      continue;
    }
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (IGNORED_SUFFIXES.some((suffix) => lower.endsWith(suffix))) continue;
    if (SOURCE_EXTENSIONS.includes(path.extname(lower))) out.push(full);
  }
  return out;
}

/** Project-relative path with forward slashes, used as the file key everywhere in the IR. */
export function toProjectPath(absPath: string, rootBase: string): string {
  return path.relative(rootBase, absPath).split(path.sep).join("/");
}
