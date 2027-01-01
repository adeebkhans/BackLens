import fs from "fs";
import path from "path";
import type { IR, LanguageAdapter } from "@backlens/ir";
import type { Tree } from "web-tree-sitter";
import { getTreeSitterParser } from "../shared/treeSitter";
import { extractPythonFile } from "./extract";
import type { PyFileFacts } from "./facts";
import { pythonLanguage } from "./language";
import { PythonLinker } from "./resolve";

/**
 * Analyzes Python files of a project and returns their IR.
 *  - Pass 1 (extract.ts): per-file functions, classes, methods, module symbols and calls
 *  - Pass 2 (resolve.ts): cross-file linking of every call
 */
export async function analyzePython(root: string, files: string[]): Promise<IR> {
  const rootBase = path.resolve(root);
  const parser = await getTreeSitterParser("tree-sitter-python/tree-sitter-python.wasm");
  const facts = new Map<string, PyFileFacts>();

  for (const absPath of files) {
    let tree: Tree | null = null;
    try {
      tree = parser.parse(fs.readFileSync(absPath, "utf8"));
      if (!tree) throw new Error("no syntax tree produced");
      const fileFacts = extractPythonFile(tree, absPath, rootBase);
      facts.set(fileFacts.file, fileFacts);
    } catch (err) {
      console.error(`Failed to parse ${absPath}:`, (err as Error).message);
    } finally {
      tree?.delete(); // syntax trees live in WASM memory
    }
  }

  return new PythonLinker(facts, rootBase).toIR();
}

export const pythonAdapter: LanguageAdapter = {
  ...pythonLanguage,
  analyze: analyzePython,
};
