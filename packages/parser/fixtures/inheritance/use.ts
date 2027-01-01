import { UserRepo } from "./userRepo";

export function listUsers() {
  const repo = new UserRepo();
  repo.findActive();
  return repo.count(); // inherited public method
}
