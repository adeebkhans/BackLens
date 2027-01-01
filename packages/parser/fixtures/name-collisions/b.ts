import { UserService } from "./models";

export const store = new UserService();

export function saveB() {
  return store.save();
}
