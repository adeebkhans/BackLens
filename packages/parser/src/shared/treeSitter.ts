import fs from "fs";
import path from "path";
import { createRequire } from "module";
import type { Parser } from "web-tree-sitter";

type WebTreeSitter = typeof import("web-tree-sitter");

/**
 * Node's require, hidden from webpack: in the VS Code extension, web-tree-sitter and the
 * grammars are files copied next to the bundle, not bundled code (like sql.js).
 * Falls back to createRequire where `require` isn't in scope (ESM loaders such as test runners).
 */
function runtimeRequire(): NodeJS.Require {
  try {
    return eval("require");
  } catch {
    return createRequire(__filename);
  }
}

/** Finds web-tree-sitter: copied next to the extension bundle, or the installed package (CLI, tests). */
function locateRuntime(nodeRequire: NodeJS.Require): { module: string; grammar: (wasmFile: string) => string } {
  for (const dir of [path.join(__dirname, "tree-sitter"), path.join(__dirname, "..", "tree-sitter")]) {
    const module = path.join(dir, "web-tree-sitter.cjs");
    if (fs.existsSync(module)) return { module, grammar: (wasmFile) => path.join(dir, path.basename(wasmFile)) };
  }
  return { module: nodeRequire.resolve("web-tree-sitter"), grammar: (wasmFile) => nodeRequire.resolve(wasmFile) };
}

/** The runtime is initialized once and shared by every grammar. */
const runtime = cached(async () => {
  const nodeRequire = runtimeRequire();
  const { module, grammar } = locateRuntime(nodeRequire);
  const treeSitter = nodeRequire(module) as WebTreeSitter;
  await treeSitter.Parser.init({ locateFile: () => path.join(path.dirname(module), "web-tree-sitter.wasm") });
  return { ...treeSitter, grammar };
});

const parsers = new Map<string, () => Promise<Parser>>();

/**
 * A tree-sitter parser for a grammar, created once and reused. `wasmFile` is the grammar's
 * path inside its npm package, e.g. "tree-sitter-python/tree-sitter-python.wasm". The package
 * must be a dependency of packages/parser; the extension's webpack config ships it from there.
 */
export function getTreeSitterParser(wasmFile: string): Promise<Parser> {
  let load = parsers.get(wasmFile);
  if (!load) {
    load = cached(async () => {
      const { Parser, Language, grammar } = await runtime();
      const parser = new Parser();
      parser.setLanguage(await Language.load(fs.readFileSync(grammar(wasmFile))));
      return parser;
    });
    parsers.set(wasmFile, load);
  }
  return load();
}

/** Runs `create` once and shares its result; a failure isn't kept, so the next call retries. */
function cached<T>(create: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | null = null;
  return () =>
    (result ??= create().catch((err) => {
      result = null;
      throw err;
    }));
}
