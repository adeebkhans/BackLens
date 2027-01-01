# Limitations

BackLens performs static analysis, so some limits are expected.

## Current Supported Scope

- Languages with strongest support:
  - JavaScript
  - TypeScript
  - JSX
  - TSX
- Best results on backend-style codebases.

## What Resolves

- Imports through re-exports and barrel files, tsconfig/jsconfig `paths` and `baseUrl`, `.js` specifiers that point at `.ts` files, and other packages of the same monorepo workspace.
- Calls on module-level service objects (`export const userService = { create() {} }`).
- Method calls through `this`, constructor-injected dependencies (`this.repo.find()`), typed parameters and variables, `new`, and inheritance (`this.inherited()`, `super.method()`).
- Calls on returned values when the function declares its return type (`getRepo(): Repo`, including `await` on `Promise<Repo>`) or returns `new X()`.
- Interface-typed dependencies when exactly one class implements the interface.
- Calls into packages and the JS runtime (`console`, `JSON`, `Map`, …) are marked external and can be hidden with filters.

See [parser-design.md](parser-design.md) for the full rules.

## Current Limitations

- Return types are only read from annotations or `return new X()`: an unannotated function that returns another call's result leaves calls on its result unresolved.
- Interfaces with several implementations stay unresolved.
- Dynamic dispatch, computed property calls and runtime-generated APIs cannot be resolved statically.
- Framework magic (decorator-based routing, dependency injection containers) may appear as external or unresolved nodes.
- Files excluded by `.gitignore` are not analyzed. Generated code that is committed (not ignored) is analyzed like any other source.
- Only JavaScript/TypeScript has an analyzer today. Analyzing a project with no supported files reports an error instead of an empty graph.

## Interpretation Guidance

When you see unresolved or external edges, treat them as:

- potential dynamic/runtime boundaries
- framework or dependency interactions
- targets requiring manual source confirmation

## Why This Exists

Static analysis trades runtime certainty for fast, local architectural visibility.

BackLens prioritizes practical call-flow exploration over perfect runtime equivalence.