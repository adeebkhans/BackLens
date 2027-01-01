import fs from "fs";
import path from "path";
import { parse, type ParserPlugin } from "@babel/parser";
import * as traverseModule from "@babel/traverse";
import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import type { IRFunction, IRMethod } from "@backlens/ir";
import type { CallShape, ClassFacts, ExportEntry, FileFacts, LocalSymbol, PendingCall, ReceiverBase, ReturnTypeInfo } from "./facts";
import { toProjectPath } from "../shared/projectFiles";
import { UNTYPED_FRAMEWORK, UNTYPED_FRAMEWORK_RECEIVERS, frameworkForModule } from "./knowledge";

// @babel/traverse is CommonJS with a default export; unwrap it under both CJS and ESM loaders.
const traverseExport = traverseModule as any;
const traverse: typeof traverseModule.default =
  typeof traverseExport.default === "function"
    ? traverseExport.default
    : typeof traverseExport.default?.default === "function"
      ? traverseExport.default.default
      : traverseExport;

/**
 * Pass 1: parse one file and collect its functions, classes, methods, module
 * symbols, exports and calls. Calls keep a structured description of their
 * target (see CallTarget) that pass 2 resolves across files.
 */
export function extractFile(absPath: string, rootBase: string): FileFacts {
  return new FileExtractor(absPath, rootBase).run();
}

/* ---------------------- AST helpers ---------------------- */

function parserPlugins(file: string): ParserPlugin[] {
  const ext = path.extname(file).toLowerCase();
  // JSX must stay off for .ts files, where `<T>value` is a type assertion.
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return ["typescript", "decorators-legacy"];
  if (ext === ".tsx") return ["typescript", "jsx", "decorators-legacy"];
  return ["jsx", "decorators-legacy"];
}

function positions(node: t.Node) {
  const loc = node.loc!;
  return {
    start: { line: loc.start.line, column: loc.start.column },
    end: { line: loc.end.line, column: loc.end.column },
  };
}

/** Name of a property / method key: `foo`, `"foo"`, `#foo`; null for computed keys. */
function keyName(key: t.Node, computed: boolean): string | null {
  if (t.isIdentifier(key)) return computed ? null : key.name;
  if (t.isStringLiteral(key)) return key.value;
  if (t.isNumericLiteral(key)) return String(key.value);
  if (t.isPrivateName(key)) return key.id.name;
  return null;
}

/**
 * Source-like text for identifier / this / member chains, e.g. `this.repo`.
 * With `allowCalls`, call results are kept with elided arguments: `res.status()`.
 */
function exprText(node: t.Node | null | undefined, allowCalls: boolean): string | null {
  if (!node) return null;
  if (t.isIdentifier(node)) return node.name;
  if (t.isThisExpression(node)) return "this";
  if (t.isSuper(node)) return "super";
  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const prop = keyName(node.property, node.computed);
    const obj = exprText(node.object, allowCalls);
    return prop !== null && obj !== null ? `${obj}.${prop}` : null;
  }
  if (allowCalls && (t.isCallExpression(node) || t.isOptionalCallExpression(node))) {
    const callee = exprText(node.callee, allowCalls);
    return callee !== null ? `${callee}()` : null;
  }
  if (allowCalls && t.isNewExpression(node) && t.isIdentifier(node.callee)) return `new ${node.callee.name}()`;
  if (t.isTSNonNullExpression(node) || t.isTSAsExpression(node) || t.isTSTypeAssertion(node) || t.isTSSatisfiesExpression(node)) {
    return exprText(node.expression, allowCalls);
  }
  return null;
}

/** Leftmost identifier of a member/call chain (`express` in `express.Router()`). */
function rootIdentifier(node: t.Node | null | undefined): string | null {
  while (node) {
    if (t.isIdentifier(node)) return node.name;
    if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) node = node.object;
    else if (t.isCallExpression(node) || t.isOptionalCallExpression(node) || t.isNewExpression(node)) node = node.callee;
    else return null;
  }
  return null;
}

/** Class/interface name from a type annotation: `Foo`, `Foo<T>`, `Foo | null`. */
function typeNameOf(annotation: t.Node | null | undefined): string | null {
  if (!annotation) return null;
  if (t.isTSTypeAnnotation(annotation)) return typeNameOf(annotation.typeAnnotation);
  if (t.isTSTypeReference(annotation)) return t.isIdentifier(annotation.typeName) ? annotation.typeName.name : null;
  if (t.isTSUnionType(annotation)) {
    const meaningful = annotation.types.filter((x) => !t.isTSNullKeyword(x) && !t.isTSUndefinedKeyword(x));
    return meaningful.length === 1 ? typeNameOf(meaningful[0]) : null;
  }
  return null;
}

/** `new Foo(...)` -> "Foo" */
function newExpressionClass(node: t.Node | null | undefined): string | null {
  return t.isNewExpression(node) && t.isIdentifier(node.callee) ? node.callee.name : null;
}

/** T in `Promise<T>` / `PromiseLike<T>` (ignoring `| null` and `| undefined`). */
function promisedTypeName(type: t.Node): string | null {
  if (t.isTSUnionType(type)) {
    const meaningful = type.types.filter((x) => !t.isTSNullKeyword(x) && !t.isTSUndefinedKeyword(x));
    return meaningful.length === 1 ? promisedTypeName(meaningful[0]) : null;
  }
  if (!t.isTSTypeReference(type) || !t.isIdentifier(type.typeName)) return null;
  if (type.typeName.name !== "Promise" && type.typeName.name !== "PromiseLike") return null;
  const params = (type as any).typeParameters?.params ?? (type as any).typeArguments?.params;
  return params?.[0] ? typeNameOf(params[0]) : null;
}

/** `X` when every `return` of the function itself is `new X(...)` (or the arrow body is). */
function constructedReturnType(fn: t.Function): string | null {
  if (!t.isBlockStatement(fn.body)) return newExpressionClass(fn.body);
  const returned: Array<t.Node | null | undefined> = [];
  const visit = (node: t.Node) => {
    if (t.isFunction(node) || t.isClass(node)) return; // their returns belong to them
    if (t.isReturnStatement(node)) returned.push(node.argument);
    for (const key of t.VISITOR_KEYS[node.type] ?? []) {
      const child = (node as any)[key];
      if (Array.isArray(child)) for (const c of child) c && visit(c);
      else if (child && typeof child.type === "string") visit(child);
    }
  };
  for (const stmt of fn.body.body) visit(stmt);
  const names = new Set(returned.map((arg) => newExpressionClass(arg)));
  return names.size === 1 && !names.has(null) ? [...names][0] : null;
}

/** Declared return type of a function, or the class every `return new X()` builds. */
function returnTypeOf(fn: t.Function): ReturnTypeInfo | null {
  const annotation = fn.returnType;
  if (t.isTSTypeAnnotation(annotation)) {
    const direct = typeNameOf(annotation);
    const awaited = promisedTypeName(annotation.typeAnnotation) ?? direct;
    return direct || awaited ? { direct, awaited } : null;
  }
  const constructed = constructedReturnType(fn);
  return constructed ? { direct: fn.async ? "Promise" : constructed, awaited: constructed } : null;
}

const MAX_CALL_DEPTH = 6;

function emptyShape(): CallShape {
  return { type: "call", calleeName: null, receiver: null, method: null, framework: null, target: { kind: "unknown" } };
}

/** `require("x")`, `require("x").y` and `const { y } = require("x")` -> import facts for `localName`. */
function requireTarget(decl: t.VariableDeclarator, localName: string): { source: string; importedName: string } | null {
  let init: t.Node | null | undefined = decl.init;
  let member: string | null = null;
  if (t.isMemberExpression(init)) {
    member = keyName(init.property, init.computed);
    init = init.object;
  }
  if (!t.isCallExpression(init) || !t.isIdentifier(init.callee, { name: "require" })) return null;
  const arg = init.arguments[0];
  if (!t.isStringLiteral(arg)) return null;
  if (t.isIdentifier(decl.id)) return { source: arg.value, importedName: member ?? "default" };
  if (t.isObjectPattern(decl.id) && member === null) {
    for (const prop of decl.id.properties) {
      if (t.isObjectProperty(prop) && t.isIdentifier(prop.value, { name: localName })) {
        const key = keyName(prop.key, prop.computed);
        if (key) return { source: arg.value, importedName: key };
      }
    }
  }
  return null;
}

function exportedName(node: t.Identifier | t.StringLiteral): string {
  return t.isIdentifier(node) ? node.name : node.value;
}

/** What a binding in scope is known to hold. */
type BindingInfo =
  | { kind: "none" } // not declared anywhere in scope: a global
  | { kind: "import"; source: string; importedName: string }
  | { kind: "typed"; typeName: string }
  | { kind: "class"; typeName: string }
  | { kind: "function"; node: t.Node }
  | { kind: "value"; init: t.Node | null };

function describeBinding(binding: Binding | undefined): BindingInfo {
  if (!binding) return { kind: "none" };
  const node = binding.path.node;

  if (t.isImportSpecifier(node) || t.isImportDefaultSpecifier(node) || t.isImportNamespaceSpecifier(node)) {
    const decl = binding.path.parent as t.ImportDeclaration;
    const importedName = t.isImportDefaultSpecifier(node)
      ? "default"
      : t.isImportNamespaceSpecifier(node)
        ? "*"
        : exportedName(node.imported);
    return { kind: "import", source: decl.source.value, importedName };
  }
  if (t.isFunctionDeclaration(node)) return { kind: "function", node };
  if (t.isClassDeclaration(node)) return { kind: "class", typeName: binding.identifier.name };
  if (t.isVariableDeclarator(node)) {
    const required = requireTarget(node, binding.identifier.name);
    if (required) return { kind: "import", ...required };
    const typeName = (t.isIdentifier(node.id) ? typeNameOf(node.id.typeAnnotation) : null) ?? newExpressionClass(node.init);
    if (typeName) return { kind: "typed", typeName };
    if (t.isArrowFunctionExpression(node.init) || t.isFunctionExpression(node.init)) return { kind: "function", node: node.init };
    if (t.isClassExpression(node.init)) return { kind: "class", typeName: binding.identifier.name };
    return { kind: "value", init: node.init ?? null };
  }
  if (binding.kind === "param") {
    const param = t.isTSParameterProperty(node) ? node.parameter : node;
    const ident = t.isAssignmentPattern(param) ? param.left : param;
    const typeName = t.isIdentifier(ident) ? typeNameOf(ident.typeAnnotation) : null;
    if (typeName) return { kind: "typed", typeName };
  }
  return { kind: "value", init: null };
}

/** Framework a binding belongs to: imported from it, typed with one of its types, or created by it. */
function frameworkOfBinding(binding: Binding | undefined, info: BindingInfo): string | null {
  if (info.kind === "import") return frameworkForModule(info.source);
  if (!binding) return null;
  const scope = binding.path.scope;
  let originName: string | null = null;
  if (info.kind === "typed") originName = info.typeName; // req: Request (from "express")
  else if (info.kind === "value" && (t.isCallExpression(info.init) || t.isNewExpression(info.init))) {
    originName = rootIdentifier(info.init.callee); // const app = express()
  }
  if (!originName) return null;
  const origin = describeBinding(scope.getBinding(originName));
  return origin.kind === "import" ? frameworkForModule(origin.source) : null;
}

/* ---------------------- Extractor ---------------------- */

type FunctionInfo = { id: string; name: string | null; qualifiedName: string; node: t.Node; emitted: boolean };

class FileExtractor {
  private readonly file: string;
  private readonly functions: IRFunction[] = [];
  private readonly classes: ClassFacts[] = [];
  private readonly methods: IRMethod[] = [];
  private readonly calls: PendingCall[] = [];

  private readonly functionInfo = new Map<t.Node, FunctionInfo>();
  /** Class members and their function values -> method ID */
  private readonly methodIdByNode = new Map<t.Node, string>();
  private readonly classByNode = new Map<t.Node, ClassFacts>();
  /** Function / method / class node -> qualified name used to build nested IDs */
  private readonly qualifiedByNode = new Map<t.Node, string>();
  private readonly usedIds = new Set<string>();
  /** Calls to functions in this file, linked once every function has an ID. */
  private readonly localCallTargets: Array<{ shape: CallShape; fnNode: t.Node }> = [];
  /** Function/method ID -> declared or inferred return type */
  private readonly returnTypes = new Map<string, ReturnTypeInfo>();

  constructor(private readonly absPath: string, rootBase: string) {
    this.file = toProjectPath(absPath, rootBase);
  }

  run(): FileFacts {
    const code = fs.readFileSync(this.absPath, "utf8");
    const ast = parse(code, {
      sourceType: "unambiguous",
      plugins: parserPlugins(this.absPath),
      errorRecovery: true,
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      allowImportExportEverywhere: true,
    });

    const visitor: Record<string, unknown> = {
      Class: { enter: (p: NodePath<t.Class>) => this.enterClass(p) },
      Function: { enter: (p: NodePath<t.Function>) => this.enterFunction(p) },
      "CallExpression|OptionalCallExpression": (p: NodePath<t.CallExpression | t.OptionalCallExpression>) => this.visitCall(p),
    };
    traverse(ast as any, visitor as any);

    for (const { shape, fnNode } of this.localCallTargets) {
      const id = this.idOfFunctionNode(fnNode);
      shape.target = id ? { kind: "function", id } : { kind: "unknown" };
    }

    const { symbols, exports, starExports } = this.collectModuleSymbols(ast.program);
    return {
      file: this.file,
      absPath: this.absPath,
      functions: this.functions,
      classes: this.classes,
      methods: this.methods,
      calls: this.calls,
      returnTypes: this.returnTypes,
      symbols,
      exports,
      starExports,
    };
  }

  /* ---------- IDs ---------- */

  private uniqueId(base: string): string {
    let id = base;
    for (let n = 2; this.usedIds.has(id); n++) id = `${base}#${n}`;
    this.usedIds.add(id);
    return id;
  }

  private enclosingQualifiedName(path: NodePath): string {
    for (let p = path.parentPath; p; p = p.parentPath) {
      const name = this.qualifiedByNode.get(p.node);
      if (name !== undefined) return name;
    }
    return "";
  }

  private emitFunction(info: FunctionInfo): string {
    if (!info.emitted) {
      info.emitted = true;
      this.functions.push({ id: info.id, name: info.name, qualifiedName: info.qualifiedName, file: this.file, ...positions(info.node) });
    }
    return info.id;
  }

  private idOfFunctionNode(node: t.Node): string | null {
    const methodId = this.methodIdByNode.get(node);
    if (methodId) return methodId;
    const info = this.functionInfo.get(node);
    return info ? this.emitFunction(info) : null;
  }

  /* ---------- Classes ---------- */

  private enterClass(path: NodePath<t.Class>) {
    const node = path.node;
    const holder = path.parentPath;
    const name =
      node.id?.name ?? (holder?.isVariableDeclarator() && t.isIdentifier(holder.node.id) ? holder.node.id.name : "AnonymousClass");

    const cls: ClassFacts = {
      id: this.uniqueId(`class:${this.file}:${name}`),
      name,
      file: this.file,
      ...positions(node),
      superTypeName: t.isIdentifier(node.superClass) ? node.superClass.name : null,
      implementsNames: (node.implements ?? []).flatMap((impl) =>
        t.isTSExpressionWithTypeArguments(impl) && t.isIdentifier(impl.expression) ? [impl.expression.name] : []
      ),
      fieldTypes: new Map(),
      methodIds: new Map(),
    };
    this.classes.push(cls);
    this.classByNode.set(node, cls);
    this.qualifiedByNode.set(node, name);

    for (const member of node.body.body) {
      if (t.isClassMethod(member) || t.isClassPrivateMethod(member)) {
        const methodName = keyName(member.key, t.isClassMethod(member) && member.computed);
        if (methodName !== null) this.addMethod(cls, member, methodName, member);
        if (t.isClassMethod(member) && member.kind === "constructor") this.collectConstructorFieldTypes(cls, member);
        // Getters read like fields: `get repo(): Repo` types `this.repo`
        if (methodName !== null && member.kind === "get" && !cls.fieldTypes.has(methodName)) {
          const getterType = returnTypeOf(member)?.direct;
          if (getterType) cls.fieldTypes.set(methodName, getterType);
        }
      } else if (t.isClassProperty(member) || t.isClassPrivateProperty(member)) {
        const fieldName = keyName(member.key, t.isClassProperty(member) && member.computed);
        if (fieldName === null) continue;
        const value = member.value;
        if (t.isArrowFunctionExpression(value) || t.isFunctionExpression(value)) {
          // Class-field handlers: `handle = async () => {}`
          this.addMethod(cls, member, fieldName, value);
        } else {
          const typeName = typeNameOf(member.typeAnnotation) ?? newExpressionClass(value);
          if (typeName) cls.fieldTypes.set(fieldName, typeName);
        }
      }
    }
  }

  private addMethod(cls: ClassFacts, member: t.Node, methodName: string, fnNode: t.Node) {
    let id = cls.methodIds.get(methodName);
    if (!id) {
      // Accessor pairs (get/set) and overload-like duplicates share one method node.
      id = `${cls.id}.${methodName}`;
      cls.methodIds.set(methodName, id);
      this.methods.push({ id, name: methodName, className: cls.name, classId: cls.id, file: this.file, ...positions(member) });
    }
    const qualified = `${cls.name}.${methodName}`;
    for (const n of [member, fnNode]) {
      this.methodIdByNode.set(n, id);
      this.qualifiedByNode.set(n, qualified);
    }
    const returnType = t.isFunction(fnNode) ? returnTypeOf(fnNode) : null;
    if (returnType && !this.returnTypes.has(id)) this.returnTypes.set(id, returnType);
  }

  /** Field types from `constructor(private repo: Repo)` and `this.x = new X()` / `this.x = typedParam`. */
  private collectConstructorFieldTypes(cls: ClassFacts, ctor: t.ClassMethod) {
    const paramTypes = new Map<string, string>();
    for (const param of ctor.params) {
      const isProperty = t.isTSParameterProperty(param);
      const inner = isProperty ? param.parameter : param;
      const ident = t.isAssignmentPattern(inner) ? inner.left : inner;
      if (!t.isIdentifier(ident)) continue;
      const typeName = typeNameOf(ident.typeAnnotation) ?? (t.isAssignmentPattern(inner) ? newExpressionClass(inner.right) : null);
      if (!typeName) continue;
      if (isProperty) cls.fieldTypes.set(ident.name, typeName);
      else paramTypes.set(ident.name, typeName);
    }

    for (const stmt of ctor.body.body) {
      if (!t.isExpressionStatement(stmt) || !t.isAssignmentExpression(stmt.expression)) continue;
      const { left, right } = stmt.expression;
      if (!t.isMemberExpression(left) || !t.isThisExpression(left.object)) continue;
      const field = keyName(left.property, left.computed);
      if (field === null || cls.fieldTypes.has(field)) continue;
      const typeName = newExpressionClass(right) ?? (t.isIdentifier(right) ? paramTypes.get(right.name) ?? null : null);
      if (typeName) cls.fieldTypes.set(field, typeName);
    }
  }

  /** Class that `this` refers to at `path`, looking through arrow functions. */
  private classIdForThis(path: NodePath): string | null {
    for (let p = path.parentPath; p; p = p.parentPath) {
      if (p.isArrowFunctionExpression()) continue;
      if (p.isClassMethod() || p.isClassPrivateMethod() || p.isClassProperty() || p.isClassPrivateProperty() || p.isStaticBlock()) {
        const classNode = p.parentPath?.parentPath?.node; // member -> ClassBody -> Class
        return (classNode && this.classByNode.get(classNode)?.id) ?? null;
      }
      if (p.isFunction() || p.isClass() || p.isProgram()) return null;
    }
    return null;
  }

  /* ---------- Functions ---------- */

  private enterFunction(path: NodePath<t.Function>) {
    const node = path.node;
    if (this.methodIdByNode.has(node)) return; // already recorded as a class method

    const name = functionName(path);
    const scope = this.enclosingQualifiedName(path);
    const segment = functionSegment(path, name);
    const prefix = `fn:${this.file}:`;
    const id = this.uniqueId(prefix + (scope ? `${scope}.${segment}` : segment));
    const info: FunctionInfo = { id, name, qualifiedName: id.slice(prefix.length), node, emitted: false };
    this.functionInfo.set(node, info);
    this.qualifiedByNode.set(node, info.qualifiedName);
    const returnType = returnTypeOf(node);
    if (returnType) this.returnTypes.set(id, returnType);

    // Named functions are always nodes; anonymous ones only once they make a call
    // (or are a default export), which keeps trivial callbacks out of the graph.
    if (name !== null || path.parentPath?.isExportDefaultDeclaration()) this.emitFunction(info);
  }

  /** Caller ID for a call at `path`: enclosing method/function, class body, or file top level. */
  private callerOf(path: NodePath): string {
    for (let p = path.parentPath; p; p = p.parentPath) {
      const methodId = this.methodIdByNode.get(p.node);
      if (methodId) return methodId;
      const info = this.functionInfo.get(p.node);
      if (info) return this.emitFunction(info);
      const cls = this.classByNode.get(p.node);
      if (cls) return cls.id;
    }
    return `${this.file}:TOPLEVEL`;
  }

  /* ---------- Calls ---------- */

  private visitCall(path: NodePath<t.CallExpression | t.OptionalCallExpression>) {
    const call: PendingCall = { from: this.callerOf(path), line: path.node.loc?.start.line ?? 0, ...emptyShape() };
    this.analyzeCall(path, 0, call);
    this.calls.push(call);
  }

  /**
   * Describes what a call invokes. Fills `shape` in place: same-file targets are linked
   * after the traversal, so the object must stay the one stored in the facts.
   */
  private analyzeCall(path: NodePath<t.CallExpression | t.OptionalCallExpression>, depth: number, shape: CallShape = emptyShape()) {
    const callee = path.node.callee;

    if (t.isIdentifier(callee)) {
      const binding = path.scope.getBinding(callee.name);
      const info = describeBinding(binding);
      shape.calleeName = callee.name;
      shape.framework = frameworkOfBinding(binding, info);
      if (info.kind === "none") shape.target = { kind: "global", name: callee.name };
      else if (info.kind === "import") shape.target = { kind: "import", source: info.source, importedName: info.importedName };
      else if (info.kind === "function") this.localCallTargets.push({ shape, fnNode: info.node });
      else if (binding?.path.isVariableDeclarator() && t.isObjectPattern(binding.path.node.id)) {
        shape.target = { kind: "by-name", name: callee.name };
      }
    } else if (t.isSuper(callee)) {
      const classId = this.classIdForThis(path);
      shape.calleeName = "super";
      if (classId) shape.target = { kind: "super-constructor", classId };
    } else if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) {
      const method = keyName(callee.property, callee.computed);
      shape.type = "method_call";
      shape.calleeName = method;
      shape.method = method;
      shape.receiver = exprText(callee.object, true);
      const receiver = this.analyzeReceiver(path.get("callee.object") as NodePath, depth);
      shape.framework = receiver.framework;
      shape.target = { kind: "member", base: receiver.base, path: receiver.path, opaque: receiver.opaque };

      // `this.other()` inside an object literal's method refers to a sibling member.
      const sibling = t.isThisExpression(callee.object) && method !== null && receiver.base.kind === "unknown"
        ? objectMemberForThis(path, method)
        : null;
      if (sibling) this.localCallTargets.push({ shape, fnNode: sibling });
    }
    return shape;
  }

  /** Breaks a receiver expression into its base and the property path after it. */
  private analyzeReceiver(start: NodePath, depth: number) {
    const segments: string[] = [];
    let opaque = false;
    let awaited = false;
    let base: ReceiverBase = { kind: "unknown" };
    let framework: string | null = null;
    const result = () => ({ base, path: segments, opaque, framework });

    let p: NodePath = start;
    for (;;) {
      const node = p.node;
      if (t.isTSNonNullExpression(node) || t.isTSSatisfiesExpression(node)) {
        p = p.get("expression") as NodePath;
      } else if (t.isTSAsExpression(node) || t.isTSTypeAssertion(node)) {
        const typeName = typeNameOf(node.typeAnnotation);
        if (typeName) {
          base = { kind: "typed", typeName }; // (value as UserService).save()
          return result();
        }
        p = p.get("expression") as NodePath;
      } else if (t.isAwaitExpression(node)) {
        awaited = true; // (await loadRepo()).find()
        p = p.get("argument") as NodePath;
      } else if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
        const prop = keyName(node.property, node.computed);
        if (prop === null) opaque = true;
        else segments.unshift(prop);
        awaited = false; // an await outside a property access doesn't apply to the call below it
        p = p.get("object") as NodePath;
      } else {
        break;
      }
    }

    const node = p.node;
    if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
      // getRepo().find(): typed by getRepo's return type in pass 2
      if (depth < MAX_CALL_DEPTH) {
        const inner = this.analyzeCall(p as NodePath<t.CallExpression>, depth + 1);
        base = { kind: "call", call: inner, awaited };
        framework = inner.framework;
      }
    } else if (t.isThisExpression(node)) {
      const classId = this.classIdForThis(p);
      if (classId) base = { kind: "this", classId };
    } else if (t.isSuper(node)) {
      const classId = this.classIdForThis(p);
      if (classId) base = { kind: "super", classId };
    } else if (t.isNewExpression(node) && t.isIdentifier(node.callee)) {
      base = { kind: "typed", typeName: node.callee.name }; // new Foo().bar()
    } else if (t.isIdentifier(node)) {
      const binding = p.scope.getBinding(node.name);
      const info = describeBinding(binding);
      if (info.kind === "none") base = { kind: "global", name: node.name };
      else if (info.kind === "import") base = { kind: "import", source: info.source, importedName: info.importedName };
      else if (info.kind === "typed") base = { kind: "typed", typeName: info.typeName };
      else if (info.kind === "class") base = { kind: "static", typeName: info.typeName };
      else if (info.kind === "value" && binding) {
        const fromCall = this.callResultOf(binding, depth);
        if (fromCall) base = fromCall; // const repo = getRepo()  /  const app = express()
        else if (binding.scope.path.isProgram()) base = { kind: "module-symbol", name: node.name }; // `const api = { ... }`
      }

      framework = frameworkOfBinding(binding, info) ?? (base.kind === "call" ? base.call.framework : null);
      const classKnown = base.kind === "typed" || base.kind === "static";
      if (!framework && !classKnown && UNTYPED_FRAMEWORK_RECEIVERS.has(node.name)) framework = UNTYPED_FRAMEWORK;
    }

    return result();
  }

  /** For `const x = f()` or `const x = await f()`: the call that produced the value. */
  private callResultOf(binding: Binding, depth: number): ReceiverBase | null {
    if (depth >= MAX_CALL_DEPTH || !binding.path.isVariableDeclarator() || !t.isIdentifier(binding.path.node.id)) return null;
    let init = binding.path.get("init") as NodePath;
    let awaited = false;
    if (init.isAwaitExpression()) {
      awaited = true;
      init = init.get("argument") as NodePath;
    }
    if (!init.isCallExpression() && !init.isOptionalCallExpression()) return null;
    return { kind: "call", call: this.analyzeCall(init as NodePath<t.CallExpression>, depth + 1), awaited };
  }

  /* ---------- Module symbols & exports ---------- */

  private collectModuleSymbols(program: t.Program) {
    const symbols = new Map<string, LocalSymbol>();
    const exports = new Map<string, ExportEntry>();
    const starExports: string[] = [];

    const exportLocals = (names: string[], as: "named" | "default") => {
      if (as === "named") for (const n of names) exports.set(n, { kind: "local", localName: n });
      else if (names.length > 0) exports.set("default", { kind: "local", localName: names[0] });
    };

    for (const stmt of program.body) {
      if (t.isImportDeclaration(stmt)) {
        for (const spec of stmt.specifiers) {
          const importedName = t.isImportDefaultSpecifier(spec)
            ? "default"
            : t.isImportNamespaceSpecifier(spec)
              ? "*"
              : exportedName(spec.imported);
          symbols.set(spec.local.name, { kind: "import", source: stmt.source.value, importedName });
        }
      } else if (t.isExportNamedDeclaration(stmt)) {
        if (stmt.declaration) {
          exportLocals(this.declare(stmt.declaration, symbols), "named");
          continue;
        }
        const source = stmt.source?.value ?? null;
        for (const spec of stmt.specifiers) {
          if (t.isExportSpecifier(spec)) {
            const name = exportedName(spec.exported);
            exports.set(
              name,
              source ? { kind: "reexport", source, importedName: spec.local.name } : { kind: "local", localName: spec.local.name }
            );
          } else if (t.isExportNamespaceSpecifier(spec) && source) {
            exports.set(exportedName(spec.exported), { kind: "reexport", source, importedName: "*" });
          } else if (t.isExportDefaultSpecifier(spec) && source) {
            exports.set(spec.exported.name, { kind: "reexport", source, importedName: "default" });
          }
        }
      } else if (t.isExportDefaultDeclaration(stmt)) {
        const decl = stmt.declaration;
        if ((t.isFunctionDeclaration(decl) || t.isClassDeclaration(decl)) && decl.id) {
          exportLocals(this.declare(decl, symbols), "default");
        } else {
          const symbol = this.symbolForExpression(decl);
          if (symbol) exports.set("default", { kind: "symbol", symbol });
          if (t.isObjectExpression(decl)) this.exportObjectMembers(decl, exports);
        }
      } else if (t.isExportAllDeclaration(stmt)) {
        starExports.push(stmt.source.value);
      } else if (t.isTSExportAssignment(stmt)) {
        const symbol = this.symbolForExpression(stmt.expression);
        if (symbol) exports.set("default", { kind: "symbol", symbol });
      } else if (t.isExpressionStatement(stmt) && t.isAssignmentExpression(stmt.expression)) {
        this.collectCommonJsExport(stmt.expression, exports);
      } else {
        this.declare(stmt, symbols);
      }
    }
    return { symbols, exports, starExports };
  }

  /** Registers module-scope declarations in `symbols`; returns the declared names. */
  private declare(stmt: t.Node, symbols: Map<string, LocalSymbol>): string[] {
    if (t.isFunctionDeclaration(stmt) && stmt.id) {
      const id = this.idOfFunctionNode(stmt);
      if (id) symbols.set(stmt.id.name, { kind: "function", id });
      return [stmt.id.name];
    }
    if (t.isClassDeclaration(stmt) && stmt.id) {
      const cls = this.classByNode.get(stmt);
      if (cls) symbols.set(stmt.id.name, { kind: "class", id: cls.id });
      return [stmt.id.name];
    }
    if (t.isTSInterfaceDeclaration(stmt)) {
      symbols.set(stmt.id.name, { kind: "interface", name: stmt.id.name });
      return [stmt.id.name];
    }
    if (t.isTSTypeAliasDeclaration(stmt)) {
      // `type A = B` aliases another type; any other alias (e.g. an object type) can be
      // implemented by classes just like an interface.
      const aliased = t.isTSTypeReference(stmt.typeAnnotation) && t.isIdentifier(stmt.typeAnnotation.typeName)
        ? stmt.typeAnnotation.typeName.name
        : null;
      symbols.set(stmt.id.name, aliased ? { kind: "alias", localName: aliased } : { kind: "interface", name: stmt.id.name });
      return [stmt.id.name];
    }
    if (t.isVariableDeclaration(stmt)) {
      const names: string[] = [];
      for (const decl of stmt.declarations) {
        if (t.isIdentifier(decl.id)) {
          const symbol = this.symbolForDeclarator(decl, decl.id);
          if (symbol) symbols.set(decl.id.name, symbol);
          names.push(decl.id.name);
        } else if (t.isObjectPattern(decl.id)) {
          for (const prop of decl.id.properties) {
            if (!t.isObjectProperty(prop) || !t.isIdentifier(prop.value)) continue;
            const required = requireTarget(decl, prop.value.name);
            if (required) symbols.set(prop.value.name, { kind: "import", ...required });
            names.push(prop.value.name);
          }
        }
      }
      return names;
    }
    return [];
  }

  private symbolForDeclarator(decl: t.VariableDeclarator, id: t.Identifier): LocalSymbol | null {
    const required = requireTarget(decl, id.name);
    if (required) return { kind: "import", ...required };
    const init = decl.init;
    if (t.isArrowFunctionExpression(init) || t.isFunctionExpression(init) || t.isClassExpression(init) || t.isObjectExpression(init)) {
      return this.symbolForExpression(init);
    }
    const typeName = typeNameOf(id.typeAnnotation) ?? newExpressionClass(init);
    if (typeName) return { kind: "instance", typeName };
    if (t.isIdentifier(init)) return { kind: "alias", localName: init.name };
    return null;
  }

  private symbolForExpression(expr: t.Node): LocalSymbol | null {
    if (t.isIdentifier(expr)) return { kind: "alias", localName: expr.name };
    if (t.isFunctionDeclaration(expr) || t.isFunctionExpression(expr) || t.isArrowFunctionExpression(expr)) {
      const id = this.idOfFunctionNode(expr);
      return id ? { kind: "function", id } : null;
    }
    if (t.isClassDeclaration(expr) || t.isClassExpression(expr)) {
      const cls = this.classByNode.get(expr);
      return cls ? { kind: "class", id: cls.id } : null;
    }
    if (t.isObjectExpression(expr)) {
      const members = new Map<string, LocalSymbol>();
      for (const prop of expr.properties) {
        if (t.isSpreadElement(prop)) continue;
        const name = keyName(prop.key, prop.computed);
        const symbol = name === null ? null : this.symbolForExpression(t.isObjectMethod(prop) ? prop : prop.value);
        if (symbol) members.set(name!, symbol);
      }
      return { kind: "object", members };
    }
    const typeName = newExpressionClass(expr);
    return typeName ? { kind: "instance", typeName } : null;
  }

  /** `export default { a, b }` / `module.exports = { a, b }`: each member is also importable by name. */
  private exportObjectMembers(obj: t.ObjectExpression, exports: Map<string, ExportEntry>) {
    for (const prop of obj.properties) {
      if (t.isSpreadElement(prop)) continue;
      const name = keyName(prop.key, prop.computed);
      if (name === null || exports.has(name)) continue;
      const symbol = t.isObjectMethod(prop) ? this.symbolForExpression(prop) : this.symbolForExpression(prop.value);
      if (symbol) exports.set(name, { kind: "symbol", symbol });
    }
  }

  /** `module.exports = ...`, `module.exports.x = ...`, `exports.x = ...` */
  private collectCommonJsExport(assign: t.AssignmentExpression, exports: Map<string, ExportEntry>) {
    const target = exprText(assign.left, false);
    if (!target) return;
    const parts = target.split(".");
    if (target === "module.exports") {
      const symbol = this.symbolForExpression(assign.right);
      if (symbol) exports.set("default", { kind: "symbol", symbol });
      if (t.isObjectExpression(assign.right)) this.exportObjectMembers(assign.right, exports);
    } else if ((parts.length === 3 && target.startsWith("module.exports.")) || (parts.length === 2 && parts[0] === "exports")) {
      const symbol = this.symbolForExpression(assign.right);
      if (symbol) exports.set(parts[parts.length - 1], { kind: "symbol", symbol });
    }
  }
}

/** For `this.name()` inside a method of an object literal, the sibling member's function node. */
function objectMemberForThis(path: NodePath, name: string): t.Node | null {
  for (let p = path.parentPath; p; p = p.parentPath) {
    if (p.isArrowFunctionExpression()) continue;
    if (!p.isFunction()) {
      if (p.isClass() || p.isProgram()) return null;
      continue;
    }
    const objectPath = p.isObjectMethod() ? p.parentPath : p.parentPath?.isObjectProperty() && p.key === "value" ? p.parentPath.parentPath : null;
    if (!objectPath?.isObjectExpression()) return null;
    for (const prop of objectPath.node.properties) {
      if (t.isSpreadElement(prop) || keyName(prop.key, prop.computed) !== name) continue;
      if (t.isObjectMethod(prop)) return prop;
      if (t.isFunctionExpression(prop.value) || t.isArrowFunctionExpression(prop.value)) return prop.value;
    }
    return null;
  }
  return null;
}

/* ---------------------- Function naming ---------------------- */

/** Declared or contextual name of a function; null when it is anonymous. */
function functionName(path: NodePath<t.Function>): string | null {
  const node = path.node;
  const parent = path.parentPath;
  if (t.isFunctionDeclaration(node)) return node.id?.name ?? (parent?.isExportDefaultDeclaration() ? "default" : null);
  if (t.isObjectMethod(node)) return keyName(node.key, node.computed);
  if (t.isClassMethod(node)) return keyName(node.key, node.computed);
  if (t.isClassPrivateMethod(node)) return keyName(node.key, false);
  if (parent?.isVariableDeclarator() && t.isIdentifier(parent.node.id)) return parent.node.id.name;
  if (parent?.isObjectProperty() && path.key === "value") return keyName(parent.node.key, parent.node.computed);
  if (parent?.isAssignmentExpression() && path.key === "right") {
    const left = parent.node.left;
    if (t.isIdentifier(left)) return left.name;
    if (t.isMemberExpression(left)) return keyName(left.property, left.computed);
  }
  if (t.isFunctionExpression(node) && node.id) return node.id.name;
  return null;
}

/** The last segment of a function's qualified name (its ID inside the file). */
function functionSegment(path: NodePath<t.Function>, name: string | null): string {
  const parent = path.parentPath;
  if (name !== null) {
    // Object members are qualified by the variable holding the object: `api.fetch`.
    const objectExpr = t.isObjectMethod(path.node) ? parent : parent?.isObjectProperty() ? parent.parentPath : null;
    const holder = objectExpr?.parentPath;
    if (holder?.isVariableDeclarator() && t.isIdentifier(holder.node.id)) return `${holder.node.id.name}.${name}`;
    // Assigned members keep their target: `exports.handler`, `Foo.prototype.bar`.
    if (parent?.isAssignmentExpression() && path.key === "right" && t.isMemberExpression(parent.node.left)) {
      return exprText(parent.node.left, false) ?? name;
    }
    return name;
  }
  if ((parent?.isCallExpression() || parent?.isOptionalCallExpression() || parent?.isNewExpression()) && path.listKey === "arguments") {
    const callee = parent.node.callee;
    const label =
      exprText(callee, false) ?? (t.isMemberExpression(callee) ? keyName(callee.property, callee.computed) : null) ?? "anonymous";
    return `<callback:${label}>`;
  }
  if (parent?.isExportDefaultDeclaration()) return "default";
  return "<anonymous>";
}
