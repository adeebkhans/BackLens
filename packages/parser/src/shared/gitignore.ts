import fs from "fs";
import path from "path";

type Rule = { regex: RegExp; negate: boolean; dirOnly: boolean };

/**
 * One .gitignore file. Supports the common syntax: comments, `!` negation,
 * trailing `/` for directories, leading or inner `/` anchoring, `*`, `?`,
 * `[...]` and `**`.
 */
export class IgnoreFile {
  private constructor(
    readonly dir: string,
    private readonly rules: Rule[]
  ) {}

  /** Loads `<dir>/.gitignore`, or returns null when there is none (or it has no rules). */
  static load(dir: string): IgnoreFile | null {
    let text: string;
    try {
      text = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
    } catch {
      return null;
    }
    const rules = text
      .split(/\r?\n/)
      .map(compileRule)
      .filter((rule): rule is Rule => rule !== null);
    return rules.length > 0 ? new IgnoreFile(dir, rules) : null;
  }

  /** true (ignored) / false (re-included by `!`) when a rule matches, undefined otherwise. */
  match(absPath: string, isDir: boolean): boolean | undefined {
    const rel = path.relative(this.dir, absPath).split(path.sep).join("/");
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
    let result: boolean | undefined;
    for (const rule of this.rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.regex.test(rel)) result = !rule.negate; // the last matching rule wins
    }
    return result;
  }
}

/** Applies .gitignore files from the outermost to the innermost; deeper files override. */
export function isIgnored(ignoreFiles: readonly IgnoreFile[], absPath: string, isDir: boolean): boolean {
  let ignored = false;
  for (const file of ignoreFiles) {
    const result = file.match(absPath, isDir);
    if (result !== undefined) ignored = result;
  }
  return ignored;
}

function compileRule(line: string): Rule | null {
  let pattern = line.replace(/\s+$/, "");
  if (!pattern || pattern.startsWith("#")) return null;

  let negate = false;
  if (pattern.startsWith("!")) {
    negate = true;
    pattern = pattern.slice(1);
  } else if (pattern.startsWith("\\!") || pattern.startsWith("\\#")) {
    pattern = pattern.slice(1);
  }

  let dirOnly = false;
  if (pattern.endsWith("/")) {
    dirOnly = true;
    pattern = pattern.slice(0, -1);
  }
  if (!pattern) return null;

  // A slash at the start or in the middle anchors the pattern to the .gitignore's directory;
  // otherwise it matches at any depth.
  const anchored = pattern.includes("/");
  if (pattern.startsWith("/")) pattern = pattern.slice(1);
  const body = globToRegex(pattern);
  return { regex: new RegExp(anchored ? `^${body}$` : `^(?:.*/)?${body}$`), negate, dirOnly };
}

function globToRegex(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] !== "*") {
        out += "[^/]*";
      } else if (glob[i + 2] === "/") {
        out += "(?:.*/)?"; // "**/": zero or more directories
        i += 2;
      } else {
        out += ".*"; // trailing "**": everything below
        i += 1;
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "[" && glob.indexOf("]", i + 1) > i + 1) {
      const close = glob.indexOf("]", i + 1);
      const set = glob.slice(i + 1, close).replace(/\\/g, "\\\\");
      out += set.startsWith("!") ? `[^${set.slice(1)}]` : `[${set}]`;
      i = close;
    } else if (ch === "\\" && i + 1 < glob.length) {
      out += escapeRegex(glob[++i]);
    } else {
      out += escapeRegex(ch);
    }
  }
  return out;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
