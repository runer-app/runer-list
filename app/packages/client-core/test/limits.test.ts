import { afterEach, describe, expect, test } from 'vitest';
import { ApiError, PROTOCOL_LEVEL, retryRateLimited } from '../src/account/account.js';
import { ClientCore, type ClientCoreOptions } from '../src/core/core.js';
import { InviteError } from '../src/invite/join.js';
import type { HttpResponse, Transport } from '../src/platform/index.js';
import type { Readable } from '../src/readable.js';
import { MemoryServer } from './platform-node/memory-server.js';
import { createMemoryPlatform } from './platform-node/memory.js';

// The server's limits as the app meets them: plan limits fail the step with their code and limit, rate limits are
// waited out without a word.

const SERVER = 'https://runer.test';
const OPTS: ClientCoreOptions = { sync: { backoff: { firstMs: 5, maxMs: 20, jitterMs: 1 }, snapshotDelayMs: () => 0 } };
const running: ClientCore[] = [];
let server: MemoryServer;

afterEach(async () => {
  for (const c of running.splice(0)) await c.stop();
});

async function person(transport: Transport = server.transport()): Promise<ClientCore> {
  const { core } = await ClientCore.signUp(createMemoryPlatform({ transport }), SERVER, '', OPTS);
  running.push(core);
  return core;
}

async function until(what: string, ok: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function value<T>(r: Readable<T>): T {
  let v!: T;
  r.subscribe((x) => (v = x))();
  return v;
}

const tooMany = (retryAfter: string): HttpResponse => ({
  status: 429,
  headers: { 'retry-after': retryAfter, 'runer-protocol': String(PROTOCOL_LEVEL) },
  body: { error: { code: 'rate_limited' } },
});

/** `inner`, answering the first `times` requests to `path` with a 429. */
function limitedOnce(inner: Transport, path: string, retryAfter: string, times = 1): Transport & { refused: number } {
  const t = {
    refused: 0,
    request: async (method: string, p: string, body?: unknown) => {
      if (p === path && t.refused < times) {
        t.refused++;
        return tooMany(retryAfter);
      }
      return inner.request(method, p, body);
    },
    openSocket: (p: string) => inner.openSocket(p),
  };
  return t;
}

/** `inner`, answering every log append with a 429 while `on`, and counting them. */
function appendsLimited(inner: Transport): Transport & { on: boolean; refused: number } {
  const t = {
    on: false,
    refused: 0,
    request: async (method: string, p: string, body?: unknown) => {
      if (!t.on || method !== 'POST' || !p.endsWith('/log')) return inner.request(method, p, body);
      t.refused++;
      return tooMany('0.01');
    },
    openSocket: (p: string) => inner.openSocket(p),
  };
  return t;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('plan limits', () => {
  test('a list past the limit is refused with the limit, and leaves nothing behind', async () => {
    server = new MemoryServer();
    server.plan.listsPerAccount = 2;
    const alice = await person();
    await alice.createList('One');
    await alice.createList('Two');
    const refused = await alice.createList('Three').catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused).toMatchObject({ status: 403, code: 'list_limit', limit: 2 });
    expect(value(alice.lists).map((l) => l.name)).not.toContain('Three');
  });

  test('a list made offline past the limit is locked with a notice, and unlocks once there is room', async () => {
    server = new MemoryServer();
    const alice = await person();
    const first = await alice.createList('One');
    server.offline = true;
    server.drop();
    await until('offline', () => value(alice.connection) === 'offline');
    const camping = await alice.createList('Camping');
    expect(alice.list(camping).addTask('tent')).not.toBe('');
    server.plan.listsPerAccount = 1;

    server.offline = false;
    await until('the notice', () => value(alice.notices).some((n) => n.kind === 'no-room'));
    expect(value(alice.notices).filter((n) => n.kind === 'no-room')).toEqual([{ kind: 'no-room', list: camping, name: 'Camping', limit: 1 }]);
    expect(value(alice.list(camping).content).noRoom).toBe(true);
    expect(alice.list(camping).addTask('stove')).toBe('');

    await alice.list(first).delete();
    await until('unlocked', () => value(alice.list(camping).content).noRoom === undefined);
    expect(server.groups.has(camping)).toBe(true);
    expect(alice.list(camping).addTask('stove')).not.toBe('');
    expect(value(alice.notices).filter((n) => n.kind === 'no-room')).toHaveLength(1);
  });

  test('a second link while the first is open is refused with the limit', async () => {
    server = new MemoryServer();
    server.plan.peoplePerList = 1;
    const alice = await person();
    const list = await alice.createList('Groceries');
    await alice.list(list).createInvite();
    await expect(alice.list(list).createInvite()).rejects.toMatchObject({ code: 'member_limit', limit: 1 });
  });

  test('a join to a list that is already full says so', async () => {
    server = new MemoryServer();
    const [alice, bob] = [await person(), await person()];
    const list = await alice.createList('Groceries');
    const invite = await alice.list(list).createInvite();
    server.plan.peoplePerList = 0; // the list is full now, as one from before the limit can be
    const opened = await bob.invites.open(invite.link);
    const refused = await opened.join().catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(InviteError);
    expect((refused as InviteError).code).toBe('full');
  });
});

describe('rate limits', () => {
  test('sign-up waits out a 429 and goes on, from a new challenge', async () => {
    server = new MemoryServer();
    const t = limitedOnce(server.transport(), '/v1/auth/login', '1');
    const started = Date.now();
    const alice = await person(t);
    expect(t.refused).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(alice.me).not.toBe('');
  });

  test('a request waits out a 429 and goes on', async () => {
    server = new MemoryServer();
    const t = limitedOnce(server.transport(), '/v1/groups', '1');
    const alice = await person(t);
    t.refused = 0;
    await alice.createList('After a wait');
    expect(t.refused).toBe(1);
    expect(value(alice.lists).map((l) => l.name)).toContain('After a wait');
  });

  test('a log append that keeps being refused is sent four times, then left until the next refresh', async () => {
    server = new MemoryServer();
    const t = appendsLimited(server.transport());
    const [alice, bob] = [await person(t), await person()];
    const list = await alice.createList('Groceries');
    const { link } = await alice.list(list).createInvite();
    await (await bob.invites.open(link)).join();
    const members = () => value(alice.lists).find((l) => l.id === list)?.members.length;
    await until('Bob in the list', () => members() === 2);

    // Bob leaves, so Alice's app changes the list key by itself, and is refused.
    t.on = true;
    await bob.list(list).leave();
    await until('the refusals', () => t.refused >= 4);
    await pause(300);
    expect(t.refused).toBe(4);
    expect(server.groups.get(list)!.epoch).toBe(0);

    server.drop();
    await until('the next try', () => t.refused >= 8);
    await pause(300);
    // One refresh or two: the server names each list on connect, and those named during the first make one more.
    const refused = t.refused;
    expect([8, 12]).toContain(refused);
    await pause(300);
    expect(t.refused).toBe(refused);

    // Nothing was lost: once the server takes it again, the key changes.
    t.on = false;
    server.drop();
    await until('the new key', () => server.groups.get(list)!.epoch === 1);
    expect(t.refused).toBe(refused);
  });

  test('leaving a list while refused fails after four tries and keeps the list', async () => {
    server = new MemoryServer();
    const t = appendsLimited(server.transport());
    const [alice, bob] = [await person(), await person(t)];
    const list = await alice.createList('Groceries');
    const { link } = await alice.list(list).createInvite();
    await (await bob.invites.open(link)).join();

    t.on = true;
    await expect(bob.list(list).leave()).rejects.toMatchObject({ status: 429 });
    await pause(300);
    expect(t.refused).toBe(4);
    expect(value(bob.lists).map((l) => l.id)).toContain(list);

    t.on = false;
    await bob.list(list).leave();
    expect(value(bob.lists).map((l) => l.id)).not.toContain(list);
  });

  test('a wait over a minute, or a fourth 429 in a row, fails instead', async () => {
    let calls = 0;
    const long = retryRateLimited(async () => {
      calls++;
      throw new ApiError(429, 'rate_limited', '', undefined, 120_000);
    });
    await expect(long).rejects.toMatchObject({ status: 429 });
    expect(calls).toBe(1);

    calls = 0;
    const often = retryRateLimited(async () => {
      calls++;
      throw new ApiError(429, 'rate_limited', '', undefined, 1);
    });
    await expect(often).rejects.toMatchObject({ status: 429 });
    expect(calls).toBe(4);

    await expect(retryRateLimited(async () => Promise.reject(new ApiError(403, 'forbidden', '')))).rejects.toMatchObject({ status: 403 });
  });
});
