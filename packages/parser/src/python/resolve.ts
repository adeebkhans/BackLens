import path from "path";
import { BUILTIN_MODULE, type IR } from "@backlens/ir";
import { IRBuilder, UNRESOLVED, type CallOutcome as Outcome } from "../shared/irBuilder";
import type { PyBase, PyCallShape, PyClassFacts, PyFileFacts, PyModuleSymbol, PyReturnInfo, PyValueRef } from "./facts";
import { PY_BUILTINS } from "./knowledge";
import { pythonLanguage } from "./language";
import { PyModuleIndex, type ModuleRef } from "./modules";

/** What an expression evaluates to, as far as static analysis can tell. */
type Value =
  | { kind: "function"; id: string }
  | { kind: "class"; id: string }
  | { kind: "instance"; classId: string }
  | { kind: "super"; classId: string } // super() inside classId: lookups start at its bases
  | { kind: "module"; module: ModuleRef }
  | { kind: "external"; module: string }; // anything from a package, the stdlib or builtins

const BUILTIN: Value = { kind: "external", module: BUILTIN_MODULE };
const MAX_DEPTH = 30;

/**
 * Pass 2: links per-file facts into one IR. Resolves module-scope names, imports
 * (absolute, relative, packages, star imports), attribute chains through modules,
 * classes and instances (fields, properties, inheritance), and call results through
 * constructors and declared return types.
 */
export class PythonLinker {
  private readonly classes = new Map<string, { cls: PyClassFacts; facts: PyFileFacts }>();
  private readonly returnTypes = new Map<string, { facts: PyFileFacts; info: PyReturnInfo }>();
  private readonly modules: PyModuleIndex;
  private readonly basesCache = new Map<string, Value[]>();
  /** Module-scope names being resolved, to detect `name = name` style self-references */
  private readonly resolvingNames = new Set<string>();

  constructor(
    private readonly files: Map<string, PyFileFacts>,
    private readonly rootBase: string
  ) {
    this.modules = new PyModuleIndex(files.keys(), path.basename(rootBase));
    for (const facts of files.values()) {
      for (const cls of facts.classes) this.classes.set(cls.id, { cls, facts });
      for (const [id, info] of facts.returnTypes) this.returnTypes.set(id, { facts, info });
    }
  }

  toIR(): IR {
    const ir = new IRBuilder(pythonLanguage.id, this.rootBase);
    for (const facts of this.files.values()) {
      ir.addFile(facts);
      for (const cls of facts.classes) {
        const parent = this.basesOf(cls.id, 0).find((b) => b.kind === "class");
        ir.addClass(cls, parent?.kind === "class" ? parent.id : null);
      }
    }
    for (const facts of this.files.values()) {
      for (const call of facts.calls) ir.addCall(facts.file, call, this.resolveCall(facts, call));
    }
    return ir.build();
  }

  /* ---------- Calls ---------- */

  private resolveCall(facts: PyFileFacts, call: PyCallShape): Outcome {
    const callee = this.calleeOf(facts, call, 0);
    return callee ? this.invoke(callee) : UNRESOLVED;
  }

  /** The value a call invokes: the target itself (`f()`), or its attribute (`obj.method()`). */
  private calleeOf(facts: PyFileFacts, call: PyCallShape, depth: number): Value | null {
    const target = this.valueOf(facts, call.target, depth + 1);
    if (call.method === null || !target) return target;
    return target.kind === "external" ? target : this.attribute(target, call.method, depth + 1);
  }

  private invoke(callee: Value): Outcome {
    switch (callee.kind) {
      case "function":
        return { kind: "resolved", id: callee.id };
      case "class":
        // Instantiation runs __init__ (or __new__), own or inherited; without either, the class itself is the target
        return { kind: "resolved", id: this.methodId(callee.id, "__init__") ?? this.methodId(callee.id, "__new__") ?? callee.id };
      case "instance": {
        const call = this.methodId(callee.classId, "__call__");
        return call ? { kind: "resolved", id: call } : UNRESOLVED;
      }
      case "external":
        return callee;
      default:
        return UNRESOLVED;
    }
  }

  /** What calling `call` returns: an instance for constructors, the declared type for functions. */
  private callResult(facts: PyFileFacts, call: PyCallShape, awaited: boolean, depth: number): Value | null {
    if (depth > MAX_DEPTH) return null;
    const callee = this.calleeOf(facts, call, depth + 1);
    switch (callee?.kind) {
      case "external":
        // Package calls return package objects (Flask(), requests.get()); awaited results are data.
        return awaited ? null : callee;
      case "class":
        return awaited ? null : { kind: "instance", classId: callee.id };
      case "function":
        return this.returnValue(callee.id, awaited, depth + 1);
      case "instance": {
        const call = this.methodId(callee.classId, "__call__");
        return call ? this.returnValue(call, awaited, depth + 1) : null;
      }
      default:
        return null;
    }
  }

  private returnValue(functionId: string, awaited: boolean, depth: number): Value | null {
    const entry = this.returnTypes.get(functionId);
    const ref = entry && (awaited ? entry.info.awaited : entry.info.direct);
    return entry && ref ? this.valueOf(entry.facts, ref, depth + 1) : null;
  }

  /* ---------- Values ---------- */

  private valueOf(facts: PyFileFacts, ref: PyValueRef, depth: number): Value | null {
    if (depth > MAX_DEPTH) return null;
    let value = this.baseValue(facts, ref.base, depth + 1);
    for (const name of ref.path) {
      if (!value) return null;
      value = this.attribute(value, name, depth + 1);
    }
    // A subscript in the chain (items[0].save()) makes the element type unknowable
    return ref.opaque ? null : value;
  }

  private baseValue(facts: PyFileFacts, base: PyBase, depth: number): Value | null {
    switch (base.kind) {
      case "self":
        return { kind: "instance", classId: base.classId };
      case "cls":
        return { kind: "class", id: base.classId };
      case "super":
        return { kind: "super", classId: base.classId };
      case "function":
        return base.id ? { kind: "function", id: base.id } : null;
      case "class":
        return base.id ? { kind: "class", id: base.id } : null;
      case "typed":
        return this.typeValue(facts, base.typeName, depth);
      case "import":
        return this.importValue(facts, base.module, base.level, base.name, depth);
      case "module-name":
        return this.nameValue(facts, base.name, depth);
      case "call":
        return this.callResult(facts, base.call, base.awaited, depth);
      case "builtin":
        return BUILTIN;
      default:
        return null;
    }
  }

  /** An annotation: instances of project classes, or external for package/builtin types. */
  private typeValue(facts: PyFileFacts, typeName: string, depth: number): Value | null {
    const [head, ...rest] = typeName.split(".");
    let value = this.nameValue(facts, head, depth + 1);
    for (const name of rest) {
      if (!value) return null;
      value = this.attribute(value, name, depth + 1);
    }
    if (value?.kind === "class") return { kind: "instance", classId: value.id };
    return value?.kind === "external" ? value : null;
  }

  /** A module-scope name: own symbols, then star imports, then builtins. */
  private nameValue(facts: PyFileFacts, name: string, depth: number): Value | null {
    if (depth > MAX_DEPTH) return null;
    const symbol = facts.symbols.get(name);
    const key = `${facts.file}\0${name}`;
    if (symbol && !this.resolvingNames.has(key)) {
      this.resolvingNames.add(key);
      try {
        return this.symbolValue(facts, symbol, depth + 1);
      } finally {
        this.resolvingNames.delete(key);
      }
    }
    // Re-entered while resolving the same name: `str = str` refers to the builtin
    let externalStar: Value | null = null;
    for (const star of facts.starImports) {
      const target = this.resolveModule(facts, star.module, star.level);
      if (target?.kind === "module") {
        const found = this.moduleAttribute(target.module, name, depth + 1);
        if (found) return found;
      } else if (target?.kind === "external") {
        externalStar ??= target;
      }
    }
    if (PY_BUILTINS.has(name)) return BUILTIN;
    return externalStar; // `from tkinter import *` then `Label()`
  }

  private symbolValue(facts: PyFileFacts, symbol: PyModuleSymbol, depth: number): Value | null {
    switch (symbol.kind) {
      case "function":
        return { kind: "function", id: symbol.id };
      case "class":
        return { kind: "class", id: symbol.id };
      case "import":
        return this.importValue(facts, symbol.module, symbol.level, symbol.name, depth);
      case "value":
        return this.valueOf(facts, symbol.ref, depth + 1);
      default:
        return null;
    }
  }

  /* ---------- Modules ---------- */

  private resolveModule(facts: PyFileFacts, module: string, level: number): Value | null {
    if (level > 0) {
      const ref = this.modules.relative(facts.file, level, module);
      return ref ? { kind: "module", module: ref } : null;
    }
    const ref = this.modules.absolute(facts.file, module);
    return ref ? { kind: "module", module: ref } : { kind: "external", module: module.split(".")[0] };
  }

  private importValue(facts: PyFileFacts, module: string, level: number, name: string | null, depth: number): Value | null {
    const target = this.resolveModule(facts, module, level);
    if (!target || name === null || target.kind !== "module") return target;
    return this.moduleAttribute(target.module, name, depth + 1);
  }

  /** `module.name`: a symbol of the module (or its __init__.py), a submodule, or a star-imported name. */
  private moduleAttribute(module: ModuleRef, name: string, depth: number): Value | null {
    if (depth > MAX_DEPTH) return null;
    const facts = module.file ? this.files.get(module.file) : undefined;
    const symbol = facts?.symbols.get(name);
    if (facts && symbol) return this.symbolValue(facts, symbol, depth + 1);
    if (module.dir !== null) {
      const child = this.modules.child(module.dir, name);
      if (child) return { kind: "module", module: child };
    }
    for (const star of facts?.starImports ?? []) {
      const target = this.resolveModule(facts!, star.module, star.level);
      if (target?.kind !== "module") continue;
      const found = this.moduleAttribute(target.module, name, depth + 1);
      if (found) return found;
    }
    return null;
  }

  /* ---------- Attributes & classes ---------- */

  private attribute(value: Value, name: string, depth: number): Value | null {
    if (depth > MAX_DEPTH) return null;
    switch (value.kind) {
      case "external":
        return value;
      case "module":
        return this.moduleAttribute(value.module, name, depth);
      case "class":
        return this.classAttribute(value.id, name, depth, true);
      case "instance":
        return this.classAttribute(value.classId, name, depth, true);
      case "super":
        // Without a project or package base that defines it, super() reaches the builtin `object`
        return this.classAttribute(value.classId, name, depth, false) ?? BUILTIN;
      default:
        return null;
    }
  }

  /**
   * Looks `name` up on a class and its bases, left to right (depth-first, close to the MRO
   * for common hierarchies). When it isn't found but a base comes from a package
   * (models.Model, BaseModel), the attribute is assumed to come from that package.
   */
  private classAttribute(classId: string, name: string, depth: number, includeOwn: boolean): Value | null {
    const seen = new Set<string>();
    let externalBase: Value | null = null;
    const visit = (id: string, own: boolean): Value | null => {
      if (seen.has(id)) return null;
      seen.add(id);
      if (own) {
        const found = this.ownAttribute(id, name, depth + 1);
        if (found) return found;
      }
      for (const base of this.basesOf(id, depth + 1)) {
        if (base.kind === "external") externalBase ??= base;
        else if (base.kind === "class") {
          const found = visit(base.id, true);
          if (found) return found;
        }
      }
      return null;
    };
    return visit(classId, includeOwn) ?? externalBase;
  }

  private ownAttribute(classId: string, name: string, depth: number): Value | null {
    const entry = this.classes.get(classId);
    if (!entry) return null;
    const field = entry.cls.fieldRefs.get(name);
    if (field) {
      const value = this.valueOf(entry.facts, field, depth + 1);
      if (value) return value;
    }
    const nested = entry.cls.nestedClasses.get(name);
    if (nested) return { kind: "class", id: nested };
    const methodId = entry.cls.methodIds.get(name);
    return methodId ? { kind: "function", id: methodId } : null;
  }

  private basesOf(classId: string, depth: number): Value[] {
    const cached = this.basesCache.get(classId);
    if (cached) return cached;
    this.basesCache.set(classId, []); // guards against inheritance cycles
    const entry = this.classes.get(classId);
    const bases = (entry?.cls.baseRefs ?? [])
      .map((ref) => this.valueOf(entry!.facts, ref, depth + 1))
      .filter((v): v is Value => v !== null && (v.kind === "class" || v.kind === "external") && !(v.kind === "class" && v.id === classId));
    this.basesCache.set(classId, bases);
    return bases;
  }

  /** A method defined on the class or inherited from a project base class. */
  private methodId(classId: string, name: string): string | null {
    const value = this.classAttribute(classId, name, 0, true);
    return value?.kind === "function" ? value.id : null;
  }
}
