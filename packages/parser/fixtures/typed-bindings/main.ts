import { Greeter } from "./greeter";

export function viaParam(g: Greeter) {
  return g.greet("param");
}

export function viaAnnotation(make: () => Greeter) {
  const g: Greeter = make();
  return g.greet("annotation");
}

export function viaNew() {
  const g = new Greeter();
  function inner(g: string) {
    return g.toUpperCase(); // shadowed: g is a string here, not a Greeter
  }
  return inner(g.greet("new"));
}
