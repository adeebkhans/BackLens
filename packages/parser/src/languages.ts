import { javascriptLanguage } from "./javascript/language";

/**
 * Every language BackLens analyzes. Files go to the first language that handles them.
 *
 * Metadata only: the VS Code extension host loads this file to detect projects, so it
 * must not import the analyzers (and with them Babel).
 */
export const languages = [javascriptLanguage] as const;

export type LanguageId = (typeof languages)[number]["id"];
