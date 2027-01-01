import type { IRCallType, IRClass, IRFunction, IRMethod } from "@backlens/ir";

/**
 * Per-file facts collected in pass 1 (extract.ts) and linked across files in
 * pass 2 (resolve.ts). Names in these structures are as written in the file
 * they come from; pass 2 resolves them through that file's imports.
 */

/** A module-scope binding, as seen from inside its own file. */
export type LocalSymbol =
  | { kind: "function"; id: string }
  | { kind: "class"; id: string }
  | { kind: "instance"; typeName: string } // value whose class/interface is known by name
  | { kind: "interface"; name: string }
  | { kind: "import"; source: string; importedName: string } // importedName: "*" namespace, "default" default
  | { kind: "alias"; localName: string } // `const a = b`
  | { kind: "object"; members: Map<string, LocalSymbol> }; // `const api = { load() {}, helper }`

export type ExportEntry =
  | { kind: "local"; localName: string }
  | { kind: "symbol"; symbol: LocalSymbol }
  | { kind: "reexport"; source: string; importedName: string };

/** What the leftmost part of a receiver expression refers to. */
export type ReceiverBase =
  | { kind: "this"; classId: string }
  | { kind: "super"; classId: string }
  | { kind: "typed"; typeName: string } // annotated, or constructed with `new`
  | { kind: "static"; typeName: string } // ClassName.method()
  | { kind: "import"; source: string; importedName: string }
  | { kind: "module-symbol"; name: string } // a module-scope value of this file, looked up in FileFacts.symbols
  | { kind: "global"; name: string } // no binding in scope
  /** The value returned by another call, e.g. `getRepo()` in `getRepo().find()`. */
  | { kind: "call"; call: CallShape; awaited: boolean }
  | { kind: "unknown" };

export type CallTarget =
  | { kind: "function"; id: string }
  | { kind: "import"; source: string; importedName: string }
  | { kind: "global"; name: string }
  /** Destructured from an unknown value (`const { helper } = makeHelpers()`): match by unique name. */
  | { kind: "by-name"; name: string }
  /** base.path[0].path[1]...method(). `opaque` when the chain passes through a computed property. */
  | { kind: "member"; base: ReceiverBase; path: string[]; opaque: boolean }
  | { kind: "super-constructor"; classId: string }
  | { kind: "unknown" };

/** A call as written: what is called and how. */
export type CallShape = {
  type: IRCallType;
  calleeName: string | null;
  receiver: string | null;
  method: string | null;
  framework: string | null;
  target: CallTarget;
};

export type PendingCall = CallShape & {
  from: string;
  line: number;
};

/**
 * Declared (or `return new X()`-inferred) return type of a function or method.
 * `awaited` is the type after `await`: T for Promise<T>, otherwise the same as `direct`.
 */
export type ReturnTypeInfo = { direct: string | null; awaited: string | null };

export type ClassFacts = IRClass & {
  superTypeName: string | null;
  implementsNames: string[];
  /** field name -> type name, from annotations, initializers, constructor assignments and getters */
  fieldTypes: Map<string, string>;
  /** method name -> method ID */
  methodIds: Map<string, string>;
};

export type FileFacts = {
  file: string;
  absPath: string;
  functions: IRFunction[];
  classes: ClassFacts[];
  methods: IRMethod[];
  calls: PendingCall[];
  /** function/method ID -> return type (type names as written in this file) */
  returnTypes: Map<string, ReturnTypeInfo>;
  symbols: Map<string, LocalSymbol>;
  exports: Map<string, ExportEntry>;
  /** Sources of `export * from "..."` */
  starExports: string[];
};
