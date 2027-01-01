import path from "path";

export const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

// Declaration files have no bodies and minified bundles are generated code.
const IGNORED_SUFFIXES = [".d.ts", ".d.mts", ".d.cts", ".min.js"];

/** Whether the JavaScript/TypeScript analyzer handles this file. */
export function isJavaScriptSource(file: string): boolean {
  const lower = file.toLowerCase();
  if (IGNORED_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return false;
  return SOURCE_EXTENSIONS.includes(path.extname(lower));
}
