import path from "path";
import type { IR } from "@backlens/ir";
import { extractFile } from "./extract";
import type { FileFacts } from "./facts";
import { collectSourceFiles } from "./files";
import { ModuleResolver } from "./moduleResolver";
import { ProjectLinker } from "./resolve";

/**
 * Analyzes a JavaScript/TypeScript project and returns its IR.
 *  - Pass 1 (extract.ts): per-file functions, classes, methods, symbols, exports and calls
 *  - Pass 2 (resolve.ts): cross-file linking of every call
 */
export async function parseProject(rootPath: string): Promise<IR> {
  const rootBase = path.resolve(rootPath);
  const files = new Map<string, FileFacts>();

  for (const absPath of collectSourceFiles(rootBase)) {
    try {
      const facts = extractFile(absPath, rootBase);
      files.set(facts.file, facts);
    } catch (err) {
      console.error(`Failed to parse ${absPath}:`, (err as Error).message);
    }
  }

  return new ProjectLinker(files, new ModuleResolver(rootBase), rootBase).toIR();
}
