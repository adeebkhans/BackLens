/**
 * Runtime and framework knowledge for the JavaScript/TypeScript analyzer.
 * Kept here (not in the graph store) so each language adapter owns its own rules.
 */

/** moduleName used for calls into the JavaScript runtime itself (console, JSON, Math, ...). */
export const BUILTIN_MODULE = "builtin";

/** Globals provided by the JS runtime (ECMAScript, Node.js and common web APIs). */
export const JS_BUILTIN_GLOBALS = new Set([
  // ECMAScript
  "Array", "ArrayBuffer", "Atomics", "BigInt", "Boolean", "DataView", "Date", "Error", "EvalError",
  "Float32Array", "Float64Array", "Function", "Int8Array", "Int16Array", "Int32Array", "Intl", "JSON",
  "Map", "Math", "Number", "Object", "Promise", "Proxy", "RangeError", "ReferenceError", "Reflect",
  "RegExp", "Set", "String", "Symbol", "SyntaxError", "TypeError", "URIError", "Uint8Array",
  "Uint8ClampedArray", "Uint16Array", "Uint32Array", "WeakMap", "WeakRef", "WeakSet",
  "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent", "eval", "globalThis",
  "isFinite", "isNaN", "parseFloat", "parseInt",
  // Node.js and web platform
  "AbortController", "Blob", "Buffer", "FormData", "Headers", "Request", "Response", "TextDecoder",
  "TextEncoder", "URL", "URLSearchParams", "atob", "btoa", "clearImmediate", "clearInterval",
  "clearTimeout", "console", "crypto", "fetch", "performance", "process", "queueMicrotask", "require",
  "setImmediate", "setInterval", "setTimeout", "structuredClone",
]);

/** Maps an imported package to the framework it belongs to, or null. */
export function frameworkForModule(source: string): string | null {
  if (source === "express" || source.startsWith("express/")) return "express";
  if (source === "fastify" || source.startsWith("@fastify/")) return "fastify";
  if (source === "koa" || source === "koa-router" || source.startsWith("@koa/")) return "koa";
  if (source.startsWith("@nestjs/")) return "nestjs";
  if (source === "@hapi/hapi") return "hapi";
  if (source === "hono" || source.startsWith("hono/")) return "hono";
  if (source === "next" || source.startsWith("next/")) return "next";
  return null;
}

/**
 * Receiver names treated as Express objects when nothing better is known
 * (untyped JS handlers like `(req, res) => res.json(...)`).
 */
export const UNTYPED_FRAMEWORK_RECEIVERS = new Set(["req", "res", "next", "app", "router"]);
export const UNTYPED_FRAMEWORK = "express";
