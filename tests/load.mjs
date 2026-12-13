// Loads a Worker from ../worker as an ES module (the files are plain .js with `export default`),
// and gives tests a fake clock, a fake D1 (node:sqlite) and fake service bindings.
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const here = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "horizon-tests-"));

export async function loadWorker(file) {
  const dest = join(tmp, file.replace(/\.js$/, ".mjs"));
  copyFileSync(join(here, "..", "worker", file), dest);
  return (await import(pathToFileURL(dest).href)).default;
}

// Date.now() and new Date() follow `clock.t` (ms).
export const clock = { t: Date.parse("2026-12-13T10:00:00Z") };
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...a) { super(...(a.length ? a : [clock.t])); }
  static now() { return clock.t; }
};
export { RealDate };

export function fakeD1() {
  const db = new DatabaseSync(":memory:");
  class Stmt {
    constructor(sql) { this.sql = sql; this.args = []; }
    bind(...a) { this.args = a; return this; }
    async first() { return db.prepare(this.sql).get(...this.args) ?? null; }
    async all() { return { results: db.prepare(this.sql).all(...this.args) }; }
    async run() { db.prepare(this.sql).run(...this.args); return { success: true }; }
  }
  return { prepare: (s) => new Stmt(s), batch: async (list) => { for (const x of list) db.prepare(x.sql).run(...x.args); return []; } };
}

export const service = (fn) => ({ fetch: async (req) => new Response(JSON.stringify(await fn(new URL(req.url), req))) });
export const ORIGIN = "https://andyfrog391.github.io";
