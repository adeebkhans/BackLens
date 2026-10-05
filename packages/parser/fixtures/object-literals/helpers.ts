export function createHelpers(prefix: string) {
  function format(value: string) {
    return prefix + value;
  }
  return { format };
}
