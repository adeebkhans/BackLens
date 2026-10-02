import { BaseRepo } from "./base";

export class UserRepo extends BaseRepo {
  constructor() {
    super("users");
  }

  findActive() {
    return this.query("active"); // inherited from BaseRepo
  }

  findAll() {
    return super.findAll();
  }
}
