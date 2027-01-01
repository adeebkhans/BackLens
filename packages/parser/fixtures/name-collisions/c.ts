import { store } from "./a";

export function useImportedStore() {
  return store.save(); // store comes from a.ts, so this is User.save
}
