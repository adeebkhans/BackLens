import { sum, shout, now } from "./lib";

export function main() {
  return shout(String(sum(1, 2) + now()));
}
