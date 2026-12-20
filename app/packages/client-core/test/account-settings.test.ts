import { describe, expect, test, vi } from 'vitest';
import { Account } from '../src/account/account.js';
import { toBase64url } from '../src/base64url.js';
import type { Platform, Transport } from '../src/platform/index.js';
import { MemoryServer } from './platform-node/memory-server.js';
import { createMemoryPlatform } from './platform-node/memory.js';

// The account's settings (E2EE §3.3): sealed for the server, the same on
// every device, against the in-process server and the real vault.

const SERVER = 'https://runer.test';

const device = (transport: Transport): Platform => createMemoryPlatform({ transport });

/** The same device after a restart: keychain, vault store and local store kept. */
const restart = (p: Platform, transport: Transport): Platform => ({ ...p, transport });

async function signIn(server: MemoryServer, words: string[], transport = server.transport()): Promise<Account> {
  return (await Account.signIn(device(transport), SERVER, words.join(' ')))!;
}

/** Writes `settings` as another, perhaps newer, app would: straight to the server at its current `settings_gen`. */
async function writeAs(a: Account, settings: object): Promise<void> {
  const { settings_gen } = await a.request<{ settings_gen: number }>('GET', '/v1/account');
  const sealed = await a.platform.vault.sealAccountSettings(a.handle, JSON.stringify(settings));
  await a.request('PUT', '/v1/account/settings', { settings_sealed: toBase64url(sealed), settings_gen });
}

describe('account settings', () => {
  test('a change is there at once, reaches the server sealed, and a second device has it', async () => {
    const server = new MemoryServer();
    const { account: a, words } = await Account.signUp(device(server.transport()), SERVER);
    expect(a.settings.value).toEqual({ v: 1 });

    await a.changeSettings({ clock: '24h' });
    expect(a.settings.value).toEqual({ v: 1, clock: '24h' });
    await a.syncSettings();
    const kept = await a.request<{ settings_sealed: string; settings_gen: number }>('GET', '/v1/account');
    expect(kept.settings_gen).toBe(1);
    expect(Buffer.from(kept.settings_sealed, 'base64url').includes('24h')).toBe(false);

    const b = await signIn(server, words);
    expect(b.settings.value).toEqual({ v: 1, clock: '24h' });

    // Without a connection there is no bell: the first device hears of the second one's change when it next asks.
    await b.changeSettings({ clock: '12h' });
    await b.syncSettings();
    expect(a.settings.value.clock).toBe('24h');
    await a.syncSettings();
    expect(a.settings.value.clock).toBe('12h');
  });

  test('the theme and the two privacy settings go to the server and to a second device like the others', async () => {
    const server = new MemoryServer();
    const { account: a, words } = await Account.signUp(device(server.transport()), SERVER);
    await a.changeSettings({ theme: 'harbor', reminderTitles: false, widgetTitles: false });
    await a.syncSettings();
    const b = await signIn(server, words);
    expect(b.settings.value).toEqual({ v: 1, theme: 'harbor', reminderTitles: false, widgetTitles: false });
    await b.changeSettings({ theme: 'ember', reminderTitles: true });
    await b.syncSettings();
    await a.syncSettings();
    expect(a.settings.value).toEqual({ v: 1, theme: 'ember', reminderTitles: true, widgetTitles: false });
  });

  test("a device's old values go to an account without them, once; an account's own values are kept, also when this device's copy is stale", async () => {
    const server = new MemoryServer();
    const p = device(server.transport());
    const { account: a, words } = await Account.signUp(p, SERVER);
    const b = await signIn(server, words);

    await a.handOver({ theme: 'harbor', reminderTitles: false });
    expect(a.settings.value).toEqual({ v: 1, theme: 'harbor', reminderTitles: false });
    await b.syncSettings();
    expect(b.settings.value).toEqual({ v: 1, theme: 'harbor', reminderTitles: false });

    // The other device changes the theme; this one restarts offline with its old copy and offers its old values again.
    await b.changeSettings({ theme: 'ember' });
    await b.syncSettings();
    server.offline = true;
    const [stale] = await Account.resume(restart(p, server.transport()));
    expect(stale!.settings.value.theme).toBe('harbor');
    await expect(stale!.handOver({ theme: 'default', reminderTitles: true, widgetTitles: false })).rejects.toThrow('offline');
    server.offline = false;
    await stale!.syncSettings();
    // Only what the account had no value for was taken.
    expect(stale!.settings.value).toEqual({ v: 1, theme: 'ember', reminderTitles: false, widgetTitles: false });
    await b.syncSettings();
    expect(b.settings.value).toEqual({ v: 1, theme: 'ember', reminderTitles: false, widgetTitles: false });

    // Taken once: nothing is offered again.
    const { settings_gen } = await stale!.request<{ settings_gen: number }>('GET', '/v1/account');
    await stale!.syncSettings();
    expect((await stale!.request<{ settings_gen: number }>('GET', '/v1/account')).settings_gen).toBe(settings_gen);
  });

  test('a `settings` frame fetches only for a newer settings_gen, and a flood of them makes few fetches', async () => {
    const server = new MemoryServer();
    const { account: a, words } = await Account.signUp(device(server.transport()), SERVER);
    const inner = server.transport();
    let fetches = 0;
    const b = await signIn(server, words, {
      ...inner,
      request: (method, path, body) => {
        if (method === 'GET' && path === '/v1/account') fetches++;
        return inner.request(method, path, body);
      },
    });
    fetches = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    try {
      // Not newer than what it holds: nothing to fetch.
      b.settingsChanged(0);
      b.settingsChanged(Number.NaN);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetches).toBe(0);

      await a.changeSettings({ theme: 'ember' });
      await a.syncSettings();
      b.settingsChanged(1);
      await vi.waitFor(() => expect(b.settings.value.theme).toBe('ember'));
      expect(fetches).toBe(1);

      // A hundred frames in a row: one more fetch, at the end of the window.
      await a.changeSettings({ theme: 'harbor' });
      await a.syncSettings();
      for (let i = 0; i < 100; i++) b.settingsChanged(2 + i);
      expect(fetches).toBe(1);
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.waitFor(() => expect(b.settings.value.theme).toBe('harbor'));
      expect(fetches).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a change made offline survives a restart and is sent once the server is back', async () => {
    const server = new MemoryServer();
    const p = device(server.transport());
    const { words } = await Account.signUp(p, SERVER);
    const b = await signIn(server, words);

    server.offline = true;
    const [offline] = await Account.resume(restart(p, server.transport()));
    await offline!.changeSettings({ clock: '12h' });
    await expect(offline!.syncSettings()).rejects.toThrow('offline');
    const [still] = await Account.resume(restart(p, server.transport()));
    expect(still!.settings.value).toEqual({ v: 1, clock: '12h' });

    server.offline = false;
    await still!.syncSettings();
    await b.syncSettings();
    expect(b.settings.value).toEqual({ v: 1, clock: '12h' });
  });

  test("a newer app's fields are kept, and a write that lost the race is reapplied on top of the winner's", async () => {
    const server = new MemoryServer();
    const { account: a, words } = await Account.signUp(device(server.transport()), SERVER);
    await writeAs(a, { v: 2, clock: '12h', theme: 'dark' });

    // Another device writes between this one's fetch and its write, once.
    const inner = server.transport();
    let raced = false;
    const b = await signIn(server, words, {
      ...inner,
      request: async (method, path, body) => {
        if (method === 'PUT' && path === '/v1/account/settings' && !raced) {
          raced = true;
          await writeAs(a, { v: 2, clock: '12h', theme: 'light' });
        }
        return inner.request(method, path, body);
      },
    });
    expect(b.settings.value).toEqual({ v: 2, clock: '12h', theme: 'dark' });

    await b.changeSettings({ clock: '24h' });
    await b.syncSettings();
    expect(raced).toBe(true);
    expect(b.settings.value).toEqual({ v: 2, clock: '24h', theme: 'light' });
    await a.syncSettings();
    expect(a.settings.value).toEqual({ v: 2, clock: '24h', theme: 'light' });
  });

  test("settings that don't open are ignored, and signing out forgets them here", async () => {
    const server = new MemoryServer();
    const p = device(server.transport());
    const { account: a } = await Account.signUp(p, SERVER);
    await a.changeSettings({ clock: '24h' });
    await a.syncSettings();

    const { account: stranger } = await Account.signUp(device(server.transport()), SERVER);
    const { settings_sealed, settings_gen } = await a.request<{ settings_sealed: string; settings_gen: number }>('GET', '/v1/account');
    await stranger.request('PUT', '/v1/account/settings', { settings_sealed, settings_gen: 0 });
    await stranger.syncSettings();
    expect(stranger.settings.value).toEqual({ v: 1 });
    expect(settings_gen).toBe(1);

    await a.signOut();
    expect(await p.storage.get('account-settings', a.handle)).toBeNull();
    expect(await p.storage.get('account-settings-unsent', a.handle)).toBeNull();
  });

  test('sign-up hands over the words even when the name can not be kept or sent', async () => {
    const server = new MemoryServer();
    // The platform refuses to seal settings, as a shell that doesn't allow the command does.
    const broken = device(server.transport());
    broken.vault.sealAccountSettings = () => Promise.reject(new Error('not allowed'));
    const { account, words } = await Account.signUp(broken, SERVER, 'Anna');
    expect(words).toHaveLength(12);
    expect(account.name.value).toBe('Anna');

    // The server away right after the account is made: the name is kept here and sent by the next sync.
    const p = device(server.transport());
    const login = server.transport();
    let requests = 0;
    const flaky: Transport = { ...login, request: (...args) => (++requests > 2 ? Promise.reject(new Error('offline')) : login.request(...args)) };
    const { account: a, words: kept } = await Account.signUp({ ...p, transport: flaky }, SERVER, 'Bo');
    expect([kept.length, a.name.value]).toEqual([12, 'Bo']);
    expect(await p.storage.get('account-settings-unsent', a.handle)).not.toBeNull();
  });
});
