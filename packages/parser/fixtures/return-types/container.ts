import { UserRepo } from "./repo";

export class Container {
  private repo = new UserRepo();

  getRepo(): UserRepo {
    return this.repo;
  }

  async loadRepo(): Promise<UserRepo | null> {
    return this.repo;
  }

  get current(): UserRepo {
    return this.repo;
  }
}

// No annotation: inferred from `return new X()`
export function makeRepo() {
  if (Math.random() > 1) return new UserRepo();
  return new UserRepo();
}

export const makeRepoArrow = () => new UserRepo();
