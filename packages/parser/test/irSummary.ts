/**
 * Renders parser IR as a stable, human-readable text summary for snapshot tests.
 *
 * Symbols are printed by file + name (not by raw ID) so that snapshot diffs show
 * what actually changed in resolution, and so that ID format changes don't churn
 * every snapshot. Lines inside each section are sorted for OS-independent output.
 */

type Loc = { line: number; column: number };
type Fn = { id: string; name: string | null; file: string; start: Loc };
type Cls = { id: string; name: string; file: string; start: Loc };
type Method = { id: string; name: string; className: string; file: string; start: Loc };
type Call = {
  from: string;
  to: string;
  calleeName?: string | null;
  receiver?: string | null;
  resolved?: boolean;
  external?: boolean;
  moduleName?: string | null;
  framework?: string | null;
};
type IRLike = { files: string[]; functions: Fn[]; classes?: Cls[]; methods?: Method[]; calls: Call[] };

export function summarizeIR(ir: IRLike): string {
  const names = new Map<string, string>();
  const symbolLines: string[] = [];

  for (const fn of ir.functions) {
    const display = `${fn.file}::${fn.name ?? `<anonymous@L${fn.start.line}>`}`;
    names.set(fn.id, display);
    symbolLines.push(`fn      ${display}  (L${fn.start.line})`);
  }
  for (const cls of ir.classes ?? []) {
    const display = `${cls.file}::${cls.name}`;
    names.set(cls.id, display);
    symbolLines.push(`class   ${display}  (L${cls.start.line})`);
  }
  for (const m of ir.methods ?? []) {
    const display = `${m.file}::${m.className}.${m.name}`;
    names.set(m.id, display);
    symbolLines.push(`method  ${display}  (L${m.start.line})`);
  }

  const describeCaller = (from: string) => {
    if (from.endsWith(":TOPLEVEL")) return `${from.slice(0, -":TOPLEVEL".length)}::<top-level>`;
    return names.get(from) ?? `!unknown-caller(${from})`;
  };

  const callCounts = new Map<string, number>();
  let resolved = 0;
  let external = 0;
  let unresolved = 0;
  for (const call of ir.calls) {
    const callee = `${call.receiver ? `${call.receiver}.` : ""}${call.calleeName ?? "<anonymous>"}`;
    let target: string;
    if (call.resolved && !call.external) {
      resolved++;
      target = names.get(call.to) ?? `!missing-target(${call.to})`;
    } else if (call.external) {
      external++;
      target = `[external ${call.moduleName}] ${callee}`;
    } else {
      unresolved++;
      target = `[unresolved] ${callee}`;
    }
    if (call.framework) target += `  {framework: ${call.framework}}`;
    const line = `${describeCaller(call.from)} -> ${target}`;
    callCounts.set(line, (callCounts.get(line) ?? 0) + 1);
  }
  const callLines = Array.from(callCounts, ([line, n]) => (n > 1 ? `${line}  x${n}` : line));

  return [
    "# files",
    ...[...ir.files].sort(),
    "",
    "# symbols",
    ...symbolLines.sort(),
    "",
    "# calls",
    ...callLines.sort(),
    "",
    `# stats: calls=${ir.calls.length} resolved=${resolved} external=${external} unresolved=${unresolved}`,
    "",
  ].join("\n");
}
