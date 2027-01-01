import path from "path";
import type { LanguageInfo } from "@backlens/ir";

export const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

// Declaration files have no bodies and minified bundles are generated code.
const IGNORED_SUFFIXES = [".d.ts", ".d.mts", ".d.cts", ".min.js"];

export const javascriptLanguage = {
  id: "javascript",
  displayName: "JavaScript/TypeScript",
  projectMarkers: ["package.json"],
  handles(file) {
    const lower = file.toLowerCase();
    if (IGNORED_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return false;
    return SOURCE_EXTENSIONS.includes(path.extname(lower));
  },
} as const satisfies LanguageInfo;
