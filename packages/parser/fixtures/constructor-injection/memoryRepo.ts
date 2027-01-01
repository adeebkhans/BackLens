import { Repo } from "./contracts";

export class MemoryRepo implements Repo {
  findById(id: string) {
    return id;
  }
}
