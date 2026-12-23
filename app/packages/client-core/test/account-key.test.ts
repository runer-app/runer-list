import { afterEach, describe, expect, test, vi } from 'vitest';
import { ClientCore, type ClientCoreOptions } from '../src/core/core.js';
import type { HttpResponse, Platform, Transport } from '../src/platform/index.js';
import type { Readable } from '../src/readable.js';
import { MemoryServer } from './platform-node/memory-server.js';
import { createMemoryPlatform } from './platform-node/memory.js';
import { NodeVault } from './platform-node/vault.js';

// A change of account key whose answer is lost (E2EE §9.2): what the app does until it knows, and how much it asks.

const SERVER = 'https://runer.test';
const OPTS: ClientCoreOptions = { sync: { backoff: { firstMs: 5, maxMs: 20, jitterMs: 1 }, snapshotDelayMs: () => 0 } };
const REKEY = 'POST /v1/account/rekey';
const CHALLENGE = 'POST /v1/account/rekey/challenge';
const BUNDLE = 'GET /v1/account/bundle';
const LOGIN = 'POST /v1/auth/login';
const running: ClientCore[] = [];
let server: MemoryServer;

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const c of running.splice(0)) await c.stop();
});

/** A device's network: counts what was asked, and `on` may swallow or change an answer. */
class Net implements Transport {
  seen: { route: string; body: Record<string, string> }[] = [];
  on: (route: string, send: () => Promise<HttpResponse>) => Promise<HttpResponse> = (_, send) => send();
  private readonly inner = server.transport();
  request(method: string, path: string, body?: unknown): Promise<HttpResponse> {
    const route = `${method} ${path}`;
    this.seen.push({ route, body: body as Record<string, string> });
    return this.on(route, () => this.inner.request(method, path, body));
  }
  openSocket(path: string) {
    return this.inner.openSocket(path);
  }
  count(route: string): number {
    return this.seen.filter((s) => s.route === route).length;
  }
}

function value<T>(r: Readable<T>): T {
  let v!: T;
  r.subscribe((x) => (v = x))();
  return v;
}

const lost = () => Promise.reject(new Error('connection lost'));
/** The server takes the key; its answer and every check after it are lost. */
const answerLost: Net['on'] = async (route, send) => {
  if (route === REKEY) await send();
  return route === REKEY || route === BUNDLE ? lost() : send();
};
/** The request never reaches the server. */
const requestLost: Net['on'] = (route, send) => (route === REKEY ? lost() : send());

async function until(what: string, ok: () => boolean): Promise<void> {
  const end = Date.now() + 5000;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const settled = () => new Promise((r) => setTimeout(r, 60));

async function start(): Promise<{ core: ClientCore; net: Net; p: Platform; old: string[] }> {
  server = new MemoryServer();
  const net = new Net();
  const p = createMemoryPlatform({ transport: net });
  const { core, accountKeyWords: old } = await ClientCore.signUp(p, SERVER, '', OPTS);
  running.push(core);
  await until('online', () => value(core.connection) === 'online');
  await settled();
  net.seen = [];
  return { core, net, p, old };
}

async function restart(p: Platform, core: ClientCore, on: Net['on'] = (_, send) => send()): Promise<{ core: ClientCore; net: Net; p: Platform }> {
  await core.stop();
  running.splice(running.indexOf(core), 1);
  const net = new Net();
  net.on = on;
  const again = createMemoryPlatform({ vault: new NodeVault((p.vault as NodeVault).device), storage: p.storage, transport: net });
  const [back] = await ClientCore.resume(again, OPTS);
  running.push(back!);
  return { core: back!, net, p: again };
}

const words = (core: ClientCore): string[] => {
  const c = value(core.keyChange);
  if (c === null || typeof c !== 'object') throw new Error(`no new words: ${String(c)}`);
  return c.words;
};

async function signsIn(with_: string[]): Promise<boolean> {
  const core = await ClientCore.signIn(createMemoryPlatform({ transport: server.transport() }), SERVER, with_, OPTS).catch(() => null);
  await core?.stop();
  return core !== null;
}

/** Reconnects once and lets everything a connection starts finish. */
async function reconnect(core: ClientCore): Promise<void> {
  server.drop();
  await until('offline', () => value(core.connection) !== 'online');
  await until('online again', () => value(core.connection) === 'online');
  await settled();
}

const later = (ms: number) => {
  const now = Date.now.bind(Date);
  vi.spyOn(Date, 'now').mockImplementation(() => now() + ms);
};

describe('a change of account key', () => {
  test('answered: one request, no check, and the new words stay until they are saved, also over a restart', async () => {
    const { core, net, p, old } = await start();
    const { accountKeyWords } = await core.changeAccountKey();
    expect([net.count(REKEY), net.count(BUNDLE)]).toEqual([1, 0]);
    expect(words(core)).toEqual(accountKeyWords);
    expect(accountKeyWords).not.toEqual(old);

    const again = await restart(p, core);
    expect(words(again.core)).toEqual(accountKeyWords);
    await again.core.keyChangeSeen();
    expect(value(again.core.keyChange)).toBeNull();
    const last = await restart(again.p, again.core);
    expect(value(last.core.keyChange)).toBeNull();
  });

  test('without a connection it fails and nothing is pending', async () => {
    const { core, net, old } = await start();
    net.on = lost;
    await expect(core.changeAccountKey()).rejects.toThrow();
    expect(value(core.keyChange)).toBeNull();
    expect(await core.showAccountKey()).toEqual(old);
  });

  test('only the answer lost: the one check settles it at once', async () => {
    const { core, net, old } = await start();
    net.on = async (route, send) => {
      const r = await send();
      return route === REKEY ? lost() : r;
    };
    const { accountKeyWords } = await core.changeAccountKey();
    expect([net.count(REKEY), net.count(BUNDLE)]).toEqual([1, 1]);
    expect(await signsIn(accountKeyWords)).toBe(true);
    expect(await signsIn(old)).toBe(false);
  });

  test('checks failing: exactly one per connection, never the old words, and the first answer settles it', async () => {
    const { core, net } = await start();
    net.on = answerLost;
    await expect(core.changeAccountKey()).rejects.toThrow();
    expect(value(core.keyChange)).toBe('unconfirmed');
    await expect(core.showAccountKey()).rejects.toThrow();
    for (let connects = 1; connects <= 5; connects++) {
      await reconnect(core);
      expect(net.count(BUNDLE)).toBe(1 + connects);
      expect(value(core.keyChange)).toBe('unconfirmed');
    }
    expect(net.count(REKEY)).toBe(1);

    net.on = (_, send) => send();
    await reconnect(core);
    expect(net.count(BUNDLE)).toBe(7);
    expect(await signsIn(words(core))).toBe(true);
    await reconnect(core);
    expect(net.count(BUNDLE)).toBe(7);
  });

  test('a broken bundle never switches keys, never removes the new one, and is asked for once per connection', async () => {
    const { core, net } = await start();
    net.on = async (route, send) => {
      const r = await send();
      if (route === REKEY) return lost();
      return route === BUNDLE ? { ...r, body: { data: { identity_bundle: 'AAAA', bundle_gen: 2 } } } : r;
    };
    await expect(core.changeAccountKey()).rejects.toThrow();
    later(10 * 60_000);
    for (let i = 0; i < 3; i++) await reconnect(core);
    expect([net.count(BUNDLE), net.count(REKEY), value(core.keyChange)]).toEqual([4, 1, 'unconfirmed']);

    net.on = (_, send) => send();
    await reconnect(core);
    expect(await signsIn(words(core))).toBe(true);
  });

  test('closed before the answer: the next start signs in with the new key and shows the words after one check', async () => {
    const { core, net, p } = await start();
    net.on = answerLost;
    await expect(core.changeAccountKey()).rejects.toThrow();
    const { core: back, net: after } = await restart(p, core);
    await until('the new words', () => value(back.keyChange) !== 'unconfirmed');
    await settled();
    // The old key twice, as ever, then the new one.
    expect([after.count(LOGIN), after.count(BUNDLE), after.count(REKEY)]).toEqual([3, 1, 0]);
    expect(await signsIn(words(back))).toBe(true);
    expect(value(back.connection)).toBe('online');
  });

  test('a login with the old key, refused while the new one is being switched in, tries the new one', async () => {
    const { core, net } = await start();
    const account = core['account'];
    const oldPub = account['authPub'];
    await core.changeAccountKey();
    const newPub = account['authPub'];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let refused = 0;
    net.on = async (route, send) => {
      const r = await send();
      if (route === LOGIN && r.status === 401 && ++refused === 2) await held;
      return r;
    };
    // The login began before the switch, and its refusal arrives after it.
    account['authPub'] = oldPub;
    server.expireSessions();
    await until('the old key refused twice', () => refused === 2);
    account['authPub'] = newPub;
    release();
    await until('online again', () => value(core.connection) === 'online');
    expect(refused).toBe(2);
  });

  test('both keys refused: two logins with each, then signed out, and nothing more is asked', async () => {
    const { core, net, p } = await start();
    net.on = answerLost;
    await expect(core.changeAccountKey()).rejects.toThrow();
    const refuse: Net['on'] = async (route, send) => {
      if (route === LOGIN) server.refuseNextLogin();
      return send();
    };
    const { core: back, net: after } = await restart(p, core, refuse);
    await until('signed out', () => value(back.connection) === 'signed-out');
    await settled();
    const asked = after.seen.length;
    await new Promise((r) => setTimeout(r, 300));
    expect(after.seen.length).toBe(asked);
    // The connection, and the settings a start fetches, may each have tried: two rounds at most.
    expect(after.count(LOGIN) % 4).toBe(0);
    expect(after.count(LOGIN)).toBeLessThanOrEqual(8);
  });

  test('"Try again" after the server took it: that key is found, and no other is sent', async () => {
    const { core, net } = await start();
    net.on = answerLost;
    await expect(core.changeAccountKey()).rejects.toThrow();
    net.on = (_, send) => send();
    const { accountKeyWords } = await core.changeAccountKey();
    expect(net.count(REKEY)).toBe(1);
    expect(await signsIn(accountKeyWords)).toBe(true);
  });

  test('"Try again" when it never arrived sends the same key', async () => {
    const { core, net } = await start();
    net.on = requestLost;
    await expect(core.changeAccountKey()).rejects.toThrow();
    await expect(core.changeAccountKey()).rejects.toThrow();
    net.on = (_, send) => send();
    const { accountKeyWords } = await core.changeAccountKey();
    const keys = net.seen.filter((s) => s.route === REKEY).map((s) => s.body.new_auth_pub);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(await signsIn(accountKeyWords)).toBe(true);
  });

  test('never taken: kept while the request may be on its way, then removed, and the old words work', async () => {
    const { core, net, p, old } = await start();
    net.on = requestLost;
    await expect(core.changeAccountKey()).rejects.toThrow();
    await reconnect(core);
    expect(value(core.keyChange)).toBe('unconfirmed');
    expect([net.count(BUNDLE), net.count(CHALLENGE)]).toEqual([2, 1]);

    later(121_000);
    await reconnect(core);
    // The check, a fresh challenge that ends the old one, and the last look.
    expect([net.count(BUNDLE), net.count(CHALLENGE)]).toEqual([4, 2]);
    expect(value(core.keyChange)).toBe('kept');
    expect(await core.showAccountKey()).toEqual(old);
    expect(await signsIn(old)).toBe(true);
    await reconnect(core);
    expect(net.count(BUNDLE)).toBe(4);
    expect(await p.vault.pendingAccountKey((await p.vault.storedAccounts())[0]!.account)).toBeNull();
  });

  test('taken in the last moment: the look after the fresh challenge finds it', async () => {
    const { core, net } = await start();
    let late: (() => Promise<HttpResponse>) | undefined;
    net.on = async (route, send) => {
      if (route === REKEY) {
        late = send;
        return lost();
      }
      // The held request arrives just before the challenge that would have ended it.
      if (route === CHALLENGE && late !== undefined) await late();
      return send();
    };
    await expect(core.changeAccountKey()).rejects.toThrow();
    later(121_000);
    await reconnect(core);
    expect(await signsIn(words(core))).toBe(true);
  });

  test('left connected: one timer checks at two minutes, and a failed check doesn’t start another', async () => {
    for (const fails of [false, true]) {
      const { core, net } = await start();
      net.on = requestLost;
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      await expect(core.changeAccountKey()).rejects.toThrow();
      if (fails) net.on = (route, send) => (route === BUNDLE ? lost() : send());
      await vi.advanceTimersByTimeAsync(119_000);
      expect(net.count(BUNDLE)).toBe(1);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect([net.count(BUNDLE), net.count(CHALLENGE)]).toEqual(fails ? [2, 1] : [3, 2]);
      expect(value(core.keyChange)).toBe(fails ? 'unconfirmed' : 'kept');
      vi.useRealTimers();
    }
  });

  test('the first check lost too, and no new connection: the timer still finds the key', async () => {
    const { core, net } = await start();
    net.on = answerLost;
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await expect(core.changeAccountKey()).rejects.toThrow();
    net.on = (_, send) => send();
    await vi.advanceTimersByTimeAsync(125_000);
    expect(net.count(BUNDLE)).toBe(2);
    expect(words(core)).toHaveLength(12);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect([net.count(BUNDLE), net.count(REKEY)]).toEqual([2, 1]);
  });

  test('"Try again" after the old attempt is dropped never says the old words work while the new key is on its way', async () => {
    const { core, net, old } = await start();
    net.on = requestLost;
    await expect(core.changeAccountKey()).rejects.toThrow();
    later(121_000);

    // Dropped, and then no connection for a new one: nothing was sent, so the old words do work.
    net.on = async (route, send) => (route === CHALLENGE && net.count(CHALLENGE) > 2 ? lost() : send());
    const told: unknown[] = [];
    const off = core.keyChange.subscribe((v) => told.push(v));
    await expect(core.changeAccountKey()).rejects.toThrow();
    expect(value(core.keyChange)).toBe('kept');
    expect(await core.showAccountKey()).toEqual(old);

    // And with one: at no point after that key is saved.
    vi.restoreAllMocks();
    net.on = requestLost;
    await expect(core.changeAccountKey()).rejects.toThrow();
    expect(value(core.keyChange)).toBe('unconfirmed');
    later(121_000);
    told.length = 0;
    let during: unknown;
    net.on = (route, send) => {
      if (route === REKEY) during = value(core.keyChange);
      return send();
    };
    const { accountKeyWords } = await core.changeAccountKey();
    off();
    expect(during).toBe('unconfirmed');
    expect(told).toEqual([{ words: accountKeyWords }]);
    expect(await signsIn(accountKeyWords)).toBe(true);
  });

  test('an answer that never comes is given up on after 30 seconds', async () => {
    const { core, net } = await start();
    net.on = async (route, send) => {
      const r = await send();
      return route === REKEY ? new Promise<never>(() => undefined) : r;
    };
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const change = core.changeAccountKey();
    await vi.advanceTimersByTimeAsync(31_000);
    expect((await change).accountKeyWords).toEqual(words(core));
    expect([net.count(REKEY), net.count(BUNDLE)]).toEqual([1, 1]);
  });

  test('signing out forgets a pending key', async () => {
    const { core, net, p } = await start();
    net.on = answerLost;
    await expect(core.changeAccountKey()).rejects.toThrow();
    running.splice(running.indexOf(core), 1);
    await core.signOut();
    expect(await ClientCore.resume(createMemoryPlatform({ vault: new NodeVault((p.vault as NodeVault).device), storage: p.storage, transport: net }), OPTS)).toEqual([]);
  });
});
