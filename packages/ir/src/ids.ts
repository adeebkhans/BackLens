/**
 * The ID format, in one place: analyzers build IDs with these functions and the graph
 * store reads them back with the matching parsers. See the conventions in index.ts.
 */

/** `moduleName` of calls into the language runtime itself (console, print, len, ...). */
export const BUILTIN_MODULE = "builtin";

const TOP_LEVEL_SUFFIX = ":TOPLEVEL";
const PLACEHOLDER_PREFIX = "placeholder::";

export const functionId = (file: string, qualifiedName: string) => `fn:${file}:${qualifiedName}`;

export const classId = (file: string, qualifiedName: string) => `class:${file}:${qualifiedName}`;

export const methodId = (ownerId: string, name: string) => `${ownerId}.${name}`;

/** `from` of a call made outside any function or class of the file. */
export const topLevelId = (file: string) => `${file}${TOP_LEVEL_SUFFIX}`;

/** The file of a `topLevelId`, or null when `id` is something else. */
export function parseTopLevelId(id: string): string | null {
  return id.endsWith(TOP_LEVEL_SUFFIX) ? id.slice(0, -TOP_LEVEL_SUFFIX.length) : null;
}

/** `to` of a call that is unresolved or goes into an external package. */
export const placeholderId = (file: string, calleeName: string | null | undefined, line: number) =>
  `${PLACEHOLDER_PREFIX}${file}::${calleeName ?? "anonymous"}::${line}`;

/** The parts of a `placeholderId`, or null when `id` is something else. Callee names may contain `::` (`Vec::new`). */
export function parsePlaceholderId(id: string): { file: string; calleeName: string; line: number } | null {
  const match = /^placeholder::(.+?)::(.*)::(\d+)$/s.exec(id);
  return match && { file: match[1], calleeName: match[2], line: Number(match[3]) };
}
