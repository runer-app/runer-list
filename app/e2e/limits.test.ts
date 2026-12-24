import { ApiError, ClientCore, toBase64url, type ClientCoreOptions, type HttpResponse, type ListId, type Readable } from '@runer/client-core';
import { afterEach, describe, expect, test } from 'vitest';
import { createMemoryPlatform } from '../packages/client-core/test/platform-node/memory.js';
import { device, server, transport } from './device.js';
import { ProxyTransport } from './proxy.js';

// The server's limits as the app meets them against the real server (`against-server.sh` runs it with the Free
// lists per account, two people per list and the Free sync write rate): a plan limit fails the step with its code
// and the limit, a rate limit is waited out without the user seeing anything.

const OPTS: ClientCoreOptions = { sync: { backoff: { firstMs: 50, maxMs: 200, jitterMs: 10 }, snapshotDelayMs: () => 0 } };
const LISTS_PER_ACCOUNT = 50;
const PEOPLE_PER_LIST = 2;
const running: ClientCore[] = [];

afterEach(async () => {
  const all = running.splice(0);
  const warned = all.flatMap((c) => value(c.warnings));
  for (const c of all) await c.stop();
  expect(warned).toEqual([]);
});

async function person(platform = device()): Promise<{ core: ClientCore; words: string[] }> {
  const { core, accountKeyWords } = await ClientCore.signUp(platform, server.url, '', OPTS);
  running.push(core);
  return { core, words: accountKeyWords };
}

function value<T>(r: Readable<T>): T {
  let v!: T;
  r.subscribe((x) => (v = x))();
  return v;
}

async function until(what: string, ok: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const names = (core: ClientCore) => value(core.lists).map((l) => l.name);
const members = (core: ClientCore, list: ListId) => value(core.lists).find((l) => l.id === list)?.members.length ?? 0;

async function joinByLink(owner: ClientCore, who: ClientCore, list: ListId): Promise<void> {
  const { link } = await owner.list(list).createInvite();
  await (await who.invites.open(link)).join();
}

/** A proxy that answers the next request matching `match` with `429` and `Retry-After: 1`, once. */
function refuseOnce(proxy: ProxyTransport, match: (method: string, path: string) => boolean): { refused: () => boolean } {
  let refused = false;
  proxy.tamper.response = (method, path, res): HttpResponse => {
    if (refused || !match(method, path)) return res;
    refused = true;
    return { status: 429, headers: { 'retry-after': '1' }, body: { error: { code: 'rate_limited' } } };
  };
  return { refused: () => refused };
}

describe('plan limits', () => {
  test('lists per account: past the limit a new list is refused with the limit and leaves nothing; deleting one makes room', async () => {
    const { core: alice } = await person();
    const { core: bob } = await person();
    const bobs = await bob.createList('Bob’s');
    await joinByLink(bob, alice, bobs); // a joined list doesn't count
    const lists: ListId[] = [];
    for (let i = 0; i < LISTS_PER_ACCOUNT; i++) lists.push(await alice.createList(`List ${i}`));

    const refused = await alice.createList('One too many').catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused).toMatchObject({ status: 403, code: 'list_limit', limit: LISTS_PER_ACCOUNT });
    expect(names(alice)).not.toContain('One too many');

    await alice.list(lists[0]!).delete();
    await alice.createList('Room again');
    await until('the list on the server', () => names(alice).includes('Room again'));
  });

  test('a list made offline past the limit is locked with a notice, and unlocks with its content once there is room', async () => {
    const proxy = new ProxyTransport(transport());
    const { core: alice, words } = await person(createMemoryPlatform({ transport: proxy }));
    const lists: ListId[] = [];
    for (let i = 0; i < LISTS_PER_ACCOUNT; i++) lists.push(await alice.createList(`List ${i}`));

    proxy.offline = true;
    proxy.drop();
    await until('offline', () => value(alice.connection) === 'offline');
    const camping = await alice.createList('Camping');
    expect(alice.list(camping).addTask('tent')).not.toBe('');

    proxy.offline = false;
    await until('the refusal', () => value(alice.notices).some((n) => n.kind === 'no-room'));
    expect(value(alice.notices).find((n) => n.kind === 'no-room')).toMatchObject({ list: camping, name: 'Camping', limit: LISTS_PER_ACCOUNT });
    expect(value(alice.list(camping).content).noRoom).toBe(true);
    expect(alice.list(camping).addTask('stove')).toBe('');
    expect(value(alice.list(camping).content).items.map((i) => i.title)).toEqual(['tent']);
    // Nor does it take a task from another list, which keeps it.
    const lamp = alice.list(alice.inbox).addTask('lamp');
    expect(alice.list(alice.inbox).moveToList(lamp, camping)).toBe(false);
    expect(value(alice.list(alice.inbox).content).items.map((i) => i.title)).toEqual(['lamp']);

    await alice.list(lists[0]!).delete();
    await until('unlocked', () => value(alice.list(camping).content).noRoom === undefined);
    alice.list(camping).addTask('stove');
    const other = (await ClientCore.signIn(device(), server.url, words, OPTS))!;
    running.push(other);
    await until(
      'Camping on another device',
      () => value(other.lists).some((l) => l.id === camping) && value(other.list(camping).content).items.length === 2,
      15_000,
    );
    expect(value(other.list(camping).content).items.map((i) => i.title).sort()).toEqual(['stove', 'tent']);
  });

  test('people per list: open links hold places, so the owner meets the limit and nobody fails to join; removing makes room', async () => {
    const [{ core: alice }, { core: bob }, { core: carol }, { core: dave }] = [await person(), await person(), await person(), await person()];
    const list = await alice.createList('Groceries');
    const [toBob, toCarol] = [await alice.list(list).createInvite(), await alice.list(list).createInvite()];
    await expect(alice.list(list).createInvite()).rejects.toMatchObject({ code: 'member_limit', limit: PEOPLE_PER_LIST });

    await (await bob.invites.open(toBob.link)).join();
    await (await carol.invites.open(toCarol.link)).join();
    await until('both in the list', () => members(alice, list) === 3);
    await expect(alice.list(list).createInvite()).rejects.toMatchObject({ code: 'member_limit', limit: PEOPLE_PER_LIST });
    // Dave shares a list with Alice, so she can add him directly: refused too.
    const daves = await dave.createList('Dave’s');
    await joinByLink(dave, alice, daves);
    await until('Dave known', () => members(alice, daves) === 2);
    const contact = (await alice.knownContacts()).find((c) => toBase64url(c.signPub) === dave.me);
    expect(contact).toBeDefined();
    await expect(alice.list(list).addMember(contact!.signPub)).rejects.toMatchObject({ code: 'member_limit', limit: PEOPLE_PER_LIST });

    // The list at the limit still syncs.
    bob.list(list).addTask('milk');
    await until('Bob’s task at Carol', () => value(carol.list(list).content).items.some((i) => i.title === 'milk'));

    const bobInList = value(alice.lists).find((l) => l.id === list)!.members.find((m) => toBase64url(m.signPub) === bob.me)!;
    await alice.list(list).removeMember(bobInList.signPub);
    await alice.list(list).addMember(contact!.signPub);
    await until('Dave in the list', () => members(alice, list) === 3);
  });
});

describe('rate limits', () => {
  test('a burst of edits past the account’s write rate all arrive, with nothing shown', async () => {
    const proxy = new ProxyTransport(transport());
    let limited = 0;
    proxy.tamper.toClient = (f) => {
      if (f.t === 'error' && f.code === 'rate-limited') limited++;
      return f;
    };
    const { core: alice, words } = await person(createMemoryPlatform({ transport: proxy }));
    const other = (await ClientCore.signIn(device(), server.url, words, OPTS))!;
    running.push(other);
    const list = await alice.createList('Burst');
    const n = 400; // past 300 a minute for the account and 50 a second for the socket
    for (let i = 0; i < n; i++) {
      alice.list(list).addTask(`task ${i}`);
      await new Promise((r) => setTimeout(r, 0)); // one update each
    }
    await until(
      'every task on the other device',
      () => value(other.lists).some((l) => l.id === list) && value(other.list(list).content).items.length === n,
      50_000,
    );
    expect(limited).toBeGreaterThan(0);
    expect(value(alice.connection)).toBe('online');
  }, 60_000);

  test('a 429 on creating a list or signing in is waited out without a word', async () => {
    const proxy = new ProxyTransport(transport());
    const { core: alice, words } = await person(createMemoryPlatform({ transport: proxy }));
    const create = refuseOnce(proxy, (method, path) => method === 'POST' && path === '/v1/groups');
    const list = await alice.createList('After a wait');
    expect(create.refused()).toBe(true);
    await until('the list on the server', () => names(alice).includes('After a wait'));
    expect(list).toBeDefined();

    const again = new ProxyTransport(transport());
    const challenge = refuseOnce(again, (method, path) => method === 'POST' && path === '/v1/auth/challenge');
    const other = await ClientCore.signIn(createMemoryPlatform({ transport: again }), server.url, words, OPTS);
    expect(other).not.toBeNull();
    running.push(other!);
    expect(challenge.refused()).toBe(true);
  });

  test('an account whose log appends are used up is still deleted: it leaves its lists at the server’s pace', async () => {
    const { core: alice } = await person();
    const proxy = new ProxyTransport(transport());
    const { core: bob } = await person(createMemoryPlatform({ transport: proxy }));
    const lists: ListId[] = [];
    for (const name of ['One', 'Two', 'Three']) {
      lists.push(await alice.createList(name));
      await joinByLink(alice, bob, lists.at(-1)!);
    }
    await until('Bob in every list', () => lists.every((l) => members(alice, l) === 2));

    // Appends the server refuses as malformed spend the budget too, and leave the log alone.
    const spend = () => proxy.request('POST', `/v1/groups/${lists[0]!}/log`, {});
    let statuses: number[] = [];
    for (let i = 0; i < 50 && !statuses.includes(429); i++) statuses = await Promise.all(Array.from({ length: 20 }, async () => (await spend()).status));
    expect(statuses).toContain(429);

    let refused = 0;
    let sent = 0;
    proxy.tamper.response = (method, path, res) => {
      if (method === 'POST' && path.endsWith('/log')) {
        sent++;
        if (res.status === 429) refused++;
      }
      return res;
    };
    await bob.deleteAccount();
    running.splice(running.indexOf(bob), 1);
    expect(refused).toBeGreaterThan(0);
    expect(sent).toBeLessThanOrEqual(4 * lists.length);
    await until('Bob out of every list', () => lists.every((l) => members(alice, l) === 1));
  }, 30_000);
});
