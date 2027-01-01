import fs from "fs";
import path from "path";
import { SOURCE_EXTENSIONS } from "./language";

export type ModuleResolution =
  | { kind: "internal"; absPath: string }
  | { kind: "external" } // a package from node_modules (or anything outside the project)
  | { kind: "missing" }; // looks like a project path, but no file exists

type PathMapping = { pattern: string; targets: string[] };
type PathsConfig = { baseUrl: string | null; pathsBase: string | null; paths: PathMapping[] | null };

// `import "./x.js"` in TypeScript (NodeNext style) refers to ./x.ts on disk.
const COMPILED_TO_SOURCE: Record<string, string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

const CONFIG_FILES = ["tsconfig.json", "jsconfig.json"];

/**
 * Resolves import specifiers to project files: relative paths, tsconfig/jsconfig
 * `paths` and `baseUrl` (nearest config wins, `extends` is followed), extensionless
 * and index imports, `.js` specifiers that point at `.ts` sources, and monorepo
 * workspace packages linked through node_modules.
 */
export class ModuleResolver {
  private readonly configByDir = new Map<string, PathsConfig | null>();
  private readonly isFileCache = new Map<string, boolean>();
  private readonly packageDirCache = new Map<string, string | null | undefined>();

  constructor(private readonly rootBase: string) {}

  resolve(fromFile: string, source: string): ModuleResolution {
    if (source.startsWith(".") || source.startsWith("/")) {
      const hit = this.tryFile(path.resolve(path.dirname(fromFile), source));
      return hit ? { kind: "internal", absPath: hit } : { kind: "missing" };
    }

    const config = this.configFor(path.dirname(fromFile));
    if (config) {
      let matchedAlias = false;
      for (const { pattern, targets } of config.paths ?? []) {
        const wildcard = matchPattern(pattern, source);
        if (wildcard === null) continue;
        matchedAlias = true;
        for (const target of targets) {
          const hit = this.tryFile(path.resolve(config.pathsBase!, target.replace("*", wildcard)));
          if (hit) return { kind: "internal", absPath: hit };
        }
      }
      if (config.baseUrl) {
        const hit = this.tryFile(path.resolve(config.baseUrl, source));
        if (hit) return { kind: "internal", absPath: hit };
      }
      if (matchedAlias) return { kind: "missing" };
    }
    return this.resolveWorkspacePackage(fromFile, source) ?? { kind: "external" };
  }

  /**
   * Monorepo workspace packages: a bare specifier whose node_modules entry links back
   * inside the project. Resolves to the package's source (dist/ entry points map to src/).
   */
  private resolveWorkspacePackage(fromFile: string, source: string): ModuleResolution | null {
    const parts = source.split("/");
    const nameLength = source.startsWith("@") ? 2 : 1;
    const packageName = parts.slice(0, nameLength).join("/");
    const subpath = parts.slice(nameLength).join("/");

    for (let dir = path.dirname(fromFile); ; dir = path.dirname(dir)) {
      const packageDir = this.workspacePackageDir(path.join(dir, "node_modules", packageName));
      if (packageDir !== undefined) {
        if (packageDir === null) return null; // a real installed package
        const hit = this.packageEntry(packageDir, subpath);
        return hit ? { kind: "internal", absPath: hit } : { kind: "missing" };
      }
      if (dir === this.rootBase || path.dirname(dir) === dir) return null;
    }
  }

  /** Real directory of a node_modules entry when it links inside the project; null for installed packages; undefined when absent. */
  private workspacePackageDir(linkPath: string): string | null | undefined {
    if (this.packageDirCache.has(linkPath)) return this.packageDirCache.get(linkPath);
    let result: string | null | undefined;
    try {
      const real = fs.realpathSync(linkPath);
      const rel = path.relative(this.rootBase, real);
      const inside = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
      result = inside && !rel.split(path.sep).includes("node_modules") ? real : null;
    } catch {
      result = undefined;
    }
    this.packageDirCache.set(linkPath, result);
    return result;
  }

  private packageEntry(packageDir: string, subpath: string): string | null {
    // Built output (dist/, build/, out/) isn't analyzed, so prefer the matching source path.
    const toSource = (p: string) => p.replace(/^\.\//, "").replace(/^(dist|build|out)\//, "src/").replace(/\.d\.(ts|mts|cts)$/, "");
    if (subpath) {
      return this.tryFile(path.join(packageDir, toSource(subpath))) ?? this.tryFile(path.join(packageDir, subpath));
    }
    let manifest: any = {};
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
    } catch {
      // no readable package.json: fall back to conventional entry points
    }
    const entries = [manifest.source, manifest.types, manifest.typings, manifest.module, manifest.main].filter(
      (e): e is string => typeof e === "string"
    );
    for (const entry of entries) {
      const hit = this.tryFile(path.join(packageDir, toSource(entry))) ?? this.tryFile(path.join(packageDir, entry));
      if (hit) return hit;
    }
    return this.tryFile(path.join(packageDir, "src", "index")) ?? this.tryFile(path.join(packageDir, "index"));
  }

  private tryFile(base: string): string | null {
    const candidates = [base, ...SOURCE_EXTENSIONS.map((ext) => base + ext)];
    const ext = path.extname(base);
    for (const sourceExt of COMPILED_TO_SOURCE[ext] ?? []) {
      candidates.push(base.slice(0, -ext.length) + sourceExt);
    }
    candidates.push(...SOURCE_EXTENSIONS.map((e) => path.join(base, "index" + e)));
    for (const candidate of candidates) {
      if (this.isFile(candidate)) return path.normalize(candidate);
    }
    return null;
  }

  private isFile(p: string): boolean {
    let cached = this.isFileCache.get(p);
    if (cached === undefined) {
      try {
        cached = fs.statSync(p).isFile();
      } catch {
        cached = false;
      }
      this.isFileCache.set(p, cached);
    }
    return cached;
  }

  /** Nearest tsconfig/jsconfig at or above `dir`, without leaving the project root. */
  private configFor(dir: string): PathsConfig | null {
    if (this.configByDir.has(dir)) return this.configByDir.get(dir)!;

    let config: PathsConfig | null = null;
    const configFile = CONFIG_FILES.map((name) => path.join(dir, name)).find((p) => this.isFile(p));
    if (configFile) {
      config = loadPathsConfig(configFile, 0);
    } else {
      const parent = path.dirname(dir);
      const insideRoot = !path.relative(this.rootBase, dir).startsWith("..") && dir !== this.rootBase;
      if (insideRoot && parent !== dir) config = this.configFor(parent);
    }
    this.configByDir.set(dir, config);
    return config;
  }
}

/** Returns the text matched by `*` (or "" for an exact match), or null when the pattern doesn't match. */
function matchPattern(pattern: string, source: string): string | null {
  const star = pattern.indexOf("*");
  if (star === -1) return pattern === source ? "" : null;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (source.length < prefix.length + suffix.length) return null;
  if (!source.startsWith(prefix) || !source.endsWith(suffix)) return null;
  return source.slice(prefix.length, source.length - suffix.length);
}

function loadPathsConfig(configFile: string, depth: number): PathsConfig | null {
  let json: any;
  try {
    json = parseJsonc(fs.readFileSync(configFile, "utf8"));
  } catch {
    return null;
  }
  const dir = path.dirname(configFile);

  // Inherit from relative `extends` (string, or array since TS 5.0); package extends are skipped.
  let inherited: PathsConfig = { baseUrl: null, pathsBase: null, paths: null };
  const parents = Array.isArray(json?.extends) ? json.extends : json?.extends ? [json.extends] : [];
  for (const parent of parents) {
    if (typeof parent !== "string" || !parent.startsWith(".") || depth > 5) continue;
    const parentFile = path.resolve(dir, parent.endsWith(".json") ? parent : parent + ".json");
    const loaded = fs.existsSync(parentFile) ? loadPathsConfig(parentFile, depth + 1) : null;
    if (loaded) {
      inherited = {
        baseUrl: loaded.baseUrl ?? inherited.baseUrl,
        pathsBase: loaded.paths ? loaded.pathsBase : inherited.pathsBase,
        paths: loaded.paths ?? inherited.paths,
      };
    }
  }

  const options = json?.compilerOptions ?? {};
  const baseUrl = typeof options.baseUrl === "string" ? path.resolve(dir, options.baseUrl) : inherited.baseUrl;
  let paths = inherited.paths;
  let pathsBase = inherited.pathsBase;
  if (options.paths && typeof options.paths === "object") {
    paths = Object.entries(options.paths)
      .filter(([, targets]) => Array.isArray(targets))
      .map(([pattern, targets]) => ({ pattern, targets: (targets as unknown[]).filter((x): x is string => typeof x === "string") }));
    // Without baseUrl, paths are relative to the config that declares them (TS 4.1+).
    pathsBase = baseUrl ?? dir;
  } else if (paths && baseUrl && typeof options.baseUrl === "string") {
    pathsBase = baseUrl;
  }

  if (!baseUrl && !paths) return null;
  return { baseUrl, pathsBase, paths };
}

/** Parses JSON with comments and trailing commas (the tsconfig dialect). */
export function parseJsonc(text: string): unknown {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
    } else if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
    } else {
      out += ch;
      i++;
    }
  }
  // Drop trailing commas before a closing bracket/brace, then strip a BOM if present.
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1").replace(/^﻿/, ""));
}
