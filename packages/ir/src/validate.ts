import { parsePlaceholderId, parseTopLevelId } from "./ids";
import type { IR, SourcePosition } from "./index";

/**
 * Checks an IR document against the contract and returns every violation found (none when valid).
 * The graph store tolerates broken references by drawing "unknown" nodes, so a faulty
 * analyzer wouldn't fail on its own: run this over its output in tests.
 */
export function validateIR(ir: IR): string[] {
  const problems: string[] = [];
  const files = new Set(ir.files);
  const classes = new Set((ir.classes ?? []).map((c) => c.id));
  const symbols = new Set<string>();

  if (!ir.version) problems.push("version is missing");
  if (!ir.language) problems.push("language is missing");
  if (files.size !== ir.files.length) problems.push("files contains duplicates");
  for (const file of files) {
    if (/\\|^\/|^[a-z]:|^\.\.?\//i.test(file)) problems.push(`file "${file}" is not a project-relative path with forward slashes`);
  }

  const checkSymbol = (symbol: { id: string; file: string; start: SourcePosition; end: SourcePosition }, idPrefix: string) => {
    const { id, file, start, end } = symbol;
    if (symbols.has(id)) problems.push(`${id}: duplicate ID`);
    symbols.add(id);
    if (!files.has(file)) problems.push(`${id}: file "${file}" is not listed in files`);
    if (!id.startsWith(idPrefix) || id.length === idPrefix.length) problems.push(`${id}: ID should be "${idPrefix}<name>"`);
    if (start.line < 1 || start.column < 0) problems.push(`${id}: lines are 1-based and columns 0-based`);
    if (end.line < start.line || (end.line === start.line && end.column < start.column)) problems.push(`${id}: ends before it starts`);
  };

  for (const fn of ir.functions) checkSymbol(fn, `fn:${fn.file}:`);
  for (const cls of ir.classes ?? []) {
    checkSymbol(cls, `class:${cls.file}:`);
    if (cls.extends && !classes.has(cls.extends)) problems.push(`${cls.id}: extends unknown class ${cls.extends}`);
  }
  for (const method of ir.methods ?? []) {
    checkSymbol(method, `${method.classId}.`);
    if (!classes.has(method.classId)) problems.push(`${method.id}: belongs to unknown class ${method.classId}`);
  }

  for (const call of ir.calls) {
    const where = `call ${call.from} -> ${call.to}`;
    const callerFile = parseTopLevelId(call.from);
    if (callerFile === null ? !symbols.has(call.from) : !files.has(callerFile)) problems.push(`${where}: unknown caller`);
    if (call.line !== undefined && call.line < 1) problems.push(`${where}: lines are 1-based`);

    if (call.resolved) {
      if (call.external) problems.push(`${where}: a call is either resolved or external`);
      if (!symbols.has(call.to)) problems.push(`${where}: resolved to an unknown symbol`);
      continue;
    }
    if (call.external && !call.moduleName) problems.push(`${where}: external call without moduleName`);
    const placeholder = parsePlaceholderId(call.to);
    if (!placeholder) problems.push(`${where}: unresolved and external calls need a placeholder target`);
    else if (!files.has(placeholder.file)) problems.push(`${where}: placeholder in unknown file "${placeholder.file}"`);
  }
  return problems;
}
