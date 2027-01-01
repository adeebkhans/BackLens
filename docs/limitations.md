# Limitations

BackLens performs static analysis, so some limits are expected.

## Current Supported Scope

- Languages:
  - JavaScript and TypeScript (including JSX and TSX)
  - Python
- Projects mixing these languages are analyzed into one graph.
- Best results on backend-style codebases.

## What Resolves

JavaScript / TypeScript:

- Imports through re-exports and barrel files, tsconfig/jsconfig `paths` and `baseUrl`, `.js` specifiers that point at `.ts` files, and other packages of the same monorepo workspace.
- Calls on module-level service objects (`export const userService = { create() {} }`).
- Method calls through `this`, constructor-injected dependencies (`this.repo.find()`), typed parameters and variables, `new`, and inheritance (`this.inherited()`, `super.method()`).
- Calls on returned values when the function declares its return type (`getRepo(): Repo`, including `await` on `Promise<Repo>`) or returns `new X()`.
- Interface-typed dependencies when exactly one class implements the interface.
- Calls into packages and the JS runtime (`console`, `JSON`, `Map`, …) are marked external and can be hidden with filters.

Python:

- Absolute and relative imports, packages and `__init__.py` re-exports, star imports, `src/` layouts and projects nested in a repository.
- Method calls through `self`, `cls`, `super()`, fields (`self.repo = repo`, class annotations), properties, inheritance (including multiple inheritance), `@classmethod` and `@staticmethod`.
- Instantiation (`User()` links to `User.__init__`), calls on returned values with return annotations (`-> Repo`, `Optional[Repo]`, `"Repo"`), `await` on `async def`, and FastAPI `Depends(...)` parameters.
- Calls into packages, the standard library and builtins are marked external; Flask, FastAPI and Django calls are tagged as framework calls.

See [parser-design.md](parser-design.md) for the full rules.

## Current Limitations

- Return types are only read from annotations or `return new X()`: an unannotated function that returns another call's result leaves calls on its result unresolved.
- Interfaces with several implementations stay unresolved.
- Dynamic dispatch, computed property calls and runtime-generated APIs cannot be resolved statically.
- Framework magic (decorator-based routing, dependency injection containers) may appear as external or unresolved nodes.
- Files excluded by `.gitignore` are not analyzed. Generated code that is committed (not ignored) is analyzed like any other source.
- Python calls on untyped parameters (`def handle(data): data.save()`) stay unresolved: types come only from annotations, assignments and return types.
- Python modules implemented as compiled extensions (`.pyd`, `.so`, Cython) have no source to analyze; calls into them stay unresolved.
- Only JavaScript/TypeScript and Python have analyzers today. Analyzing a project with no supported files reports an error instead of an empty graph.

## Interpretation Guidance

When you see unresolved or external edges, treat them as:

- potential dynamic/runtime boundaries
- framework or dependency interactions
- targets requiring manual source confirmation

## Why This Exists

Static analysis trades runtime certainty for fast, local architectural visibility.

BackLens prioritizes practical call-flow exploration over perfect runtime equivalence.