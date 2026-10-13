import type { IRCallType, IRClass, IRFunction, IRMethod } from "@backlens/ir";

/**
 * Per-file facts collected in pass 1 (extract.ts) and linked across files in
 * pass 2 (resolve.ts). Names are as written in the file they come from; pass 2
 * resolves them through that file's module scope and imports.
 */

/** What the leftmost part of an expression refers to. */
export type PyBase =
  | { kind: "self"; classId: string } // an instance of the enclosing class (`self`)
  | { kind: "cls"; classId: string } // the enclosing class itself (`cls` in a classmethod)
  | { kind: "super"; classId: string } // `super()` inside a method of classId
  | { kind: "function"; id: string } // a nested `def` of an enclosing function
  | { kind: "class"; id: string } // a nested `class` of an enclosing function
  | { kind: "typed"; typeName: string } // annotated: `repo: Repo`, `-> Repo`
  | { kind: "import"; module: string; level: number; name: string | null } // an import inside a function
  | { kind: "module-name"; name: string } // a module-scope name of this file
  | { kind: "call"; call: PyCallShape; awaited: boolean } // the value a call returns
  | { kind: "builtin" } // a literal or builtin value (str, list, dict, ...)
  | { kind: "unknown" };

/** An expression: base, then attribute accesses. `opaque` when a subscript makes the type unknowable. */
export type PyValueRef = { base: PyBase; path: string[]; opaque: boolean };

/** A call as written. `method` null means the value itself is called: `f()`, `User()`. */
export type PyCallShape = {
  type: IRCallType;
  calleeName: string | null;
  receiver: string | null;
  method: string | null;
  framework: string | null;
  target: PyValueRef;
};

export type PyPendingCall = PyCallShape & { from: string; line: number };

/** A module-scope binding, as seen by other files. */
export type PyModuleSymbol =
  | { kind: "function"; id: string }
  | { kind: "class"; id: string }
  | { kind: "import"; module: string; level: number; name: string | null }
  | { kind: "value"; ref: PyValueRef }
  | { kind: "unknown" };

/** Return value of a function: `direct` when called, `awaited` after `await` (async functions). */
export type PyReturnInfo = { direct: PyValueRef | null; awaited: PyValueRef | null };

export type PyClassFacts = IRClass & {
  qualifiedName: string;
  /** Base classes as written, in order (multiple inheritance). */
  baseRefs: PyValueRef[];
  /** method name -> method ID */
  methodIds: Map<string, string>;
  /** nested class name -> class ID */
  nestedClasses: Map<string, string>;
  /** attribute name -> value: class-level annotations/assignments, `self.x = ...`, properties */
  fieldRefs: Map<string, PyValueRef>;
};

export type PyFileFacts = {
  file: string;
  absPath: string;
  functions: IRFunction[];
  classes: PyClassFacts[];
  methods: IRMethod[];
  calls: PyPendingCall[];
  symbols: Map<string, PyModuleSymbol>;
  /** `from x import *` */
  starImports: Array<{ module: string; level: number }>;
  /** function/method ID -> return value */
  returnTypes: Map<string, PyReturnInfo>;
};
