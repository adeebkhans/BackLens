/**
 * BackLens IR (Intermediate Representation).
 *
 * The IR is the contract between language analyzers (the adapters in
 * packages/parser) and the graph store. An analyzer reads a
 * project and emits one IR document; the graph store turns it into nodes and
 * edges without knowing anything about the source language.
 *
 * Conventions:
 * - `file` values are project-relative paths with forward slashes.
 * - IDs are stable across edits that don't rename or move a symbol:
 *     function  fn:<file>:<qualifiedName>        e.g. fn:src/app.ts:createApp
 *     class     class:<file>:<ClassName>          e.g. class:src/user.ts:UserService
 *     method    class:<file>:<ClassName>.<name>   e.g. class:src/user.ts:UserService.create
 *   A `#<n>` suffix disambiguates duplicates inside one file.
 *   Names of nested symbols are joined with dots: outer.inner, User.Meta.save
 * - A call made outside any function uses `<file>:TOPLEVEL` as its `from`.
 * - Unresolved and external call targets use a placeholder `to`:
 *     placeholder::<file>::<calleeName>::<line>
 *
 * ids.ts builds and parses these IDs; validate.ts checks a document against the contract.
 */

export * from "./ids";
export { validateIR } from "./validate";

/** Bumped whenever the IR shape or its semantics change. */
export const IR_VERSION = 2;

export type SourcePosition = { line: number; column: number };

export type IRFunction = {
  id: string;
  /** Declared name; null for anonymous functions. */
  name: string | null;
  /** Name path inside the file, e.g. "UserController.list.<callback:items.map>". */
  qualifiedName?: string;
  file: string;
  start: SourcePosition;
  end: SourcePosition;
};

export type IRClass = {
  id: string;
  name: string;
  file: string;
  start: SourcePosition;
  end: SourcePosition;
  /** ID of the resolved superclass, when it is a class in the project. */
  extends?: string | null;
};

export type IRMethod = {
  id: string;
  name: string;
  className: string;
  classId: string;
  file: string;
  start: SourcePosition;
  end: SourcePosition;
};

export type IRCallType = "call" | "method_call";

export type IRCall = {
  /** Caller: a function/method/class ID, or `<file>:TOPLEVEL`. */
  from: string;
  /** Resolved target ID, or a placeholder when unresolved or external. */
  to: string;
  /** "call" for plain calls like foo(), "method_call" for receiver.method(). */
  type?: IRCallType;
  calleeName?: string | null;
  /** Receiver expression as written, e.g. "this.repo" or "res.status()". */
  receiver?: string | null;
  method?: string | null;
  resolved?: boolean;
  external?: boolean;
  /** Package the call goes into when external (e.g. "jsonwebtoken", "builtin"). */
  moduleName?: string | null;
  /** Framework the call belongs to (e.g. "express"), as decided by the analyzer. */
  framework?: string | null;
  /** 1-based line of the call site. */
  line?: number;
};

export type IR = {
  /** IR_VERSION of the analyzer that produced this document (absent in v1 documents). */
  version?: number;
  /**
   * Source language the analyzer handled, e.g. "javascript" (covers TypeScript).
   * Documents merged from several adapters join their languages with "+".
   */
  language?: string;
  functions: IRFunction[];
  classes?: IRClass[];
  methods?: IRMethod[];
  calls: IRCall[];
  files: string[];
  /** Absolute path of the analyzed project root (for rehydrating relative paths). */
  sourceRoot?: string;
  /** Problems to show the user, e.g. a language whose analysis failed while others succeeded. */
  warnings?: string[];
};

/** What BackLens needs to know about a language before analyzing it. Must be cheap to load. */
export interface LanguageInfo {
  /** Stable identifier, used as the IR `language`, e.g. "javascript". */
  id: string;
  /** Human-readable name for messages, e.g. "JavaScript/TypeScript". */
  displayName: string;
  /** File names that mark a project root, e.g. "package.json". */
  projectMarkers: readonly string[];
  /** Whether this language's analyzer takes the file, decided from its project-relative path (forward slashes). */
  handles(file: string): boolean;
}

/**
 * A language analyzer. BackLens lists the project's files once (honoring .gitignore),
 * gives each file to the first adapter that handles it, and merges the resulting IR.
 */
export interface LanguageAdapter extends LanguageInfo {
  /** Analyzes the given files (absolute paths) of the project rooted at `root`. */
  analyze(root: string, files: string[]): Promise<IR>;
}
