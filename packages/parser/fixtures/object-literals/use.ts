import { createHelpers } from "./helpers";
import { api } from "./api";

export function render() {
  const { format } = createHelpers("> "); // destructured from a factory
  api.refresh();
  return format("hello");
}
