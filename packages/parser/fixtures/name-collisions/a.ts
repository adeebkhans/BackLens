import { User } from "./models";

export const store = new User();

export function saveA() {
  return store.save();
}
