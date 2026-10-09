import path from "path";
import { IR_VERSION, type IR, type LanguageAdapter } from "@backlens/ir";
import { javascriptAdapter } from "./javascript/parseProject";
import { listProjectFiles } from "./shared/projectFiles";

/** The language adapters BackLens runs. A new language is added by appending its adapter here. */
export const builtInAdapters: readonly LanguageAdapter[] = [javascriptAdapter];

/** Thrown when no adapter handles any file of the project. */
export class NoSupportedFilesError extends Error {
  constructor(root: string, adapters: readonly LanguageAdapter[]) {
    const supported = adapters.map((a) => a.displayName).join(", ") || "none";
    super(`No supported source files found in ${root}. BackLens currently analyzes: ${supported}.`);
    this.name = "NoSupportedFilesError";
  }
}

/**
 * Analyzes a project with every adapter that handles some of its files.
 * Files are listed once (honoring .gitignore) and each file goes to the first adapter
 * that handles it, so no file is analyzed twice.
 */
export async function analyzeProject(rootPath: string, adapters: readonly LanguageAdapter[] = builtInAdapters): Promise<IR> {
  const root = path.resolve(rootPath);
  const filesByAdapter = new Map<LanguageAdapter, string[]>();
  for (const file of listProjectFiles(root)) {
    const adapter = adapters.find((a) => a.handles(file));
    if (!adapter) continue;
    const files = filesByAdapter.get(adapter);
    if (files) files.push(file);
    else filesByAdapter.set(adapter, [file]);
  }
  if (filesByAdapter.size === 0) throw new NoSupportedFilesError(root, adapters);

  // Run in registration order so merged output doesn't depend on file names.
  const used = adapters.filter((adapter) => filesByAdapter.has(adapter));
  const documents = await Promise.all(used.map((adapter) => adapter.analyze(root, filesByAdapter.get(adapter)!)));
  return documents.length === 1 ? documents[0] : mergeIR(documents, root);
}

/** Combines IR documents from several adapters. IDs embed file paths, so they don't collide. */
export function mergeIR(documents: IR[], root: string): IR {
  return {
    version: IR_VERSION,
    language: documents.map((d) => d.language ?? "unknown").join("+"),
    files: documents.flatMap((d) => d.files),
    functions: documents.flatMap((d) => d.functions),
    classes: documents.flatMap((d) => d.classes ?? []),
    methods: documents.flatMap((d) => d.methods ?? []),
    calls: documents.flatMap((d) => d.calls),
    sourceRoot: root,
  };
}
