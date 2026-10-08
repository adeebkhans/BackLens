import { Pool } from "pg";
import { Container, makeRepo, makeRepoArrow } from "./container";

const pool = new Pool();

export async function run(c: Container) {
  c.getRepo().find("chained");
  const repo = c.getRepo();
  repo.find("variable");
  const loaded = await c.loadRepo();
  loaded!.find("awaited");
  (await c.loadRepo())!.find("awaited inline");
  c.current.find("getter");
  makeRepo().find("inferred");
  makeRepoArrow().find("inferred arrow");
  c.loadRepo().then(() => undefined); // a Promise method: JS runtime
}

export async function readRows() {
  const result = await pool.query("select 1"); // package call
  return result.rows.map((row: unknown) => row); // awaited package data: not a package call
}
