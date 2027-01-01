import { formatDate } from "@/utils/format";
import { slugify } from "@utils";
import { esmHelper } from "./services/esm.js"; // NodeNext-style .js specifier for a .ts file
import { debounce } from "lodash"; // a real external package

export function render() {
  debounce(() => undefined);
  return slugify(formatDate(esmHelper()));
}
