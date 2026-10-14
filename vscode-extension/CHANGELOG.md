# Change Log

All notable changes to the "backlens" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [Unreleased]

- Initial release

### Added

- Python support: functions, classes, methods and calls across modules and packages (imports, `self`, `super()`, inheritance, properties, return annotations, `await`), with Flask, FastAPI and Django calls tagged as framework calls. Projects mixing JavaScript/TypeScript and Python are analyzed into one graph.

### Fixed

- Calls such as `this.save()` inside classes were never linked in 0.1.x because the extension bundled an outdated parser build. Packaging now rebuilds all workspace packages first.
- Calls through injected dependencies (`this.repo.findById()`), typed parameters and variables, and inherited methods (`this.inherited()`, `super.method()`, `super()`) now link to the right method.
- `this.method()` no longer links to a method of a different class whose name contains the current class name.
- Imported objects with the same variable name in different files no longer resolve to the wrong class.
- Imports through barrel files (`export * from`, `export { x } from`), tsconfig path aliases (`@/…`), `.js` specifiers for `.ts` files and other packages of the same monorepo workspace now resolve, and they are no longer shown as external packages.
- Calls on service objects (`userService.create()` with `export const userService = { create() {} }`) and `this.other()` inside object-literal methods now link to the function.
- Calls on returned values now link when the function declares its return type or returns `new X()`: `getRepo().find()`, `const repo = await loadRepo(); repo.find()`, and getters (`this.current.find()`).
- Files listed in `.gitignore` (including generated bundles) are no longer analyzed.
- Analyzing a project with no supported source files now reports an error instead of producing an empty graph.
- Folders without a project file (such as a folder of scripts) can now be analyzed, and project detection no longer looks above the repository root.
- Only projects BackLens can analyze are listed: Go and Rust projects were detected although they aren't supported.
- In projects with several languages, a failure in one language no longer discards the others; a warning is shown instead.
- The analysis process no longer crashes on exit on Windows.
- `.ts` files using `<Type>value` assertions are no longer skipped, and optional calls (`a?.b()`) are recorded.

### Changed

- Node IDs no longer contain line numbers, so they stay the same when code above a symbol changes. Re-analyze existing projects to pick up the new IDs.
- Anonymous callbacks are labelled by where they are passed, e.g. `<callback:router.get>`.
- Calls into the JavaScript runtime (`console`, `JSON`, `Map`, …) and methods on package objects (`app.use()` with `app = express()`) are now external, so the Hide External filter removes them.
- Framework calls are detected from imports and types, with name-based detection only as a fallback.
- Search applies filters before limiting results and no longer scans the whole graph on every query.