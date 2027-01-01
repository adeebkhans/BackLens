export class BaseRepo {
  constructor(protected table: string) {}

  findAll() {
    return this.query("all");
  }

  count() {
    return 0;
  }

  protected query(sql: string) {
    return sql;
  }
}
