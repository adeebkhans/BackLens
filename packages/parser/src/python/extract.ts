import type { Node, Tree } from "web-tree-sitter";
import { topLevelId, type IRFunction, type IRMethod } from "@backlens/ir";
import { toProjectPath } from "../shared/projectFiles";
import { SymbolIds } from "../shared/symbolIds";
import type { PyBase, PyCallShape, PyClassFacts, PyFileFacts, PyModuleSymbol, PyPendingCall, PyReturnInfo, PyValueRef } from "./facts";
import { frameworkForModule, UNTYPED_FRAMEWORK_RECEIVERS } from "./knowledge";

/**
 * Pass 1: walk one file's syntax tree and collect its functions, classes, methods,
 * module symbols and calls. Calls keep a structured description of what they invoke
 * (PyValueRef) that pass 2 resolves across files.
 */
export function extractPythonFile(tree: Tree, absPath: string, rootBase: string): PyFileFacts {
  return new PyExtractor(absPath, rootBase).run(tree.rootNode);
}

/* ---------------------- Syntax helpers ---------------------- */

const MAX_DEPTH = 8;
const UNKNOWN: PyValueRef = { base: { kind: "unknown" }, path: [], opaque: false };
const refOf = (base: PyBase): PyValueRef => ({ base, path: [], opaque: false });

const COMPREHENSIONS = new Set(["list_comprehension", "set_comprehension", "dictionary_comprehension", "generator_expression"]);
const LITERALS = new Set([
  "string", "concatenated_string", "integer", "float", "true", "false",
  "list", "dictionary", "set", "tuple", ...COMPREHENSIONS,
]);

function named(node: Node | null | undefined): Node[] {
  return node ? node.namedChildren.filter((c): c is Node => c !== null) : [];
}

function field(node: Node | null | undefined, name: string): Node | null {
  return node ? node.childForFieldName(name) : null;
}

function positions(node: Node) {
  return {
    start: { line: node.startPosition.row + 1, column: node.startPosition.column },
    end: { line: node.endPosition.row + 1, column: node.endPosition.column },
  };
}

/** `a`, `a.b.c` (identifier, dotted_name or attribute chain); null for anything else. */
function dottedName(node: Node | null | undefined): string | null {
  if (!node) return null;
  if (node.type === "identifier") return node.text;
  if (node.type === "dotted_name") return named(node).map((n) => n.text).join(".");
  if (node.type === "attribute") {
    const object = dottedName(field(node, "object"));
    const attribute = field(node, "attribute");
    return object && attribute ? `${object}.${attribute.text}` : null;
  }
  return null;
}

function stringContent(node: Node): string | null {
  const parts = named(node);
  if (parts.some((p) => p.type === "interpolation")) return null;
  return parts.filter((p) => p.type === "string_content").map((p) => p.text).join("");
}

function flattenUnion(node: Node): Node[] {
  if (node.type !== "binary_operator") return [node];
  const left = field(node, "left");
  const right = field(node, "right");
  return [...(left ? flattenUnion(left) : []), ...(right ? flattenUnion(right) : [])];
}

/** Class name from an annotation: `User`, `models.User`, `"User"`, `Optional[User]`, `User | None`. */
function annotationName(node: Node | null | undefined): string | null {
  if (!node) return null;
  switch (node.type) {
    case "type":
      return annotationName(named(node)[0]);
    case "identifier":
    case "attribute":
      return dottedName(node);
    case "string": {
      const text = stringContent(node)?.trim();
      if (!text) return null;
      const optional = /^Optional\[\s*([A-Za-z_][\w.]*)\s*\]$/.exec(text);
      if (optional) return optional[1];
      return /^[A-Za-z_][\w.]*$/.test(text) ? text : null;
    }
    case "generic_type": {
      const [base, params] = named(node);
      const baseName = dottedName(base);
      if (!baseName) return null;
      if (/(^|\.)(Optional|Union|Annotated)$/.test(baseName)) {
        const args = named(params).filter((t) => named(t)[0]?.type !== "none");
        const meaningful = baseName.endsWith("Annotated") ? args.slice(0, 1) : args;
        return meaningful.length === 1 ? annotationName(meaningful[0]) : null;
      }
      return baseName; // list[User] -> list
    }
    case "binary_operator": {
      const operands = flattenUnion(node).filter((n) => n.type !== "none");
      return operands.length === 1 ? annotationName(operands[0]) : null;
    }
    default:
      return null;
  }
}

/** Receiver text as written, with call arguments elided: `self.repo`, `requests.get()`. */
function exprText(node: Node | null): string | null {
  if (!node) return null;
  switch (node.type) {
    case "identifier":
      return node.text;
    case "attribute": {
      const object = exprText(field(node, "object"));
      const attribute = field(node, "attribute");
      return object !== null && attribute ? `${object}.${attribute.text}` : null;
    }
    case "call": {
      const fn = exprText(field(node, "function"));
      return fn !== null ? `${fn}()` : null;
    }
    default:
      return null;
  }
}

/** Name bound by a parameter node, if any. */
function paramName(param: Node): string | null {
  switch (param.type) {
    case "identifier":
      return param.text;
    case "typed_parameter":
    case "list_splat_pattern":
    case "dictionary_splat_pattern": {
      const inner = named(param)[0];
      return inner ? (inner.type === "identifier" ? inner.text : paramName(inner)) : null;
    }
    case "default_parameter":
    case "typed_default_parameter":
      return field(param, "name")?.text ?? null;
    default:
      return null;
  }
}

/** `Depends(get_service)` / `Security(auth)` (FastAPI): the provider whose result is injected. */
function dependencyProvider(value: Node): Node | null {
  if (value.type !== "call") return null;
  const name = dottedName(field(value, "function"));
  if (!name || !/(^|\.)(Depends|Security)$/.test(name)) return null;
  const provider = named(field(value, "arguments"))[0];
  return provider && (provider.type === "identifier" || provider.type === "attribute") ? provider : null;
}

/** Decorator expression name: `staticmethod`, `app.get` (for `@app.get("/")`). */
function decoratorName(decorator: Node): string | null {
  const expr = named(decorator)[0];
  if (!expr) return null;
  return expr.type === "call" ? dottedName(field(expr, "function")) : dottedName(expr);
}

function emptyShape(): PyCallShape {
  return { type: "call", calleeName: null, receiver: null, method: null, framework: null, target: UNKNOWN };
}

/* ---------------------- Scopes ---------------------- */

/** What a local name is bound to; turned into a PyValueRef on first use. */
type Binding =
  | { kind: "self"; classId: string }
  | { kind: "cls"; classId: string }
  | { kind: "typed"; typeName: string }
  | { kind: "expr"; node: Node; awaited: boolean } // right-hand side, analyzed lazily
  | { kind: "def"; nodeId: number }
  | { kind: "class"; nodeId: number }
  | { kind: "import"; module: string; level: number; name: string | null }
  | { kind: "provided"; provider: Node } // `x = Depends(provider)`: the value `provider()` returns
  | { kind: "builtin" }
  | { kind: "unknown" };

type Scope = {
  kind: "module" | "function" | "class" | "comprehension";
  bindings: Map<string, Binding>;
  /** Names declared `global` / `nonlocal`, which aren't local to this scope */
  nonLocal: Set<string>;
  /** For method scopes: the class `super()` refers to */
  methodClassId?: string;
  /** The scope chain visible from this scope (ends with the scope itself) */
  chain: Scope[];
  /** Memoized binding refs */
  refs: Map<string, PyValueRef>;
};

type Ctx = {
  chain: Scope[];
  /** ID of the function/class/module the code belongs to (emits lambdas lazily) */
  caller: () => string;
  /** Qualified name prefix for nested definitions */
  qualified: string;
  /** Set while walking directly in a class body */
  cls?: PyClassFacts;
  /** Set inside an instance method, to record `self.x = ...` fields */
  method?: { cls: PyClassFacts; selfName: string | null };
};

/* ---------------------- Extractor ---------------------- */

class PyExtractor {
  private readonly file: string;
  private readonly functions: IRFunction[] = [];
  private readonly classes: PyClassFacts[] = [];
  private readonly methods: IRMethod[] = [];
  private readonly calls: PyPendingCall[] = [];
  private readonly returnTypes = new Map<string, PyReturnInfo>();
  private readonly starImports: Array<{ module: string; level: number }> = [];
  private readonly ids: SymbolIds;
  /** function_definition / class_definition / lambda node id -> its ID. Asking for a lambda's ID makes it a graph node. */
  private readonly idByDefNode = new Map<number, () => string>();
  /** References to nested defs/classes, filled in once every definition has an ID */
  private readonly pendingDefBases: Array<{ base: { kind: "function" | "class"; id: string }; nodeId: number }> = [];
  private moduleScope!: Scope;
  /** First web framework the file imports, for untyped `request` receivers */
  private fileFramework: string | null = null;

  constructor(private readonly absPath: string, rootBase: string) {
    this.file = toProjectPath(absPath, rootBase);
    this.ids = new SymbolIds(this.file);
  }

  run(root: Node): PyFileFacts {
    this.moduleScope = this.newScope("module", []);
    this.scan(root, this.moduleScope);
    for (const binding of this.moduleScope.bindings.values()) {
      if (binding.kind === "import" && binding.level === 0 && !this.fileFramework) this.fileFramework = frameworkForModule(binding.module);
    }

    this.walk(root, { chain: this.moduleScope.chain, caller: () => topLevelId(this.file), qualified: "" });

    const symbols = this.moduleSymbols();
    for (const { base, nodeId } of this.pendingDefBases) base.id = this.idByDefNode.get(nodeId)?.() ?? "";
    return {
      file: this.file,
      absPath: this.absPath,
      functions: this.functions,
      classes: this.classes,
      methods: this.methods,
      calls: this.calls,
      symbols,
      starImports: this.starImports,
      returnTypes: this.returnTypes,
    };
  }

  /* ---------- Bindings ---------- */

  private newScope(kind: Scope["kind"], parentChain: Scope[]): Scope {
    const scope: Scope = { kind, bindings: new Map(), nonLocal: new Set(), chain: [], refs: new Map() };
    scope.chain = [...parentChain, scope];
    return scope;
  }

  /** Keeps the first informative binding of a name. */
  private bind(scope: Scope, name: string | null | undefined, binding: Binding) {
    if (!name || scope.nonLocal.has(name)) return;
    const existing = scope.bindings.get(name);
    if (!existing || (existing.kind === "unknown" && binding.kind !== "unknown")) scope.bindings.set(name, binding);
  }

  private bindTargets(target: Node | null, scope: Scope, binding: Binding) {
    if (!target) return;
    if (target.type === "identifier") this.bind(scope, target.text, binding);
    else if (target.type === "pattern_list" || target.type === "tuple_pattern" || target.type === "list_pattern") {
      for (const t of named(target)) this.bindTargets(t, scope, { kind: "unknown" }); // unpacking: element types unknown
    }
  }

  private exprBinding(value: Node): Binding {
    if (value.type === "none") return { kind: "unknown" }; // `x = None` shouldn't hide a later real assignment
    if (value.type === "lambda") return { kind: "def", nodeId: value.id }; // `handler = lambda ...`
    if (value.type === "await") {
      const inner = named(value)[0];
      return inner ? { kind: "expr", node: inner, awaited: true } : { kind: "unknown" };
    }
    if (LITERALS.has(value.type)) return { kind: "builtin" };
    return { kind: "expr", node: value, awaited: false };
  }

  /** Collects the names a block binds, without entering nested functions, classes or comprehensions. */
  private scan(node: Node, scope: Scope) {
    switch (node.type) {
      case "function_definition":
        this.bind(scope, field(node, "name")?.text, { kind: "def", nodeId: node.id });
        return;
      case "class_definition":
        this.bind(scope, field(node, "name")?.text, { kind: "class", nodeId: node.id });
        return;
      case "lambda":
        return;
      case "assignment":
        this.bindAssignment(node, scope);
        return;
      case "augmented_assignment":
        this.bindTargets(field(node, "left"), scope, { kind: "unknown" });
        return;
      case "import_statement":
      case "import_from_statement":
        this.bindImport(node, scope);
        return;
      case "global_statement":
      case "nonlocal_statement":
        for (const n of named(node)) if (n.type === "identifier") scope.nonLocal.add(n.text);
        return;
      case "for_statement":
        this.bindTargets(field(node, "left"), scope, { kind: "unknown" });
        break;
      case "as_pattern": {
        // `with Session() as s` binds the context manager's value; `except E as e` an exception
        const value = named(node)[0];
        const target = named(field(node, "alias"))[0] ?? null;
        const inWith = node.parent?.type === "with_item";
        const exceptionType = !inWith ? dottedName(value) : null;
        this.bindTargets(target, scope, inWith && value ? this.exprBinding(value) : exceptionType ? { kind: "typed", typeName: exceptionType } : { kind: "unknown" });
        return;
      }
      case "named_expression":
        this.bindTargets(field(node, "name"), scope, { kind: "unknown" });
        return;
    }
    if (COMPREHENSIONS.has(node.type)) return;
    for (const child of named(node)) this.scan(child, scope);
  }

  private bindAssignment(node: Node, scope: Scope) {
    // `a = b = value` nests assignments on the right
    const targets = [field(node, "left")];
    let value = field(node, "right");
    while (value?.type === "assignment") {
      targets.push(field(value, "left"));
      value = field(value, "right");
    }
    const annotated = annotationName(field(node, "type"));
    const binding: Binding = annotated ? { kind: "typed", typeName: annotated } : value ? this.exprBinding(value) : { kind: "unknown" };
    for (const target of targets) this.bindTargets(target, scope, binding);
  }

  private bindImport(node: Node, scope: Scope) {
    if (node.type === "import_statement") {
      for (const item of node.childrenForFieldName("name")) {
        if (!item) continue;
        if (item.type === "aliased_import") {
          const module = dottedName(field(item, "name"));
          if (module) this.bind(scope, field(item, "alias")?.text, { kind: "import", module, level: 0, name: null });
        } else {
          // `import a.b.c` binds `a`; `a.b.c` is then reached through attributes
          const top = dottedName(item)?.split(".")[0];
          if (top) this.bind(scope, top, { kind: "import", module: top, level: 0, name: null });
        }
      }
      return;
    }

    const moduleNode = field(node, "module_name");
    let module = "";
    let level = 0;
    if (moduleNode?.type === "relative_import") {
      level = named(moduleNode).find((n) => n.type === "import_prefix")?.text.length ?? 1;
      module = dottedName(named(moduleNode).find((n) => n.type === "dotted_name")) ?? "";
    } else {
      module = dottedName(moduleNode) ?? "";
    }
    if (named(node).some((n) => n.type === "wildcard_import")) {
      if (scope.kind === "module") this.starImports.push({ module, level });
      return;
    }
    for (const item of node.childrenForFieldName("name")) {
      if (!item) continue;
      const isAlias = item.type === "aliased_import";
      const name = dottedName(isAlias ? field(item, "name") : item);
      const local = isAlias ? field(item, "alias")?.text : name;
      if (name) this.bind(scope, local, { kind: "import", module, level, name });
    }
  }

  /** The value a binding refers to, analyzed in the binding's own scope. */
  private bindingRef(scope: Scope, name: string, binding: Binding, depth: number): PyValueRef {
    const cached = scope.refs.get(name);
    if (cached) return cached;
    scope.refs.set(name, UNKNOWN); // guards self-references like `x = x.next()`
    let ref: PyValueRef;
    switch (binding.kind) {
      case "self":
        ref = refOf({ kind: "self", classId: binding.classId });
        break;
      case "cls":
        ref = refOf({ kind: "cls", classId: binding.classId });
        break;
      case "typed":
        ref = refOf({ kind: "typed", typeName: binding.typeName });
        break;
      case "expr":
        ref = this.exprRef(binding.node, scope.chain, depth + 1, binding.awaited);
        break;
      case "def":
      case "class": {
        const base = { kind: binding.kind === "def" ? ("function" as const) : ("class" as const), id: "" };
        this.pendingDefBases.push({ base, nodeId: binding.nodeId });
        ref = refOf(base);
        break;
      }
      case "import":
        ref = refOf({ kind: "import", module: binding.module, level: binding.level, name: binding.name });
        break;
      case "provided": {
        // Dependency injection: the parameter holds what calling the provider returns
        const call: PyCallShape = { ...emptyShape(), calleeName: exprText(binding.provider), target: this.exprRef(binding.provider, scope.chain, depth + 1) };
        ref = refOf({ kind: "call", call, awaited: false });
        break;
      }
      case "builtin":
        ref = refOf({ kind: "builtin" });
        break;
      default:
        ref = UNKNOWN;
    }
    scope.refs.set(name, ref);
    return ref;
  }

  /** Resolves a name through the visible scopes; module-scope names are left to pass 2. */
  private nameRef(name: string, chain: Scope[], depth: number): PyValueRef {
    if (depth > MAX_DEPTH) return UNKNOWN;
    for (let i = chain.length - 1; i >= 1; i--) {
      const scope = chain[i];
      // A class body is only visible to code directly inside it, not to its methods
      if (scope.kind === "class" && i !== chain.length - 1) continue;
      if (scope.nonLocal.has(name)) continue;
      const binding = scope.bindings.get(name);
      if (binding) return this.bindingRef(scope, name, binding, depth);
    }
    return refOf({ kind: "module-name", name });
  }

  /** The class `super()` refers to: the innermost function scope, if it is a method. */
  private methodClassOf(chain: Scope[]): string | null {
    for (let i = chain.length - 1; i >= 0; i--) {
      if (chain[i].kind === "function") return chain[i].methodClassId ?? null;
    }
    return null;
  }

  /** Describes an expression as a base plus attribute path. */
  private exprRef(start: Node, chain: Scope[], depth: number, awaitedOuter = false): PyValueRef {
    if (depth > MAX_DEPTH) return UNKNOWN;
    const path: string[] = [];
    let opaque = false;
    let awaited = awaitedOuter;
    let node: Node | null = start;
    for (;;) {
      if (!node) return UNKNOWN;
      if (node.type === "attribute") {
        const attribute = field(node, "attribute");
        if (attribute) path.unshift(attribute.text);
        awaited = false; // an await outside an attribute access doesn't apply to the call below it
        node = field(node, "object");
      } else if (node.type === "subscript") {
        opaque = true;
        awaited = false;
        node = field(node, "value");
      } else if (node.type === "parenthesized_expression") {
        node = named(node)[0] ?? null;
      } else if (node.type === "await") {
        awaited = true;
        node = named(node)[0] ?? null;
      } else {
        break;
      }
    }

    const extend = (ref: PyValueRef): PyValueRef => ({ base: ref.base, path: [...ref.path, ...path], opaque: ref.opaque || opaque });
    switch (node.type) {
      case "identifier":
        return extend(this.nameRef(node.text, chain, depth + 1));
      case "call": {
        const fn = field(node, "function");
        if (fn?.type === "identifier" && fn.text === "super") {
          const classId = this.methodClassOf(chain);
          return extend(classId ? refOf({ kind: "super", classId }) : UNKNOWN);
        }
        return extend(refOf({ kind: "call", call: this.analyzeCall(node, chain, depth + 1), awaited }));
      }
      case "boolean_operator": {
        // `repo or Repo()`: the fallback on the right is usually the typed one
        const right = field(node, "right");
        const left = field(node, "left");
        const preferred = right ? this.exprRef(right, chain, depth + 1) : UNKNOWN;
        return extend(preferred.base.kind !== "unknown" || !left ? preferred : this.exprRef(left, chain, depth + 1));
      }
      case "conditional_expression": {
        const first = named(node)[0];
        return first ? extend(this.exprRef(first, chain, depth + 1)) : UNKNOWN;
      }
      default:
        return LITERALS.has(node.type) ? extend(refOf({ kind: "builtin" })) : UNKNOWN;
    }
  }

  /* ---------- Calls ---------- */

  /** Describes what a call invokes; fills `shape` in place. */
  private analyzeCall(node: Node, chain: Scope[], depth: number, shape: PyCallShape = emptyShape()): PyCallShape {
    const fn = field(node, "function");
    if (fn?.type === "identifier") {
      shape.calleeName = fn.text;
      shape.target = this.nameRef(fn.text, chain, depth);
    } else if (fn?.type === "attribute") {
      const method = field(fn, "attribute")?.text ?? null;
      const object = field(fn, "object");
      shape.type = "method_call";
      shape.calleeName = method;
      shape.method = method;
      shape.receiver = exprText(object);
      shape.target = object ? this.exprRef(object, chain, depth) : UNKNOWN;
    }
    shape.framework = this.frameworkOf(shape.target, depth) ?? this.untypedFramework(fn, shape.target);
    return shape;
  }

  /** Framework a value comes from: imported from it, typed with one of its classes, or created by it. */
  private frameworkOf(ref: PyValueRef, depth: number): string | null {
    if (depth > MAX_DEPTH) return null;
    const base = ref.base;
    switch (base.kind) {
      case "import":
        return base.level === 0 ? frameworkForModule(base.module) : null;
      case "call":
        return base.call.framework;
      case "typed":
        return this.moduleNameFramework(base.typeName.split(".")[0], depth + 1);
      case "module-name":
        return this.moduleNameFramework(base.name, depth + 1);
      default:
        return null;
    }
  }

  private moduleNameFramework(name: string, depth: number): string | null {
    const binding = this.moduleScope.bindings.get(name);
    if (!binding || depth > MAX_DEPTH) return null;
    if (binding.kind === "import") return binding.level === 0 ? frameworkForModule(binding.module) : null;
    if (binding.kind === "typed") {
      const root = binding.typeName.split(".")[0];
      return root === name ? null : this.moduleNameFramework(root, depth + 1);
    }
    if (binding.kind === "expr") return this.frameworkOf(this.bindingRef(this.moduleScope, name, binding, depth + 1), depth + 1);
    return null;
  }

  /** Untyped `request.x()` in a file that imports a web framework belongs to that framework. */
  private untypedFramework(fn: Node | null, target: PyValueRef): string | null {
    if (!this.fileFramework || target.base.kind !== "unknown" || fn?.type !== "attribute") return null;
    let node = field(fn, "object");
    while (node && node.type !== "identifier") {
      node = field(node, node.type === "call" ? "function" : node.type === "subscript" ? "value" : "object");
    }
    return node && UNTYPED_FRAMEWORK_RECEIVERS.has(node.text) ? this.fileFramework : null;
  }

  private recordCall(node: Node, ctx: Ctx) {
    const fn = field(node, "function");
    if (fn?.type === "identifier" && fn.text === "super") return; // `super()` itself is plumbing; `super().m()` is the call
    const call: PyPendingCall = { from: ctx.caller(), line: node.startPosition.row + 1, ...emptyShape() };
    this.analyzeCall(node, ctx.chain, 0, call);
    this.calls.push(call);
  }

  /* ---------- Walk ---------- */

  private walk(node: Node, ctx: Ctx) {
    switch (node.type) {
      case "decorated_definition": {
        const definition = field(node, "definition");
        const decorators = named(node).filter((n) => n.type === "decorator");
        if (definition?.type === "function_definition") this.walkFunction(definition, decorators, ctx);
        else if (definition?.type === "class_definition") this.walkClass(definition, decorators, ctx);
        return;
      }
      case "function_definition":
        this.walkFunction(node, [], ctx);
        return;
      case "class_definition":
        this.walkClass(node, [], ctx);
        return;
      case "lambda":
        this.walkLambda(node, ctx);
        return;
      case "call":
        this.recordCall(node, ctx);
        break;
      case "assignment":
        if (ctx.method) this.recordSelfField(node, ctx);
        break;
    }
    if (COMPREHENSIONS.has(node.type)) {
      this.walkComprehension(node, ctx);
      return;
    }
    for (const child of named(node)) this.walk(child, ctx);
  }

  private walkFunction(def: Node, decorators: Node[], ctx: Ctx) {
    const name = field(def, "name")?.text ?? "<anonymous>";
    const cls = ctx.cls;
    const decoratorNames = decorators.map(decoratorName);
    const isStatic = decoratorNames.includes("staticmethod");
    const isClassMethod = decoratorNames.includes("classmethod");
    const isProperty = decoratorNames.some((d) => d === "property" || d === "cached_property" || d === "functools.cached_property");

    let id: string;
    let qualified: string;
    if (cls) {
      id = this.addMethod(cls, name, def);
      qualified = `${cls.qualifiedName}.${name}`;
    } else {
      ({ id, qualifiedName: qualified } = this.ids.function(ctx.qualified, name));
      this.functions.push({ id, name, qualifiedName: qualified, file: this.file, ...positions(def) });
    }
    this.idByDefNode.set(def.id, () => id);

    // Decorators and defaults run in the enclosing scope. Decorator calls are attributed to the
    // function they decorate (e.g. `@app.get("/items")` on a route handler).
    for (const decorator of decorators) this.walk(decorator, { ...ctx, caller: () => id });
    const params = field(def, "parameters");
    for (const param of named(params)) {
      const value = field(param, "value");
      if (value) this.walk(value, ctx);
    }

    const selfKind = cls && !isStatic ? (isClassMethod ? "cls" : "self") : null;
    const scope = this.newScope("function", ctx.chain);
    if (selfKind && cls) scope.methodClassId = cls.id;
    let first = true;
    for (const param of named(params)) {
      const pname = paramName(param);
      if (!pname) continue;
      const splat = param.type === "list_splat_pattern" || param.type === "dictionary_splat_pattern" || named(param)[0]?.type.endsWith("splat_pattern");
      if (first && selfKind && cls && !splat) {
        scope.bindings.set(pname, { kind: selfKind, classId: cls.id });
      } else if (splat) {
        scope.bindings.set(pname, { kind: "builtin" }); // *args is a tuple, **kwargs a dict
      } else {
        const typeName = annotationName(field(param, "type"));
        const value = field(param, "value");
        const dependency = value ? dependencyProvider(value) : null;
        scope.bindings.set(
          pname,
          typeName
            ? { kind: "typed", typeName }
            : dependency
              ? { kind: "provided", provider: dependency }
              : value
                ? this.exprBinding(value)
                : { kind: "unknown" }
        );
      }
      first = false;
    }
    const body = field(def, "body");
    if (body) this.scan(body, scope);

    const isAsync = def.children.some((c) => c?.type === "async");
    const info = this.returnInfo(def, scope, isAsync);
    if (info && !this.returnTypes.has(id)) this.returnTypes.set(id, info);
    if (cls && isProperty && info?.direct && !cls.fieldRefs.has(name)) cls.fieldRefs.set(name, info.direct);

    const selfName = selfKind === "self" ? paramName(named(params)[0] ?? def) : null;
    if (body) {
      this.walk(body, {
        chain: scope.chain,
        caller: () => id,
        qualified,
        method: cls && selfKind === "self" ? { cls, selfName } : undefined,
      });
    }
  }

  private addMethod(cls: PyClassFacts, name: string, def: Node): string {
    let id = cls.methodIds.get(name);
    if (!id) {
      // Property getter/setter pairs and redefinitions share one method node.
      id = this.ids.method(cls.id, name);
      cls.methodIds.set(name, id);
      this.methods.push({ id, name, className: cls.qualifiedName, classId: cls.id, file: this.file, ...positions(def) });
    }
    return id;
  }

  /** Declared return type, or inferred from `return self` / every return calling the same callee. */
  private returnInfo(def: Node, scope: Scope, isAsync: boolean): PyReturnInfo | null {
    const returns: Array<Node | null> = [];
    let isGenerator = false;
    const visit = (node: Node) => {
      if (node.type === "function_definition" || node.type === "class_definition" || node.type === "lambda") return;
      if (node.type === "yield") isGenerator = true;
      if (node.type === "return_statement") returns.push(named(node)[0] ?? null);
      for (const child of named(node)) visit(child);
    };
    const body = field(def, "body");
    if (body) visit(body);
    if (isGenerator) return null;

    let ref: PyValueRef | null = null;
    const annotated = annotationName(field(def, "return_type"));
    if (annotated) {
      ref = refOf({ kind: "typed", typeName: annotated });
    } else if (returns.length > 0 && returns.every((r) => r !== null)) {
      const values = returns as Node[];
      const selfBinding = values[0].type === "identifier" ? scope.bindings.get(values[0].text) : undefined;
      if (selfBinding?.kind === "self" && values.every((v) => v.type === "identifier" && v.text === values[0].text)) {
        ref = refOf({ kind: "self", classId: selfBinding.classId }); // fluent `return self`
      } else if (values.every((v) => v.type === "call") && new Set(values.map((v) => field(v, "function")?.text)).size === 1) {
        ref = this.exprRef(values[0], scope.chain, 1); // `return User(...)` everywhere
      } else if (values.every((v) => LITERALS.has(v.type))) {
        ref = refOf({ kind: "builtin" }); // `return {}`, `return [...]`
      }
    }
    if (!ref) return null;
    return isAsync ? { direct: null, awaited: ref } : { direct: ref, awaited: ref };
  }

  private walkClass(node: Node, decorators: Node[], ctx: Ctx) {
    const name = field(node, "name")?.text ?? "AnonymousClass";
    const { id, qualifiedName } = this.ids.class(ctx.cls?.qualifiedName ?? ctx.qualified, name);
    const superclasses = field(node, "superclasses");
    const cls: PyClassFacts = {
      id,
      name,
      file: this.file,
      ...positions(node),
      qualifiedName,
      baseRefs: named(superclasses)
        .filter((n) => n.type !== "keyword_argument") // metaclass=...
        .map((n) => this.exprRef(n, ctx.chain, 0)),
      methodIds: new Map(),
      nestedClasses: new Map(),
      fieldRefs: new Map(),
    };
    this.classes.push(cls);
    this.idByDefNode.set(node.id, () => id);
    ctx.cls?.nestedClasses.set(name, id);

    for (const decorator of decorators) this.walk(decorator, { ...ctx, caller: () => id });
    if (superclasses) this.walk(superclasses, ctx);

    const body = field(node, "body");
    const scope = this.newScope("class", ctx.chain);
    if (body) this.scan(body, scope);
    // Class-level attributes: `repo: Repo`, `objects = Manager()`
    for (const stmt of named(body)) {
      if (stmt.type !== "expression_statement") continue;
      for (const expr of named(stmt)) if (expr.type === "assignment") this.recordField(cls, expr, scope.chain);
    }
    if (body) this.walk(body, { chain: scope.chain, caller: () => id, qualified: cls.qualifiedName, cls });
  }

  /** `self.x = value` (or `self.x: T = value`) inside an instance method. */
  private recordSelfField(node: Node, ctx: Ctx) {
    const left = field(node, "left");
    const object = field(left, "object");
    if (left?.type !== "attribute" || object?.type !== "identifier" || object.text !== ctx.method?.selfName) return;
    const name = field(left, "attribute")?.text;
    const cls = ctx.method.cls;
    if (!name || cls.fieldRefs.has(name)) return;
    const ref = this.fieldValueRef(node, ctx.chain);
    if (ref) cls.fieldRefs.set(name, ref);
  }

  private recordField(cls: PyClassFacts, node: Node, chain: Scope[]) {
    const left = field(node, "left");
    if (left?.type !== "identifier" || cls.fieldRefs.has(left.text)) return;
    const ref = this.fieldValueRef(node, chain);
    if (ref) cls.fieldRefs.set(left.text, ref);
  }

  private fieldValueRef(assignment: Node, chain: Scope[]): PyValueRef | null {
    const annotated = annotationName(field(assignment, "type"));
    if (annotated) return refOf({ kind: "typed", typeName: annotated });
    const value = field(assignment, "right");
    if (!value) return null;
    const binding = this.exprBinding(value);
    const ref = binding.kind === "expr" ? this.exprRef(binding.node, chain, 0, binding.awaited) : binding.kind === "builtin" ? refOf({ kind: "builtin" }) : null;
    return ref && ref.base.kind !== "unknown" ? ref : null;
  }

  private walkLambda(node: Node, ctx: Ctx) {
    // `handler = lambda ...` is named after its variable, like `const handler = () => ...` in JS
    const target = node.parent?.type === "assignment" ? field(node.parent, "left") : null;
    const name = target?.type === "identifier" ? target.text : null;
    const { id, qualifiedName: qualified } = this.ids.function(ctx.qualified, name ?? "<lambda>");
    let emitted = false;
    // Anonymous lambdas become nodes only once they make a call or are called, like anonymous JS callbacks
    const caller = () => {
      if (!emitted) {
        emitted = true;
        this.functions.push({ id, name, qualifiedName: qualified, file: this.file, ...positions(node) });
      }
      return id;
    };
    this.idByDefNode.set(node.id, caller);
    if (name) caller();
    const scope = this.newScope("function", ctx.chain);
    for (const param of named(field(node, "parameters"))) this.bind(scope, paramName(param), { kind: "unknown" });
    const body = field(node, "body");
    if (body) this.walk(body, { chain: scope.chain, caller, qualified });
  }

  private walkComprehension(node: Node, ctx: Ctx) {
    const scope = this.newScope("comprehension", ctx.chain);
    for (const clause of named(node)) {
      if (clause.type === "for_in_clause") this.bindTargets(field(clause, "left"), scope, { kind: "unknown" });
    }
    const inner = { ...ctx, chain: scope.chain };
    for (const child of named(node)) this.walk(child, inner);
  }

  /* ---------- Module symbols ---------- */

  private moduleSymbols(): Map<string, PyModuleSymbol> {
    const symbols = new Map<string, PyModuleSymbol>();
    for (const [name, binding] of this.moduleScope.bindings) {
      switch (binding.kind) {
        case "def":
        case "class": {
          const id = this.idByDefNode.get(binding.nodeId)?.();
          symbols.set(name, id ? { kind: binding.kind === "def" ? "function" : "class", id } : { kind: "unknown" });
          break;
        }
        case "import":
          symbols.set(name, { kind: "import", module: binding.module, level: binding.level, name: binding.name });
          break;
        case "unknown":
          symbols.set(name, { kind: "unknown" });
          break;
        default:
          symbols.set(name, { kind: "value", ref: this.bindingRef(this.moduleScope, name, binding, 0) });
      }
    }
    return symbols;
  }
}
