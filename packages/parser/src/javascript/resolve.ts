import { IR_VERSION, type IR, type IRCall, type IRClass, type IRFunction, type IRMethod } from "@backlens/ir";
import type { CallShape, CallTarget, ClassFacts, FileFacts, LocalSymbol, ReturnTypeInfo } from "./facts";
import { toProjectPath } from "../shared/projectFiles";
import { BUILTIN_MODULE, JS_BUILTIN_GLOBALS } from "./knowledge";
import type { ModuleResolver } from "./moduleResolver";

/** What an exported or module-scope name ultimately refers to. */
type Resolved =
  | { kind: "function"; id: string }
  | { kind: "class"; id: string }
  | { kind: "instance"; file: string; typeName: string }
  | { kind: "interface"; key: string }
  | { kind: "namespace"; file: string }
  | { kind: "object"; file: string; members: Map<string, LocalSymbol> }
  | { kind: "external"; module: string };

type ModuleRef = { kind: "internal"; file: string } | { kind: "external"; module: string } | { kind: "missing" };

/** A project class to look methods up on, or a type that lives in a package. */
type TypeTarget = { kind: "class"; id: string } | { kind: "external"; module: string } | null;

type Outcome = { kind: "resolved"; id: string } | { kind: "external"; module: string } | { kind: "unresolved" };

const UNRESOLVED: Outcome = { kind: "unresolved" };
const MAX_DEPTH = 25;

/** `lodash/debounce` -> `lodash`, `@scope/pkg/sub` -> `@scope/pkg` */
function packageName(source: string): string {
  const parts = source.split("/");
  return source.startsWith("@") && parts.length > 1 ? `${parts[0]}/${parts[1]}` : parts[0];
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * Pass 2: links the per-file facts into one IR. Resolves imports (including
 * re-exports, barrels and tsconfig paths), receiver types (fields, parameters,
 * annotations, `new`), inheritance, and interfaces with a single implementation.
 */
export class ProjectLinker {
  private readonly classes = new Map<string, { cls: ClassFacts; facts: FileFacts }>();
  private readonly classesByName = new Map<string, string[]>();
  private readonly functionsByName = new Map<string, string[]>();
  /** interface key (`<file>#<name>`) -> implementing class IDs */
  private readonly implementations = new Map<string, string[]>();
  private readonly moduleCache = new Map<string, ModuleRef>();
  private readonly superCache = new Map<string, TypeTarget>();
  /** function/method ID -> return type, with the file its type names are written in */
  private readonly returnTypes = new Map<string, { facts: FileFacts; info: ReturnTypeInfo }>();

  constructor(
    private readonly files: Map<string, FileFacts>,
    private readonly resolver: ModuleResolver,
    private readonly rootBase: string
  ) {
    for (const facts of files.values()) {
      for (const cls of facts.classes) {
        this.classes.set(cls.id, { cls, facts });
        push(this.classesByName, cls.name, cls.id);
      }
      for (const fn of facts.functions) if (fn.name) push(this.functionsByName, fn.name, fn.id);
      for (const [id, info] of facts.returnTypes) this.returnTypes.set(id, { facts, info });
    }
    for (const { cls, facts } of this.classes.values()) {
      for (const name of cls.implementsNames) {
        const target = this.resolveLocal(facts, name, 0);
        if (target?.kind === "interface") push(this.implementations, target.key, cls.id);
      }
    }
  }

  toIR(): IR {
    const functions: IRFunction[] = [];
    const classes: IRClass[] = [];
    const methods: IRMethod[] = [];
    const calls: IRCall[] = [];

    for (const facts of this.files.values()) {
      functions.push(...facts.functions);
      for (const cls of facts.classes) {
        const parent = this.superClass(cls.id);
        classes.push({
          id: cls.id,
          name: cls.name,
          file: cls.file,
          start: cls.start,
          end: cls.end,
          ...(parent?.kind === "class" ? { extends: parent.id } : {}),
        });
      }
      methods.push(...facts.methods);
    }

    const seen = new Set<string>();
    for (const facts of this.files.values()) {
      for (const call of facts.calls) {
        const outcome = this.resolveShape(facts, call, 0);
        const placeholder = `placeholder::${facts.file}::${call.calleeName ?? "anonymous"}::${call.line}`;
        const ir: IRCall = {
          from: call.from,
          to: outcome.kind === "resolved" ? outcome.id : placeholder,
          type: call.type,
          calleeName: call.calleeName,
          receiver: call.receiver,
          method: call.method,
          resolved: outcome.kind === "resolved",
          external: outcome.kind === "external",
          moduleName: outcome.kind === "external" ? outcome.module : null,
          framework: call.framework,
          line: call.line,
        };
        const key = `${ir.from}::${ir.to}::${ir.calleeName ?? ""}::${ir.moduleName ?? ""}::${ir.external}`;
        if (seen.has(key)) continue;
        seen.add(key);
        calls.push(ir);
      }
    }

    return {
      version: IR_VERSION,
      language: "javascript",
      functions,
      classes,
      methods,
      calls,
      files: Array.from(this.files.keys()),
      sourceRoot: this.rootBase,
    };
  }

  /* ---------- Calls ---------- */

  private resolveShape(facts: FileFacts, call: CallShape, depth: number): Outcome {
    const target = call.target;
    switch (target.kind) {
      case "function":
        return { kind: "resolved", id: target.id };
      case "import": {
        const resolved = this.resolveImport(facts, target.source, target.importedName, 0);
        if (resolved?.kind === "function") return { kind: "resolved", id: resolved.id };
        if (resolved?.kind === "external") return resolved;
        return this.uniqueFunction(call.calleeName);
      }
      case "global":
        if (JS_BUILTIN_GLOBALS.has(target.name)) return { kind: "external", module: BUILTIN_MODULE };
        return this.uniqueFunction(call.calleeName);
      case "by-name":
        return this.uniqueFunction(target.name);
      case "super-constructor": {
        const parent = this.superClass(target.classId);
        if (parent?.kind === "external") return parent;
        if (parent?.kind === "class") return { kind: "resolved", id: this.findMethod(parent.id, "constructor") ?? parent.id };
        return UNRESOLVED;
      }
      case "member":
        return this.resolveMember(facts, call.method, target, depth);
      default:
        return UNRESOLVED;
    }
  }

  private resolveMember(facts: FileFacts, method: string | null, target: Extract<CallTarget, { kind: "member" }>, depth: number): Outcome {
    const base = target.base;
    const direct = target.path.length === 0 && !target.opaque && method !== null;
    let type: TypeTarget = null;

    switch (base.kind) {
      case "this":
        type = { kind: "class", id: base.classId };
        break;
      case "super":
        type = this.superClass(base.classId);
        break;
      case "typed":
      case "static":
        type = this.typeFor(facts, base.typeName);
        break;
      case "import":
      case "module-symbol": {
        const resolved =
          base.kind === "import" ? this.resolveImport(facts, base.source, base.importedName, 0) : this.resolveLocal(facts, base.name, 0);
        if (resolved?.kind === "external") return resolved;
        // Namespaces and object literals: `ns.fn()`, `api.load()`, `api.users.list()`
        const member = resolved && !target.opaque && method !== null ? this.memberOf(resolved, target.path, method) : null;
        if (member) return member;
        type = resolved ? this.typeForResolved(resolved) : null;
        // `const lib = require("./lib"); lib.fn()` when the module's default export isn't modelled.
        if (!type && direct && base.kind === "import" && base.importedName === "default") {
          const mod = this.moduleOf(facts, base.source);
          if (mod.kind === "internal") return this.functionOutcome(this.resolveExport(mod.file, method!, 0));
        }
        break;
      }
      case "global":
        if (JS_BUILTIN_GLOBALS.has(base.name)) return { kind: "external", module: BUILTIN_MODULE };
        break;
      case "call":
        type = depth < MAX_DEPTH ? this.callResultType(facts, base.call, base.awaited, depth + 1) : null;
        break;
    }

    // Anything reached through a package type is a call into that package.
    if (type?.kind === "external") return type;
    if (!type || target.opaque || method === null) return UNRESOLVED;

    let classId = type.id;
    for (const field of target.path) {
      const next = this.fieldType(classId, field);
      if (next?.kind === "external") return next;
      if (!next) return UNRESOLVED;
      classId = next.id;
    }
    const methodId = this.findMethod(classId, method);
    return methodId ? { kind: "resolved", id: methodId } : UNRESOLVED;
  }

  /** Class of the value a call returns, from the callee's declared (or `new`-inferred) return type. */
  private callResultType(facts: FileFacts, call: CallShape, awaited: boolean, depth: number): TypeTarget {
    const outcome = this.resolveShape(facts, call, depth);
    // Package calls return package objects (express(), res.status()); awaited package results are data.
    if (outcome.kind === "external") return awaited ? null : outcome;
    if (outcome.kind !== "resolved") return null;
    const declared = this.returnTypes.get(outcome.id);
    const typeName = declared && (awaited ? declared.info.awaited : declared.info.direct);
    return declared && typeName ? this.typeFor(declared.facts, typeName) : null;
  }

  /** Follows `path` then `method` through namespaces and object literals; null when it leaves them. */
  private memberOf(start: Resolved, path: string[], method: string): Outcome | null {
    let current: Resolved | null = start;
    for (const name of [...path, method]) {
      if (current?.kind === "namespace") {
        current = this.resolveExport(current.file, name, 0);
      } else if (current?.kind === "object") {
        const symbol = current.members.get(name);
        const owner = this.files.get(current.file);
        current = symbol && owner ? this.resolveSymbol(owner, symbol, 0) : null;
      } else {
        return null;
      }
    }
    if (current?.kind === "function") return { kind: "resolved", id: current.id };
    if (current?.kind === "external") return current;
    return null;
  }

  private functionOutcome(resolved: Resolved | null): Outcome {
    if (resolved?.kind === "function") return { kind: "resolved", id: resolved.id };
    if (resolved?.kind === "external") return resolved;
    return UNRESOLVED;
  }

  /** Last-resort fallback: a function name that exists exactly once in the project. */
  private uniqueFunction(name: string | null): Outcome {
    const candidates = name ? this.functionsByName.get(name) : undefined;
    return candidates?.length === 1 ? { kind: "resolved", id: candidates[0] } : UNRESOLVED;
  }

  /* ---------- Modules & exports ---------- */

  private moduleOf(facts: FileFacts, source: string): ModuleRef {
    const cacheKey = `${facts.file}\0${source}`;
    let ref = this.moduleCache.get(cacheKey);
    if (!ref) {
      const resolution = this.resolver.resolve(facts.absPath, source);
      if (resolution.kind === "external") ref = { kind: "external", module: packageName(source) };
      else if (resolution.kind === "missing") ref = { kind: "missing" };
      else {
        const file = toProjectPath(resolution.absPath, this.rootBase);
        ref = this.files.has(file) ? { kind: "internal", file } : { kind: "missing" };
      }
      this.moduleCache.set(cacheKey, ref);
    }
    return ref;
  }

  private resolveImport(facts: FileFacts, source: string, importedName: string, depth: number): Resolved | null {
    const mod = this.moduleOf(facts, source);
    if (mod.kind === "external") return { kind: "external", module: mod.module };
    if (mod.kind === "missing") return null;
    if (importedName === "*") return { kind: "namespace", file: mod.file };
    return this.resolveExport(mod.file, importedName, depth + 1);
  }

  private resolveExport(file: string, name: string, depth: number): Resolved | null {
    const facts = this.files.get(file);
    if (!facts || depth > MAX_DEPTH) return null;

    const entry = facts.exports.get(name);
    if (entry?.kind === "local") return this.resolveLocal(facts, entry.localName, depth + 1);
    if (entry?.kind === "symbol") return this.resolveSymbol(facts, entry.symbol, depth + 1);
    if (entry?.kind === "reexport") return this.resolveImport(facts, entry.source, entry.importedName, depth + 1);

    if (name !== "default") {
      for (const source of facts.starExports) {
        const mod = this.moduleOf(facts, source);
        if (mod.kind !== "internal") continue;
        const found = this.resolveExport(mod.file, name, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  private resolveLocal(facts: FileFacts, localName: string, depth: number): Resolved | null {
    const symbol = facts.symbols.get(localName);
    return symbol && depth <= MAX_DEPTH ? this.resolveSymbol(facts, symbol, depth) : null;
  }

  private resolveSymbol(facts: FileFacts, symbol: LocalSymbol, depth: number): Resolved | null {
    switch (symbol.kind) {
      case "function":
        return { kind: "function", id: symbol.id };
      case "class":
        return { kind: "class", id: symbol.id };
      case "instance":
        return { kind: "instance", file: facts.file, typeName: symbol.typeName };
      case "interface":
        return { kind: "interface", key: `${facts.file}#${symbol.name}` };
      case "import":
        return this.resolveImport(facts, symbol.source, symbol.importedName, depth + 1);
      case "alias":
        return this.resolveLocal(facts, symbol.localName, depth + 1);
      case "object":
        return { kind: "object", file: facts.file, members: symbol.members };
    }
  }

  /* ---------- Types, fields & inheritance ---------- */

  /** The class a type name (as written in `facts`' file) refers to. */
  private typeFor(facts: FileFacts, typeName: string): TypeTarget {
    const resolved = this.resolveLocal(facts, typeName, 0);
    if (resolved) return this.typeForResolved(resolved);
    const candidates = this.classesByName.get(typeName) ?? [];
    if (candidates.length === 1) return { kind: "class", id: candidates[0] };
    if (JS_BUILTIN_GLOBALS.has(typeName)) return { kind: "external", module: BUILTIN_MODULE };
    return null;
  }

  private typeForResolved(resolved: Resolved): TypeTarget {
    switch (resolved.kind) {
      case "class":
        return { kind: "class", id: resolved.id };
      case "instance": {
        const facts = this.files.get(resolved.file);
        return facts ? this.typeFor(facts, resolved.typeName) : null;
      }
      case "interface": {
        // Dependency inversion: an interface with exactly one implementation resolves to it.
        const impls = this.implementations.get(resolved.key) ?? [];
        return impls.length === 1 ? { kind: "class", id: impls[0] } : null;
      }
      case "external":
        return { kind: "external", module: resolved.module };
      default:
        return null;
    }
  }

  private superClass(classId: string): TypeTarget {
    if (this.superCache.has(classId)) return this.superCache.get(classId)!;
    this.superCache.set(classId, null); // guards against `extends` cycles
    const entry = this.classes.get(classId);
    let parent: TypeTarget = null;
    if (entry?.cls.superTypeName) {
      parent = this.typeFor(entry.facts, entry.cls.superTypeName);
      if (parent?.kind === "class" && parent.id === classId) parent = null;
    }
    this.superCache.set(classId, parent);
    return parent;
  }

  /** Walks a class and its ancestors, returning the first non-null result. */
  private inHierarchy<T>(classId: string, lookup: (entry: { cls: ClassFacts; facts: FileFacts }) => T | null): T | null {
    const seen = new Set<string>();
    let current: string | null = classId;
    while (current && !seen.has(current)) {
      seen.add(current);
      const entry = this.classes.get(current);
      if (!entry) return null;
      const found = lookup(entry);
      if (found !== null) return found;
      const parent = this.superClass(current);
      current = parent?.kind === "class" ? parent.id : null;
    }
    return null;
  }

  private findMethod(classId: string, method: string): string | null {
    return this.inHierarchy(classId, ({ cls }) => cls.methodIds.get(method) ?? null);
  }

  private fieldType(classId: string, field: string): TypeTarget {
    return this.inHierarchy(classId, ({ cls, facts }) => {
      const typeName = cls.fieldTypes.get(field);
      return typeName ? this.typeFor(facts, typeName) : null;
    });
  }
}
