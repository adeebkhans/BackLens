export function outer() {
  const helper = () => 1;
  [1, 2].map((n) => n + helper());
  [3].forEach(function named() {});
  return helper();
}

export const api = {
  fetch() {
    return outer();
  },
};

export default () => outer();
