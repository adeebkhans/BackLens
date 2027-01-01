import path from "path";
import type { IR, LanguageAdapter } from "@backlens/ir";
import { listProjectFiles } from "../shared/projectFiles";
import { extractFile } from "./extract";
import type { FileFacts } from "./facts";
import { isJavaScriptSource } from "./files";
import { ModuleResolver } from "./moduleResolver";
import { ProjectLinker } from "./resolve";

/**
 * Analyzes JavaScript/TypeScript files of a project and returns their IR.
 *  - Pass 1 (extract.ts): per-file functions, classes, methods, symbols, exports and calls
 *  - Pass 2 (resolve.ts): cross-file linking of every call
 */
export async function analyzeJavaScript(root: string, files: string[]): Promise<IR> {
  const rootBase = path.resolve(root);
  const facts = new Map<string, FileFacts>();

  for (const absPath of files) {
    try {
      const fileFacts = extractFile(absPath, rootBase);
      facts.set(fileFacts.file, fileFacts);
    } catch (err) {
      console.error(`Failed to parse ${absPath}:`, (err as Error).message);
    }
  }

  return new ProjectLinker(facts, new ModuleResolver(rootBase), rootBase).toIR();
}

/** Analyzes every JavaScript/TypeScript file of a project (honoring .gitignore). */
export async function parseProject(rootPath: string): Promise<IR> {
  const root = path.resolve(rootPath);
  return analyzeJavaScript(root, listProjectFiles(root).filter(isJavaScriptSource));
}

export const javascriptAdapter: LanguageAdapter = {
  id: "javascript",
  displayName: "JavaScript/TypeScript",
  handles: isJavaScriptSource,
  analyze: analyzeJavaScript,
};
