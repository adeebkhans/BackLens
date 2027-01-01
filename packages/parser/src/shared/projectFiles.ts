import fs from "fs";
import path from "path";
import { IgnoreFile, isIgnored } from "./gitignore";

/** Folders never analyzed, whether or not a .gitignore mentions them. */
const ALWAYS_IGNORED_DIRS = new Set([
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
  "__pycache__",
  ".venv",
  "venv",
]);

/**
 * Lists every file of a project that isn't ignored, as absolute paths in sorted order
 * (identical on every OS). Honors .gitignore files inside the project, and those above
 * it up to the repository root when the project is a folder inside a git repository.
 */
export function listProjectFiles(root: string): string[] {
  const out: string[] = [];
  const absRoot = path.resolve(root);
  if (fs.existsSync(absRoot)) walk(absRoot, ancestorIgnoreFiles(absRoot), out);
  return out;
}

/** Project-relative path with forward slashes, used as the file key everywhere in the IR. */
export function toProjectPath(absPath: string, rootBase: string): string {
  return path.relative(rootBase, absPath).split(path.sep).join("/");
}

function walk(dir: string, inherited: IgnoreFile[], out: string[]) {
  const own = IgnoreFile.load(dir);
  const ignoreFiles = own ? [...inherited, own] : inherited;

  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ALWAYS_IGNORED_DIRS.has(entry.name) || isIgnored(ignoreFiles, full, true)) continue;
      walk(full, ignoreFiles, out);
    } else if (entry.isFile() && !isIgnored(ignoreFiles, full, false)) {
      out.push(full);
    }
  }
}

/** .gitignore files of the directories above `root`, outermost first, when `root` is inside a git repository. */
function ancestorIgnoreFiles(root: string): IgnoreFile[] {
  if (fs.existsSync(path.join(root, ".git"))) return [];
  const ancestors: string[] = [];
  for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
    ancestors.push(dir);
    if (fs.existsSync(path.join(dir, ".git"))) {
      return ancestors
        .reverse()
        .map((d) => IgnoreFile.load(d))
        .filter((f): f is IgnoreFile => f !== null);
    }
    if (path.dirname(dir) === dir) return []; // not inside a repository
  }
}
