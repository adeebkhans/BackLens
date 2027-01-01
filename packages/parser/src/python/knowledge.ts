/**
 * Runtime and framework knowledge for the Python analyzer.
 */

/** Names available in every module without an import. */
export const PY_BUILTINS = new Set([
  // functions
  "abs", "aiter", "all", "anext", "any", "ascii", "bin", "breakpoint", "callable", "chr", "compile", "delattr",
  "dir", "divmod", "enumerate", "eval", "exec", "filter", "format", "getattr", "globals", "hasattr", "hash",
  "help", "hex", "id", "input", "isinstance", "issubclass", "iter", "len", "locals", "map", "max", "min",
  "next", "oct", "open", "ord", "pow", "print", "repr", "reversed", "round", "setattr", "sorted", "sum",
  "vars", "zip", "__import__",
  // types
  "bool", "bytearray", "bytes", "classmethod", "complex", "dict", "float", "frozenset", "int", "list",
  "memoryview", "object", "property", "range", "set", "slice", "staticmethod", "str", "super", "tuple", "type",
  // exceptions
  "ArithmeticError", "AssertionError", "AttributeError", "BaseException", "ConnectionError", "DeprecationWarning",
  "EOFError", "Exception", "FileExistsError", "FileNotFoundError", "ImportError", "IndexError", "IOError",
  "KeyboardInterrupt", "KeyError", "LookupError", "ModuleNotFoundError", "NotImplementedError", "OSError",
  "OverflowError", "PermissionError", "RecursionError", "RuntimeError", "StopAsyncIteration", "StopIteration",
  "SystemExit", "TimeoutError", "TypeError", "UnicodeDecodeError", "UnicodeEncodeError", "UserWarning",
  "ValueError", "Warning", "ZeroDivisionError",
  // constants
  "Ellipsis", "NotImplemented", "__name__", "__file__",
]);

/** Maps an imported module to the web framework it belongs to, or null. */
export function frameworkForModule(module: string): string | null {
  const root = module.split(".")[0];
  switch (root) {
    case "flask":
    case "fastapi":
    case "starlette":
    case "django":
    case "aiohttp":
    case "sanic":
    case "tornado":
    case "bottle":
    case "falcon":
    case "pyramid":
    case "quart":
    case "litestar":
      return root;
    case "rest_framework":
      return "django";
    default:
      return null;
  }
}

/**
 * Untyped handler parameters treated as framework objects when the file imports a
 * web framework (Django views: `def view(request): request.GET.get(...)`).
 */
export const UNTYPED_FRAMEWORK_RECEIVERS = new Set(["request", "response"]);
