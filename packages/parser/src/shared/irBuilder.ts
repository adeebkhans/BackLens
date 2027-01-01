import { IR_VERSION, placeholderId, type IR, type IRCallType, type IRClass, type IRFunction, type IRMethod } from "@backlens/ir";

/** A call as an adapter's extraction pass records it, before resolution. */
export type CallSite = {
  /** Caller: a function/method/class ID, or a `topLevelId`. */
  from: string;
  line: number;
  type: IRCallType;
  calleeName: string | null;
  receiver: string | null;
  method: string | null;
  framework: string | null;
};

/** What an adapter's resolution pass found out about a call. */
export type CallOutcome = { kind: "resolved"; id: string } | { kind: "external"; module: string } | { kind: "unresolved" };

export const UNRESOLVED: CallOutcome = { kind: "unresolved" };

/**
 * Assembles an adapter's findings into an IR document, so every language represents
 * external and unresolved calls, and repeated calls, the same way.
 */
export class IRBuilder {
  private readonly functions: IRFunction[] = [];
  private readonly classes: IRClass[] = [];
  private readonly methods: IRMethod[] = [];
  private readonly calls: IR["calls"] = [];
  private readonly files: string[] = [];
  private readonly seenCalls = new Set<string>();

  constructor(
    private readonly language: string,
    private readonly sourceRoot: string
  ) {}

  addFile(facts: { file: string; functions: IRFunction[]; methods: IRMethod[] }) {
    this.files.push(facts.file);
    for (const fn of facts.functions) this.functions.push(fn);
    for (const method of facts.methods) this.methods.push(method);
  }

  addClass(cls: IRClass, superClassId: string | null) {
    const { id, name, file, start, end } = cls;
    this.classes.push({ id, name, file, start, end, ...(superClassId ? { extends: superClassId } : {}) });
  }

  /** Adds a call made in `file`. The same caller calling the same target again is recorded once. */
  addCall(file: string, call: CallSite, outcome: CallOutcome) {
    const to = outcome.kind === "resolved" ? outcome.id : placeholderId(file, call.calleeName, call.line);
    const moduleName = outcome.kind === "external" ? outcome.module : null;
    const external = outcome.kind === "external";
    const key = `${call.from}::${to}::${call.calleeName ?? ""}::${moduleName ?? ""}::${external}`;
    if (this.seenCalls.has(key)) return;
    this.seenCalls.add(key);
    this.calls.push({
      from: call.from,
      to,
      type: call.type,
      calleeName: call.calleeName,
      receiver: call.receiver,
      method: call.method,
      resolved: outcome.kind === "resolved",
      external,
      moduleName,
      framework: call.framework,
      line: call.line,
    });
  }

  build(): IR {
    return {
      version: IR_VERSION,
      language: this.language,
      functions: this.functions,
      classes: this.classes,
      methods: this.methods,
      calls: this.calls,
      files: this.files,
      sourceRoot: this.sourceRoot,
    };
  }
}
