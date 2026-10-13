import { javascriptLanguage } from "./javascript/language";
import { pythonLanguage } from "./python/language";

/**
 * Every language BackLens analyzes. Files go to the first language that handles them.
 *
 * Metadata only: the VS Code extension host loads this file to detect projects, so it
 * must not import the analyzers (and with them Babel or tree-sitter).
 */
export const languages = [javascriptLanguage, pythonLanguage] as const;

export type LanguageId = (typeof languages)[number]["id"];
