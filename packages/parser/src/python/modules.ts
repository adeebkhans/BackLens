/** A module or package of the project: its .py / __init__.py file and, for packages, its directory. */
export type ModuleRef = { file: string | null; dir: string | null };

const parentDir = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const join = (dir: string, rel: string) => (dir ? `${dir}/${rel}` : rel);

/**
 * Resolves Python imports to project files. Paths are project-relative with forward slashes.
 *
 * Absolute imports are tried against the places Python would have on its import path:
 * the project root, `src/`, then each non-package directory above the importing file from
 * the outermost down (script directories, projects nested in a repository such as
 * services/api/app/...). When the analyzed folder is itself a package (it has an
 * __init__.py), imports through its own name (`import mypkg.core`) map into it.
 */
export class PyModuleIndex {
  private readonly files: Set<string>;
  private readonly dirs = new Set<string>();

  constructor(
    files: Iterable<string>,
    private readonly rootName: string
  ) {
    this.files = new Set(files);
    for (const file of this.files) {
      for (let dir = parentDir(file); dir; dir = parentDir(dir)) {
        if (this.dirs.has(dir)) break;
        this.dirs.add(dir);
      }
    }
  }

  absolute(fromFile: string, dotted: string): ModuleRef | null {
    const rel = dotted.split(".").join("/");
    // Directories inside a package aren't on the import path (tests/io must not shadow stdlib io)
    const ancestors: string[] = [];
    for (let dir = parentDir(fromFile); dir; dir = parentDir(dir)) {
      if (!this.files.has(`${dir}/__init__.py`)) ancestors.unshift(dir);
    }
    // A folder that is itself a package is imported through its parent, never from inside
    // (pandas/io must not shadow stdlib io while analyzing the pandas folder).
    const rootIsPackage = this.files.has("__init__.py");
    for (const root of new Set([...(rootIsPackage ? [] : ["", "src"]), ...ancestors])) {
      // Namespace packages (directories without __init__.py) only count at the top level
      const found = this.at(join(root, rel), root === "" || root === "src");
      if (found) return found;
    }
    if (rootIsPackage) {
      if (dotted === this.rootName) return { file: "__init__.py", dir: "" };
      if (dotted.startsWith(`${this.rootName}.`)) return this.at(rel.slice(this.rootName.length + 1), true);
    }
    return null;
  }

  relative(fromFile: string, level: number, dotted: string): ModuleRef | null {
    let base = parentDir(fromFile);
    for (let i = 1; i < level; i++) {
      if (!base) return null; // above the project root
      base = parentDir(base);
    }
    if (!dotted) return { file: this.files.has(join(base, "__init__.py")) ? join(base, "__init__.py") : null, dir: base };
    return this.at(join(base, dotted.split(".").join("/")));
  }

  /** A submodule or subpackage of a package directory. */
  child(dir: string, name: string): ModuleRef | null {
    return this.at(join(dir, name));
  }

  private at(rel: string, allowNamespace = true): ModuleRef | null {
    if (this.files.has(`${rel}.py`)) return { file: `${rel}.py`, dir: null };
    if (this.files.has(`${rel}/__init__.py`)) return { file: `${rel}/__init__.py`, dir: rel };
    if (allowNamespace && this.dirs.has(rel)) return { file: null, dir: rel }; // namespace package
    return null;
  }
}
