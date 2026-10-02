import { Repo } from "./contracts";
import { Mailer } from "./mailer";
import { AuditLog } from "./audit";

export class AccountService {
  private audit: AuditLog; // typed field, assigned in the constructor
  private mailer = new Mailer(); // field initializer

  constructor(private readonly repo: Repo) { // parameter property typed as an interface
    this.audit = new AuditLog();
  }

  open(id: string) {
    const found = this.repo.findById(id);
    this.audit.record("open");
    this.mailer.send(id);
    return found;
  }
}
