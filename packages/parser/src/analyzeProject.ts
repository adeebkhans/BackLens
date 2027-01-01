import path from "path";
import { IR_VERSION, type IR, type LanguageAdapter } from "@backlens/ir";
import { javascriptAdapter } from "./javascript/parseProject";
import { languages, type LanguageId } from "./languages";
import { pythonAdapter } from "./python/parseProject";
import { listProjectFiles, toProjectPath } from "./shared/projectFiles";

/** One adapter per entry of `languages`; the compiler reports a missing one. */
const adapterByLanguage: Record<LanguageId, LanguageAdapter> = {
  javascript: javascriptAdapter,
  python: pythonAdapter,
};

/** The adapters BackLens runs, in the order of `languages`. */
export const builtInAdapters: readonly LanguageAdapter[] = languages.map((language) => adapterByLanguage[language.id]);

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
 * that handles it, so no file is analyzed twice. When one adapter fails, the others'
 * results are kept and the failure is reported in the IR's `warnings`.
 */
export async function analyzeProject(rootPath: string, adapters: readonly LanguageAdapter[] = builtInAdapters): Promise<IR> {
  const root = path.resolve(rootPath);
  const filesByAdapter = new Map<LanguageAdapter, string[]>();
  for (const file of listProjectFiles(root)) {
    const projectPath = toProjectPath(file, root);
    const adapter = adapters.find((a) => a.handles(projectPath));
    if (!adapter) continue;
    const files = filesByAdapter.get(adapter);
    if (files) files.push(file);
    else filesByAdapter.set(adapter, [file]);
  }
  if (filesByAdapter.size === 0) throw new NoSupportedFilesError(root, adapters);

  // Collect in registration order so merged output doesn't depend on file names.
  const used = adapters.filter((adapter) => filesByAdapter.has(adapter));
  const results = await Promise.allSettled(used.map(async (adapter) => adapter.analyze(root, filesByAdapter.get(adapter)!)));
  const documents: IR[] = [];
  const failures: string[] = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") {
      documents.push(result.value);
      return;
    }
    const { displayName } = used[i];
    const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
    console.error(`${displayName} analysis failed:`, result.reason);
    failures.push(`${displayName} analysis failed, ${filesByAdapter.get(used[i])!.length} file(s) skipped: ${reason}`);
  });
  if (documents.length === 0) throw new Error(failures.join("\n"));

  const ir = documents.length === 1 ? documents[0] : mergeIR(documents, root);
  return failures.length > 0 ? { ...ir, warnings: [...failures, ...(ir.warnings ?? [])] } : ir;
}

/** Combines IR documents from several adapters. IDs embed file paths, so they don't collide. */
export function mergeIR(documents: IR[], root: string): IR {
  const warnings = documents.flatMap((d) => d.warnings ?? []);
  return {
    version: IR_VERSION,
    language: documents.map((d) => d.language ?? "unknown").join("+"),
    files: documents.flatMap((d) => d.files),
    functions: documents.flatMap((d) => d.functions),
    classes: documents.flatMap((d) => d.classes ?? []),
    methods: documents.flatMap((d) => d.methods ?? []),
    calls: documents.flatMap((d) => d.calls),
    sourceRoot: root,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
