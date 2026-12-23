import { Account, Sync, type SyncOptions } from '@runer/client-core';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, test } from 'vitest';
import { device, restart, server } from './device.js';

// A real `pg_dump`, then a real `pg_restore` under running devices (Sync §4). It takes the whole database back, so it
// runs after the rest of the suite, not beside it.

const DB = process.env.RUNER_E2E_DB;
if (DB === undefined) throw new Error('RUNER_E2E_DB is not set: run the suite with e2e/against-server.sh');
const docker = (...a: string[]) => execFileSync('docker', ['exec', DB, ...a], { encoding: 'utf8' }).trim();
const backup = () => docker('pg_dump', '-U', 'postgres', '-Fc', '-f', '/tmp/backup', 'runer');
const restore = () => docker('pg_restore', '-U', 'postgres', '-d', 'runer', '--clean', '--if-exists', '/tmp/backup');
const sql = (q: string) => docker('psql', '-U', 'postgres', '-d', 'runer', '-Atc', q);

const FAST: SyncOptions = { backoff: { firstMs: 50, maxMs: 200, jitterMs: 10 }, snapshotDelayMs: () => 0 };
const running: Sync[] = [];

afterEach(async () => {
  for (const s of running.splice(0)) await s.stop();
});

async function started(account: Account, opts: SyncOptions): Promise<Sync> {
  const s = new Sync(account, { ...FAST, ...opts });
  running.push(s);
  await s.start();
  return s;
}

async function until(what: string, ok: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const titles = (s: Sync, list: string) => (s.doc(list)?.items() ?? []).map((i) => i.title).sort();
const again = async (s: Sync, opts: SyncOptions) => started((await Account.resume(restart(s.account.platform)))[0]!, opts);

describe('the server goes back to a backup', () => {
  for (const [name, opts] of [
    ['from updates', {}],
    ['from snapshots', { snapshotAfter: { updates: 3, bytes: 1e9 } }],
  ] as [string, SyncOptions][]) {
    test(`every device, and a new one, ends with the same lists, ${name}`, async () => {
      const { account, words } = await Account.signUp(device(), server.url);
      const signIn = async () => started((await Account.signIn(device(), server.url, words.join(' ')))!, opts);
      const a = await started(account, opts);
      const [b, c] = [await signIn(), await signIn()];
      const list = await a.createList('Groceries');
      const add = async (s: Sync, title: string) => {
        s.doc(list)!.addTask(title);
        await s.settled();
      };
      for (let i = 0; i < 4; i++) await add(a, `before ${i}`);
      const all = [a, b, c];
      await until('the list everywhere', () => all.every((s) => titles(s, list).length === 4));
      backup();

      for (const [i, s] of all.entries()) for (let k = 0; k < 3; k++) await add(s, `after ${i}.${k}`);
      a.doc(list)!.remove(a.doc(list)!.items().find((i) => i.title === 'before 1')!.id);
      const young = await a.createList('Made after the backup');
      a.doc(young)!.addTask('only on devices');
      await a.settled();
      await until('all of it everywhere', () => all.every((s) => titles(s, list).length === 12 && titles(s, young).length === 1));

      // c is away until the server has grown past where c left it, so numbers alone show c nothing.
      await c.stop();
      const cursor = Number(sql(`SELECT max(seq) FROM list_updates WHERE list_id = '${list}'`));
      restore();
      await Promise.all([a, b].map((s) => s.stop()));
      const [a2, b2] = await Promise.all([again(a, opts), again(b, opts)]);
      for (let i = 0; i < 12; i++) {
        b2.doc(list)!.addTask(`later ${i}`);
        await b2.settled();
      }
      await until('the server past the cursor', () => Number(sql(`SELECT max(seq) FROM list_updates WHERE list_id = '${list}'`)) > cursor);
      const c2 = await again(c, opts);
      const d = await signIn();
      const now = [a2, b2, c2, d];
      await until('the same on all four', () => now.every((s) => titles(s, list).length === 24));
      expect(new Set(now.map((s) => titles(s, list).join())).size).toBe(1);
      expect(titles(d, list)).not.toContain('before 1');

      // The list made after the backup stays, and waits for an answer.
      for (const s of [a2, b2, c2]) {
        await until('the question', () => s.doc(young)?.lost === true);
        expect(titles(s, young)).toEqual(['only on devices']);
      }
      await a2.keep(young);
      await until('kept everywhere', () => now.every((s) => titles(s, young).length === 1 && !s.doc(young)!.lost));

      // Nothing more is sent, now or after reconnecting.
      await Promise.all(now.map((s) => s.settled()));
      const stored = () => sql(`SELECT count(*) FROM list_updates WHERE list_id IN ('${list}', '${young}')`);
      const count = stored();
      await Promise.all(now.map((s) => s.stop()));
      await Promise.all(now.map((s) => again(s, opts)));
      await sleep(1500);
      expect(stored()).toBe(count);
    });
  }

  test('more than a frame of missing content goes back in several updates', async () => {
    const { account, words } = await Account.signUp(device(), server.url);
    const a = await started(account, {});
    const list = await a.createList('Big');
    await a.settled();
    backup();
    for (let i = 0; i < 60; i++) {
      a.doc(list)!.addNote(`${i} ${'x'.repeat(20_000)}`);
      await a.settled();
    }
    await a.stop();
    restore();
    const back = await again(a, {});
    await back.settled();
    const d = await started((await Account.signIn(device(), server.url, words.join(' ')))!, {});
    await until('all of it on a new device', () => d.doc(list)?.items().length === 60);
  });
});
