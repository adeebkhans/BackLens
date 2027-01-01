export class User {
  save() {
    return "user";
  }
}

export class UserService {
  save() {
    return "service";
  }

  run() {
    return this.save(); // must resolve to UserService.save, not User.save
  }
}
