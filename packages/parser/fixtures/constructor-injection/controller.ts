import { AccountService } from "./service";

export class AccountController {
  constructor(private service: AccountService) {}

  handle(id: string) {
    return this.service.open(id);
  }

  handleMany(ids: string[]) {
    // `this` inside an arrow callback still refers to the controller
    return ids.map((id) => this.service.open(id));
  }
}
