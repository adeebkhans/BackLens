# Parser Design

How `packages/parser` turns a project into BackLens IR, how language adapters plug in, and what the JavaScript/TypeScript and Python adapters can and can't resolve.

## Where the parser sits

```
source files ──► packages/parser ──► IR (packages/ir) ──► packages/graph-store ──► SQLite ──► UI
```

The parser package hosts the language adapters. Its only output is an IR document, defined in `packages/ir/src/index.ts`. The graph store turns IR into nodes and edges and has no knowledge of the source language. Language and framework rules (for example, which calls belong to Express) live in each adapter.

## Language adapters

`analyzeProject(root)` (`src/analyzeProject.ts`) is the entry point used by the VS Code extension and the CLI:

1. List the project's files once (see [File discovery](#file-discovery)).
2. Give each file to the **first** adapter in `builtInAdapters` whose `handles(file)` returns true.
3. Run each adapter that received files (`analyze(root, files)`) and merge the IR documents (`mergeIR`). IDs contain file paths, so documents never collide.
4. If an adapter fails, keep the other languages' results and report the failure in `ir.warnings` (the extension shows it). If all fail, throw.
5. If no adapter handles any file, throw `NoSupportedFilesError` ("BackLens currently analyzes: …").

An adapter implements `LanguageAdapter` from `@backlens/ir`:

```ts
interface LanguageInfo {
  id: string;                          // also the IR `language`, e.g. "javascript"
  displayName: string;                 // used in messages, e.g. "JavaScript/TypeScript"
  projectMarkers: readonly string[];   // files that mark a project root, e.g. "package.json"
  handles(file: string): boolean;      // file is project-relative, with forward slashes
}

interface LanguageAdapter extends LanguageInfo {
  analyze(root: string, files: string[]): Promise<IR>;
}
```

The adapter owns both extraction and resolution for its language. Built-in adapters are `javascriptAdapter` (`src/javascript/`) and `pythonAdapter` (`src/python/`, see [Python adapter](#python-adapter)). The sections from "AST parsing" to "Module resolution" describe the JavaScript/TypeScript adapter.

### Adding a language

1. Create `src/<language>/language.ts` with the `LanguageInfo`. Keep it free of parser imports: the VS Code extension host loads it to detect projects.
2. Create the adapter in `src/<language>/`. Use the shared helpers, which take care of the IR contract:
   - `SymbolIds` (`shared/symbolIds.ts`): IDs for functions, classes and methods, including duplicates
   - `IRBuilder` (`shared/irBuilder.ts`): builds the document from symbols, calls and each call's outcome (resolved, external or unresolved)
   - `getTreeSitterParser` (`shared/treeSitter.ts`): loads a tree-sitter grammar. Add the grammar's npm package (`tree-sitter-<language>`, which must ship a `.wasm` file) to the dependencies of `packages/parser`; the extension bundles it from there.
3. Register it: add the language to `src/languages.ts` and its adapter to `src/analyzeProject.ts`. The compiler reports an error when only the first is done.
4. Add fixtures in `packages/parser/fixtures/<language>-*/` and run `pnpm test`. Each fixture gets a snapshot and is checked against the IR contract with `validateIR`.

The graph store, API, web UI and extension need no changes.

## Layout

| File | Responsibility |
|---|---|
| `src/index.ts` | Public API: `analyzeProject`, `parseProject` (JS/TS only), adapters |
| `src/languages.ts` | The supported languages (metadata only, safe for the extension host) |
| `src/analyzeProject.ts` | Adapter registry, file routing, IR merging |
| `src/cli.ts` | CLI: writes `ir.json` for a folder |
| `src/shared/projectFiles.ts` | File discovery for all adapters |
| `src/shared/gitignore.ts` | `.gitignore` matching |
| `src/shared/symbolIds.ts` | Symbol IDs, unique within a file |
| `src/shared/irBuilder.ts` | Assembles the IR document |
| `src/shared/treeSitter.ts` | Loads tree-sitter grammars |
| `src/javascript/parseProject.ts` | The JS/TS adapter: orchestrates the two passes |
| `src/javascript/language.ts` | Name, project markers and files of the JS/TS adapter |
| `src/javascript/extract.ts` | Pass 1: per-file extraction |
| `src/javascript/resolve.ts` | Pass 2: cross-file linking, IR output |
| `src/javascript/moduleResolver.ts` | Import specifier → project file |
| `src/javascript/knowledge.ts` | Runtime globals and framework packages |
| `src/javascript/facts.ts` | Types passed from pass 1 to pass 2 |

## File discovery

`listProjectFiles` (shared by all adapters) walks the root in sorted order, so output is identical on every OS.

- `.gitignore` files are honored: those inside the project, and those above it up to the repository root when the project is a folder of a git repository. Supported syntax: comments, `!` negation, trailing `/` (directories only), leading or inner `/` (anchored), `*`, `?`, `[...]` and `**`.
- Always skipped folders: `node_modules`, `.git`, `dist`, `build`, `out`, `coverage`, `.next`, `.nuxt`, `.turbo`, `.cache`, `.vscode-test`, `.svelte-kit`, `__pycache__`, `.venv`, `venv`

The JS/TS adapter then takes `.ts .tsx .mts .cts .js .jsx .mjs .cjs` files, except declaration files (`.d.ts`, `.d.mts`, `.d.cts`) and `.min.js`.

## AST parsing

Babel parses each file with plugins chosen by extension. JSX is off for `.ts`/`.mts`/`.cts`, because `<T>value` is a type assertion there. Parsing uses `errorRecovery` and `sourceType: "unambiguous"`, so ES modules and CommonJS scripts both work. A file that still fails to parse is logged and skipped.

## Pass 1: extraction (`extract.ts`)

One Babel traversal per file records:

- **Classes** (declarations and `const X = class {}`), their `extends` and `implements` names, and **field types**. Field types come from:
  - annotations: `private repo: Repo`
  - initializers: `mailer = new Mailer()`
  - constructor parameter properties: `constructor(private repo: Repo)`
  - constructor assignments: `this.x = new X()` and `this.x = typedParam`
  - getters: `get repo(): Repo`
- **Methods**: class methods, private methods, and class-field functions (`handle = async () => {}`).
- **Functions**: every other function. Named functions always become nodes. Anonymous functions become nodes only when they make a call (or are a default export), which keeps trivial callbacks out of the graph.
- **Return types** of functions and methods: the declared type (`getRepo(): Repo`, with `Promise<T>` unwrapped for `await`), or `X` when every `return` is `new X(...)`.
- **Calls** (including `a?.b()`), each with its caller, line, receiver text (`this.repo`, `res.status()`), and a structured **target**:
  - `foo()`: Babel scope analysis decides whether `foo` is a local function, an import, or a global.
  - `recv.a.b.method()`: the receiver is split into a **base** and a **property path**. The base is `this`, `super`, a typed variable or parameter, a class (static call), an import, a global, or **another call's result** (`getRepo().find()`, `const repo = await loadRepo()`), which is analyzed the same way, recursively. A chain through a computed property is marked **opaque**.
  - `super(...)` calls.
- **Module symbols and exports**: ESM imports and exports, re-exports (`export { a } from`, `export * from`, `export * as ns from`), default exports, `export =`, and CommonJS (`require`, `module.exports = …`, `exports.x = …`).
- **Framework tags**: a receiver or callee that is imported from a framework package, typed with one of its types (`req: Request`), or created by it (`const app = express()`) is tagged with that framework. Untyped `req`/`res`/`next`/`app`/`router` receivers fall back to `express`.

## Pass 2: resolution (`resolve.ts`)

`ProjectLinker` resolves each pending call:

| Call | Resolution |
|---|---|
| Local function | Already linked in pass 1 |
| Imported function | Follows the import through re-exports and barrels to the declaring file |
| `this.method()` | Enclosing class, then its superclasses |
| `this.field.method()` | Field type → class → method, field by field along the path |
| `typedVar.method()` / `new X().m()` / `(v as X).m()` | Annotated or constructed type → class → method |
| `getRepo().find()` / `const repo = getRepo(); repo.find()` | The callee's return type → class → method (`await` unwraps `Promise<T>`) |
| `Class.staticMethod()` | The class itself |
| `ns.fn()` (`import * as ns`, `require`, default-exported objects) | The module's named export |
| `api.load()` / `api.users.list()` on a module-level object literal (local or imported) | The member function |
| `this.other()` inside an object literal's method | The sibling member |
| `helper()` destructured from a call (`const { helper } = makeHelpers()`) | A function with that unique name |
| `super.method()` / `super()` | Superclass method / constructor |
| Interface- or type-alias-typed receiver | Resolves to the implementation **when exactly one class implements it** |

Type names are resolved as written in their own file: through that file's imports, then local declarations, then a project-wide class with that unique name.

Outcomes:

- **resolved**: `to` is a function or method ID.
- **external**: the call goes into a package (`moduleName` is the package name, such as `lodash` for `lodash/debounce`), or into the JS runtime (`moduleName: "builtin"` for `console`, `JSON`, `Map`, `String`, …). Values returned by a package call (`express()`, `res.status()`) count as that package; awaited results (`await db.query()`) are data and don't.
- **unresolved**: everything else. `to` is a placeholder.

A last-resort fallback links an unresolved plain call to a function whose name is unique across the project.

## Module resolution (`moduleResolver.ts`)

- Relative specifiers, extensionless imports, `index` files.
- `.js` specifiers that point at `.ts` sources (NodeNext style).
- `paths` and `baseUrl` from the **nearest** `tsconfig.json`/`jsconfig.json` (JSON with comments). Relative `extends` is followed.
- Monorepo workspace packages: a bare import whose `node_modules` entry links back inside the project resolves to that package's source. `dist/`, `build/` and `out/` entry points in `package.json` map to `src/`.
- Anything else is an external package.

## Stable IDs

IDs don't contain line numbers, so editing code above a symbol doesn't change its ID:

| Symbol | ID |
|---|---|
| Function | `fn:<file>:<qualifiedName>`, e.g. `fn:src/app.ts:createApp` |
| Nested / object / callback | `fn:src/a.ts:outer.helper`, `fn:src/a.ts:api.fetch`, `fn:src/routes.ts:<callback:router.get>` |
| Class | `class:<file>:<Name>` |
| Method | `class:<file>:<Name>.<method>` |

Duplicates within a file get a `#2`, `#3`, … suffix. Unresolved and external targets keep the placeholder format `placeholder::<file>::<callee>::<line>`. The formats are defined once, in `packages/ir/src/ids.ts`.

## Python adapter

`src/python/` analyzes `.py` files with the same two-pass structure. It parses with [tree-sitter](https://tree-sitter.github.io/) through `web-tree-sitter` (WebAssembly), so the VS Code extension needs no native modules. `shared/treeSitter.ts` loads the runtime (`web-tree-sitter.cjs`, `web-tree-sitter.wasm`) and the grammar (`tree-sitter-python.wasm`) from `dist/tree-sitter/` next to the extension bundle (copied by its webpack config), or from the installed packages for the CLI and tests.

| File | Responsibility |
|---|---|
| `python/language.ts` | Name, project markers and files of the adapter |
| `python/parseProject.ts` | The adapter (`pythonAdapter`) |
| `python/extract.ts` | Pass 1: walks each syntax tree |
| `python/resolve.ts` | Pass 2: `PythonLinker`, IR output |
| `python/modules.ts` | Import → module file |
| `python/knowledge.ts` | Builtins and framework packages |

**Pass 1** follows Python's scoping rules: function scopes, class bodies (not visible to their methods), comprehensions, `global` / `nonlocal`. It records:

- functions (lambdas become nodes when they make a call, are called, or are named by their variable: `key = lambda ...`), classes (nested classes are qualified: `User.Meta`) and methods
- for each class: bases (multiple inheritance), fields from class-level annotations and assignments, `self.x = ...` in any method, and `@property` return types
- return types from annotations (`-> Repo`, `Optional[Repo]`, `Repo | None`, `"Repo"`, `async def` unwrapped by `await`), or inferred from `return self`, `return SameCallee(...)` and literal returns
- calls, whose target is an expression description (`PyValueRef`): a base (`self`, `cls`, `super()`, a local binding, a module-scope name, an import, another call's result, a literal) plus an attribute path. Decorator calls are attributed to the decorated function.
- framework tags for values imported from, typed with or created by Flask, FastAPI, Django and other web frameworks; untyped `request` / `response` receivers are tagged when the file imports a framework

**Pass 2** evaluates those descriptions to values (function, class, instance, module, external):

- names: module symbols, then star imports, then builtins
- attributes on modules (symbols, then submodules), and on classes and instances along the inheritance chain (left to right); an attribute missing from a hierarchy with a package base (`models.Model`) belongs to that package
- calling a class resolves to its `__init__` (or `__new__`), own or inherited, else to the class; calling a function uses its return type to type the result
- FastAPI `Depends(provider)` parameters hold what `provider()` returns

**Module resolution** (`modules.ts`): relative imports from the file's package; absolute imports against the project root, `src/`, and each non-package directory above the importing file (outermost first). When the analyzed folder is itself a package, it is imported through its own name (`import mypkg.core`) and never shadows other modules (`mypkg/io` vs the stdlib `io`). Anything else is an external package, reported by its top-level name (`os.path` → `os`).

IDs follow the same conventions: `fn:app/services.py:create_user`, `fn:app.py:outer.inner`, `class:models.py:User.Meta`, `class:models.py:User.save`.

## Testing

- `packages/parser/fixtures/<name>/`: one small project per behaviour (`python-*` folders cover the Python adapter).
- `packages/parser/test/__snapshots__/<name>.txt`: readable snapshot of each fixture's resolved calls (also covers `examples/`).
- `packages/parser/test/parser.test.ts`: targeted JS/TS assertions (IDs, syntax coverage, module resolution).
- `packages/parser/test/python.test.ts`: targeted Python assertions.
- `packages/parser/test/analyzeProject.test.ts`: file discovery (`.gitignore`), the adapter registry, mixed-language projects and failing adapters.
- `packages/ir/test/ir.test.ts`: ID formats and the contract validator.

When parser behaviour changes, run `pnpm test`, review the snapshot diffs, then accept them with `pnpm test:update`.

## Known gaps

- JS/TS: only declared return types (or `return new X()`) are used; an unannotated function returning another call's result or an object literal leaves its callers' receivers unresolved.
- JS/TS: interfaces with several implementations stay unresolved.
- Python: calls on untyped parameters stay unresolved; there's no inference beyond annotations, assignments and return types.
- Python: compiled extension modules (`.pyd`, `.so`, Cython) have no source, so calls into them stay unresolved.
- Dynamic dispatch, computed property calls and runtime-generated APIs.
