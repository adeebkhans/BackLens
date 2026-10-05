/**
 * @backlens/parser: the JavaScript/TypeScript analyzer.
 * Reads a project folder and produces BackLens IR (see @backlens/ir).
 */
export { parseProject } from "./javascript/parseProject";
export type { IR, IR as ParseResult, IRCall, IRClass, IRFunction, IRMethod } from "@backlens/ir";
