import { Account, MAX_TEXT, Sync, type SyncOptions } from '@runer/client-core';
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, test } from 'vitest';
import { createMemoryPlatform } from '../packages/client-core/test/platform-node/memory.js';
import { device, restart, server, transport } from './device.js';
import { ProxyTransport } from './proxy.js';

// A real database that fails on one list (Sync §5), with the app's own waits: a trigger refuses its writes, or a
// damaged row breaks its catch-up. Every other list, here and in the tests beside this one, is untouched.

const DB = process.env.RUNER_E2E_DB;
if (DB === undefined) throw new Error('RUNER_E2E_DB is not set: run the suite with e2e/against-server.sh');
const sql = (q: string) => execFileSync('docker', ['exec', DB, 'psql', '-U', 'postgres', '-d', 'runer', '-Atc', q], { encoding: 'utf8' }).trim();

const OPTS: SyncOptions = { snapshotDelayMs: () => 0 };
const running: Sync[] = [];
const repairs = new Set<() => void>();

// The tests run side by side, so nothing is stopped before the last one ends.
afterAll(async () => {
  for (const repair of repairs) repair();
  for (const s of running.splice(0)) await s.stop();
});

/** The database refuses writes to `list`, or only those of at least `bytes`, until the returned call. */
function breakWrites(list: string, bytes = 0): () => void {
  const id = `fail_${list.slice(0, 16)}`;
  sql(`CREATE FUNCTION ${id}() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'no space left'; END $$ LANGUAGE plpgsql;
    CREATE TRIGGER ${id} BEFORE INSERT ON list_updates FOR EACH ROW WHEN (NEW.list_id = '${list}' AND octet_length(NEW.msg) >= ${bytes}) EXECUTE FUNCTION ${id}()`);
  const repair = () => {
    if (repairs.delete(repair)) sql(`DROP TRIGGER ${id} ON list_updates; DROP FUNCTION ${id}()`);
  };
  repairs.add(repair);
  return repair;
}

async function started(account: Account): Promise<Sync> {
  const s = new Sync(account, OPTS);
  running.push(s);
  await s.start();
  return s;
}

/** Two devices of one account; `sent` counts what the first sends, `connects` how often it connects. */
async function twoDevices() {
  const proxy = new ProxyTransport(transport());
  const { account, words } = await Account.signUp(createMemoryPlatform({ transport: proxy }), server.url);
  const a = await started(account);
  let connects = 0;
  a.connection.subscribe((c) => c === 'connecting' && connects++);
  const b = await started((await Account.signIn(device(), server.url, words.join(' ')))!);
  const sent = (t: string) => proxy.seen.filter((f) => f.startsWith(`{"t":"${t}","cid"`) && !f.includes('"seq"')).length;
  return { a, b, words: words.join(' '), sent, connects: () => connects };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}
const count = (s: Sync, list: string) => s.doc(list)?.items().length ?? 0;

describe.concurrent('a database that fails on one list', () => {
  test('its writes: kept and tried ever less often on the same connection, the other list carries on, and all arrives after the repair', async () => {
    const { a, b, sent, connects } = await twoDevices();
    const [broken, healthy] = [await a.createList('Broken'), await a.createList('Healthy')];
    await a.settled();
    await until('both lists', () => b.doc(broken) !== undefined && b.doc(healthy) !== undefined);
    const repair = breakWrites(broken);
    const [before, connected] = [sent('update'), connects()];
    for (let i = 0; i < 40; i++) {
      a.doc(broken)!.addTask(`b${i}`);
      await sleep(1);
    }
    a.doc(healthy)!.addTask('milk');
    await until('the healthy list', () => count(b, healthy) === 1, 3000);
    await sleep(8000);
    // 20 in flight at most, then two writes a try, after 1, 2 and 4 s; and the healthy one.
    expect(sent('update') - before).toBeLessThanOrEqual(20 + 2 * 4 + 1);
    expect(await a.store.outbox(broken)).toHaveLength(40);
    repair();
    await until('every edit on the other device', () => count(b, broken) === 40);
    expect(connects()).toBe(connected);
  });

  test('one write that always fails: later edits and other lists get through', async () => {
    const { a, b, connects } = await twoDevices();
    const [broken, healthy] = [await a.createList('Broken'), await a.createList('Healthy')];
    await a.settled();
    await until('both lists', () => b.doc(broken) !== undefined && b.doc(healthy) !== undefined);
    const repair = breakWrites(broken, 20_000);
    const connected = connects();
    a.doc(broken)!.addNote('x'.repeat(40_000));
    await sleep(50);
    for (let i = 0; i < 5; i++) {
      a.doc(broken)!.addTask(`same ${i}`);
      a.doc(healthy)!.addTask(`other ${i}`);
      await sleep(20);
    }
    await until('the healthy list', () => count(b, healthy) === 5, 3000);
    await until('only the failing one left', async () => (await a.store.outbox()).length === 1);
    repair();
    await until('all of it', () => count(b, broken) === 6);
    expect(connects()).toBe(connected);
  });

  test('its catch-up: only that list waits, and it comes after the repair without a new connection', async () => {
    const { a, words } = await twoDevices();
    const [broken, healthy] = [await a.createList('Broken'), await a.createList('Healthy')];
    a.doc(broken)!.addTask('missed');
    await a.settled();
    sql(`CREATE TABLE IF NOT EXISTS kept_updates AS SELECT * FROM list_updates WHERE false`);
    sql(`INSERT INTO kept_updates SELECT * FROM list_updates WHERE list_id = '${broken}'; UPDATE list_updates SET msg = 'damaged' WHERE list_id = '${broken}'`);
    const c = await started((await Account.signIn(device(), server.url, words))!);
    let connects = 0;
    c.connection.subscribe((s) => s === 'connecting' && connects++);
    const connected = connects;
    a.doc(healthy)!.addTask('milk');
    await until('the healthy list', () => count(c, healthy) === 1);
    expect(count(c, broken)).toBe(0);
    sql(`UPDATE list_updates u SET msg = k.msg FROM kept_updates k WHERE u.list_id = k.list_id AND u.seq = k.seq AND u.list_id = '${broken}'`);
    await until('the list', () => count(c, broken) === 1);
    expect(connects).toBe(connected);
  });
});

describe.concurrent('what the server’s limits refuse', () => {
  test('30 lists made at once all sync on the same connection', async () => {
    const { a, connects } = await twoDevices();
    const connected = connects();
    const lists = await Promise.all(Array.from({ length: 30 }, (_, i) => a.createList(`L${i}`)));
    await until('every list', () => lists.every((l) => a.hasContent(l)));
    expect(connects()).toBe(connected);
  });

  test('3,000 tasks in one go, far over one frame, all arrive', async () => {
    const { a, b } = await twoDevices();
    const list = await a.createList('Many');
    for (let i = 0; i < 3000; i++) a.doc(list)!.addTask(`task ${i} ${'x'.repeat(200)}`);
    await until('all of them', () => count(b, list) === 3000);
  });

  test('the longest text allowed, in the widest characters, arrives and moves; a longer one is refused and later edits sync', async () => {
    const { a, b } = await twoDevices();
    const [list, other] = [await a.createList('L'), await a.createList('M')];
    const wide = '漢'.repeat(MAX_TEXT);
    expect(() => a.doc(list)!.addNote(`${wide}漢`)).toThrow(expect.objectContaining({ code: 'too-long' }));
    const id = a.doc(list)!.addTask(wide, { body: wide });
    a.doc(other)!.importItem(id, a.doc(list)!.exportItem(id)!);
    a.doc(list)!.remove(id);
    a.doc(list)!.addTask('after');
    await until('the moved one', () => b.doc(other)?.item(id)?.body?.length === MAX_TEXT && b.doc(other)!.item(id)!.title.length === MAX_TEXT);
    await until('the later edit', () => count(b, list) === 1);
  });

  test('a frame over the limit is refused once, kept over a restart, and not uploaded again', async () => {
    const { a, b, sent } = await twoDevices();
    const list = await a.createList('L');
    await a.settled();
    // Past the text limit, as an app without one would write it.
    a.doc(list)!.doc.transact(() => a.doc(list)!.doc.getText('name').insert(0, 'x'.repeat(600_000)));
    await until('the refusal', () => a.doc(list)!.unsynced);
    const before = sent('update');
    for (let i = 0; i < 2; i++) {
      (a as unknown as { socket: { close(): void } }).socket.close();
      await sleep(100);
      await a.settled();
    }
    expect(sent('update')).toBe(before);
    await a.stop();
    const again = await started((await Account.resume(restart(a.account.platform)))[0]!);
    expect(again.doc(list)!.name).toHaveLength(600_000 + 1);
    expect(again.doc(list)!.unsynced).toBe(true);
    await again.settled();
    const next = await again.createList('Next');
    await until('another list still syncs', () => b.doc(next)?.name === 'Next');
  });
});
