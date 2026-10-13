/**
 * @backlens/parser: BackLens language analyzers.
 * Reads a project folder and produces BackLens IR (see @backlens/ir).
 */
export { analyzeProject, builtInAdapters, mergeIR, NoSupportedFilesError } from "./analyzeProject";
export { analyzeJavaScript, javascriptAdapter, parseProject } from "./javascript/parseProject";
export { analyzePython, pythonAdapter } from "./python/parseProject";
export { languages, type LanguageId } from "./languages";
export { listProjectFiles } from "./shared/projectFiles";
export type { IR, IR as ParseResult, IRCall, IRClass, IRFunction, IRMethod, LanguageAdapter, LanguageInfo } from "@backlens/ir";
