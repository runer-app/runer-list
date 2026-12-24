import { afterEach, describe, expect, test, vi } from 'vitest';
import { ClientCore, type ClientCoreOptions } from '../src/core/core.js';
import type { Platform, Transport, WidgetSnapshot } from '../src/platform/index.js';
import type { Readable } from '../src/readable.js';
import { MemoryServer } from './platform-node/memory-server.js';
import { createMemoryPlatform, ManualLifecycle, RecordingNotifier } from './platform-node/memory.js';
import { NodeVault } from './platform-node/vault.js';

// The facade against the in-process server and the real vault: what the UI sees.

const SERVER = 'https://runer.test';
const NOW = new Date(2026, 9, 2, 12, 0);
const TODAY = '2026-10-02';
const OPTS: ClientCoreOptions = {
  sync: { backoff: { firstMs: 5, maxMs: 20, jitterMs: 1 }, snapshotDelayMs: () => 0 },
  now: () => NOW,
  reminderText: { generic: 'Påmindelse', inbox: 'Indbakke' },
};
const running: ClientCore[] = [];
let server: MemoryServer;

afterEach(async () => {
  for (const c of running.splice(0)) await c.stop();
});

function device(transport: Transport = server.transport()): Platform {
  return createMemoryPlatform({ transport });
}

/** The same device after a restart: keychain, vault store and local store kept. */
function restart(p: Platform, transport: Transport = server.transport()): Platform {
  return createMemoryPlatform({ vault: new NodeVault((p.vault as NodeVault).device), storage: p.storage, transport });
}

const failing: Transport = { request: () => Promise.reject(new Error('offline')), openSocket: () => Promise.reject(new Error('offline')) };

async function signedUp(p: Platform = device()): Promise<{ core: ClientCore; words: string[] }> {
  const { core, accountKeyWords } = await ClientCore.signUp(p, SERVER, '', OPTS);
  running.push(core);
  return { core, words: accountKeyWords };
}

function value<T>(r: Readable<T>): T {
  let v!: T;
  r.subscribe((x) => (v = x))();
  return v;
}

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('ClientCore', () => {
  test('the thin slice: sign up, capture to the Inbox, see it in Today, restart offline, still there', async () => {
    server = new MemoryServer();
    const p = device();
    const { core, words } = await signedUp(p);
    expect(words).toHaveLength(12);

    const inbox = core.list(core.inbox);
    expect(inbox.inbox).toBe(true);
    expect(inbox.role).toBe('owner');
    inbox.addTask('call the plumber', { due: TODAY });
    inbox.addTask('someday');

    expect(value(core.today).map((t) => t.item.title)).toEqual(['call the plumber']);
    await until('the Inbox summary', () => value(core.lists).some((l) => l.inbox && l.openTasks === 2));
    expect(value(core.lists)).toEqual([expect.objectContaining({ id: core.inbox, name: '', inbox: true, role: 'owner', shared: false, openTasks: 2, doneTasks: 0 })]);
    await until('online', () => value(core.connection) === 'online');
    await core.stop();
    running.splice(running.indexOf(core), 1);

    const [back] = await ClientCore.resume(restart(p, failing), OPTS);
    running.push(back!);
    expect(back!.inbox).toBe(core.inbox);
    expect(value(back!.today).map((t) => t.item.title)).toEqual(['call the plumber']);
    expect(value(back!.list(back!.inbox).content).items.map((i) => i.title)).toEqual(['call the plumber', 'someday']);
    expect(value(back!.connection)).not.toBe('online');
  });

  test('lists, My tasks and search follow edits from another device', async () => {
    server = new MemoryServer();
    const { core: a, words } = await signedUp();
    const b = (await ClientCore.signIn(device(), SERVER, words, OPTS))!;
    running.push(b);

    const groceries = await a.createList('Groceries');
    a.list(groceries).addTask('milk', { due: '2026-10-05' });
    a.list(groceries).addTask('flour', { due: '2026-12-24' });

    await until('Groceries on b', () => value(b.lists).some((l) => l.name === 'Groceries' && l.openTasks === 2));
    const mine = value(b.myTasks);
    expect(mine.upcoming.map((t) => t.item.title)).toEqual(['milk']);
    expect(mine.planned.map((t) => t.item.title)).toEqual(['flour']);
    expect((await b.search('mil')).map((h) => h.item?.title)).toEqual(['milk']);
    expect(value(b.lists).map((l) => l.inbox)).toEqual([true, false]);
  });

  test('moving from the Inbox to a list keeps the item id', async () => {
    server = new MemoryServer();
    const { core } = await signedUp();
    const list = await core.createList('Home');
    const id = core.list(core.inbox).addTask('paint the fence');
    expect(core.list(core.inbox).moveToList(id, list)).toBe(true);
    expect(value(core.list(list).content).items.map((i) => i.id)).toEqual([id]);
    expect(value(core.list(core.inbox).content).items).toEqual([]);
  });

  test('a list the server lost, or has no room for, takes and gives no task, on any device', async () => {
    server = new MemoryServer();
    const { core, words } = await signedUp();
    const other = (await ClientCore.signIn(device(), SERVER, words, OPTS))!;
    running.push(other);
    const titles = (c: ClientCore, id: string) => value(c.list(id).content).items.map((i) => i.title);
    const readOnly = (id: string) => value(core.lists).find((l) => l.id === id)?.readOnly;

    const lost = await core.createList('Lost');
    core.list(lost).addTask('theirs');
    const milk = core.list(core.inbox).addTask('milk');
    await until('both on the other device', () => value(other.lists).length === 2 && titles(other, core.inbox).length === 1 && titles(other, lost).length === 1);
    expect(readOnly(lost)).toBe(false);

    server.offline = true;
    server.drop();
    await until('offline', () => value(core.connection) === 'offline');
    server.groups.delete(lost);
    const full = await core.createList('Full');
    core.list(full).addTask('theirs');
    server.plan.listsPerAccount = 0;
    server.offline = false;
    await until('both locked', () => readOnly(lost) === true && readOnly(full) === true);
    expect(value(core.list(lost).content).lost).toBe(true);
    expect(value(core.list(full).content).noRoom).toBe(true);

    for (const id of [lost, full]) {
      expect(core.list(core.inbox).moveToList(milk, id)).toBe(false);
      expect(core.list(id).moveToList(value(core.list(id).content).items[0]!.id, core.inbox)).toBe(false);
      expect(titles(core, id)).toEqual(['theirs']);
    }
    expect(core.list(core.inbox).moveToList(milk, '00'.repeat(32))).toBe(false); // a list that is gone
    expect(titles(core, core.inbox)).toEqual(['milk']);
    // What this device did reaches the other one: the task is still there.
    core.list(core.inbox).addTask('after');
    await until('the next edit on the other device', () => titles(other, core.inbox).includes('after'));
    expect(titles(other, core.inbox)).toEqual(['milk', 'after']);
  });

  test('warnings are a Readable, and the vault refuses what the owner of the Inbox may not do', async () => {
    server = new MemoryServer();
    const { core } = await signedUp();
    expect(value(core.warnings)).toEqual([]);
    expect(() => core.list('00'.repeat(32))).toThrow();
    await expect(core.list(core.inbox).leave()).rejects.toThrow(/owner can't leave/);
    await expect(core.list(core.inbox).createInvite()).rejects.toThrow(/Inbox is never shared/);
  });

  test('a device signed out by a key change stops: it does not sign itself back in', async () => {
    server = new MemoryServer();
    const { core: a, words } = await signedUp();
    const b = (await ClientCore.signIn(device(), SERVER, words, OPTS))!;
    running.push(b);
    await until('b online', () => value(b.connection) === 'online');

    await a.changeAccountKey();
    server.drop(); // the real server closes the revoked socket

    await until('b signed out', () => value(b.connection) === 'signed-out');
    await until('a back online', () => value(a.connection) === 'online');
  });

  test('a key change reaches a device that restarts, too', async () => {
    server = new MemoryServer();
    const p = device();
    const { core: b, words } = await signedUp(p);
    await until('b online', () => value(b.connection) === 'online');
    const a = (await ClientCore.signIn(device(), SERVER, words, OPTS))!;
    running.push(a);
    await b.stop();
    running.splice(running.indexOf(b), 1);

    await a.changeAccountKey();

    const [again] = await ClientCore.resume(restart(p), OPTS);
    running.push(again!);
    await until('signed out after the restart', () => value(again!.connection) === 'signed-out');
  });

  test('a name changed offline shows at once, survives a restart, and reaches other devices once back online', async () => {
    server = new MemoryServer();
    const p = device();
    const { core: a, words } = await signedUp(p);
    await until('online', () => value(a.connection) === 'online');

    server.offline = true;
    server.drop();
    await a.setName('Anna');
    expect(value(a.name)).toBe('Anna');
    await a.stop();
    running.splice(running.indexOf(a), 1);

    const [again] = await ClientCore.resume(restart(p), OPTS);
    running.push(again!);
    expect(value(again!.name)).toBe('Anna');

    server.offline = false;
    server.drop();
    await until('back online', () => value(again!.connection) === 'online');
    let seen = '';
    for (let i = 0; i < 100 && seen !== 'Anna'; i++) {
      const other = (await ClientCore.signIn(device(), SERVER, words, OPTS))!;
      seen = value(other.name);
      await other.stop();
    }
    expect(seen).toBe('Anna');
  });

  test('deleting the account from one device signs out the others', async () => {
    server = new MemoryServer();
    const { core: a, words } = await signedUp();
    const b = (await ClientCore.signIn(device(), SERVER, words, OPTS))!;
    running.push(b);
    await until('b online', () => value(b.connection) === 'online');

    await a.deleteAccount();
    running.splice(running.indexOf(a), 1);
    server.drop();

    await until('b signed out', () => value(b.connection) === 'signed-out');
  });

  test('an expired session signs in again by itself, also with the socket open', async () => {
    server = new MemoryServer();
    const { core } = await signedUp();
    await until('online', () => value(core.connection) === 'online');
    server.expireSessions();
    await until('back online', () => value(core.connection) === 'online');
  });

  test('a stale challenge is not a sign-out: one refused login is tried again', async () => {
    server = new MemoryServer();
    const { core } = await signedUp();
    await until('online', () => value(core.connection) === 'online');
    server.refuseNextLogin();
    server.expireSessions();
    await until('back online', () => value(core.connection) === 'online');
  });

  test('a failed connection is not a sign-out', async () => {
    server = new MemoryServer();
    const { core } = await signedUp();
    await until('online', () => value(core.connection) === 'online');
    server.offline = true;
    server.drop();
    await until('offline', () => value(core.connection) === 'offline');
    expect(value(core.connection)).not.toBe('signed-out');
  });

  test('the network going away shows at once, even if the socket never reports it', async () => {
    server = new MemoryServer();
    const p = device();
    const { core } = await signedUp(p);
    await until('online', () => value(core.connection) === 'online');
    server.offline = true; // the socket stays open: nothing closes it
    (p.lifecycle as ManualLifecycle).goOffline();
    expect(value(core.connection)).toBe('offline');
  });

  test('a name changed offline is sent on reconnecting, and a connecting device picks it up', async () => {
    server = new MemoryServer();
    const { core, words } = await signedUp();
    await until('online', () => value(core.connection) === 'online');
    const other = await ClientCore.signIn(device(), SERVER, words, OPTS);
    running.push(other!);
    await until('other online', () => value(other!.connection) === 'online');

    server.offline = true;
    server.drop();
    await until('offline', () => value(core.connection) === 'offline');
    await core.setName('Anna');
    server.offline = false;
    await until('back online', () => value(core.connection) === 'online' && value(other!.connection) === 'online');
    await until('other restarted its connection', () => {
      server.drop();
      return value(other!.name) === 'Anna';
    });
  });

  test('a name that could not be sent goes by itself once the network is back, with the socket open all along', async () => {
    server = new MemoryServer();
    const { core, words } = await signedUp();
    await until('online', () => value(core.connection) === 'online');
    const p = device();
    const other = (await ClientCore.signIn(p, SERVER, words, OPTS))!;
    running.push(other);
    await until('other online', () => value(other.connection) === 'online');

    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      server.offline = true; // a blip: neither socket is dropped
      await core.setName('Anna');
      await vi.advanceTimersByTimeAsync(0);
      server.offline = false;
      await vi.advanceTimersByTimeAsync(30_000);
    } finally {
      vi.useRealTimers();
    }
    // No push: the other device takes it when it next comes to the foreground.
    await until('other has the name', () => {
      (p.lifecycle as ManualLifecycle).foreground();
      return value(other.name) === 'Anna';
    });
  });

  test('the date and Today move on at local midnight, and on a wake or the foreground after a midnight that was slept through', async () => {
    server = new MemoryServer();
    const clock = { now: new Date(2026, 10, 12, 23, 59, 30) };
    const p = device();
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const { core } = await ClientCore.signUp(p, SERVER, '', { ...OPTS, now: () => clock.now });
      running.push(core);
      core.list(core.inbox).addTask('pay the rent', { due: '2026-11-13' });
      expect(value(core.date)).toBe('2026-11-12');
      expect(value(core.today)).toEqual([]);

      // The timer: 30 s to midnight, and a second more.
      clock.now = new Date(2026, 10, 13, 0, 0, 1);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(value(core.date)).toBe('2026-11-13');
      expect(value(core.today).map((r) => r.item.title)).toEqual(['pay the rent']);

      // Asleep past the next midnight, the timer not fired yet: a wake takes it up, and so does the foreground.
      clock.now = new Date(2026, 10, 14, 7, 0);
      await (p.lifecycle as ManualLifecycle).wake();
      expect(value(core.date)).toBe('2026-11-14');
      expect(value(core.today).map((r) => r.overdue)).toEqual([true]);
      clock.now = new Date(2026, 10, 15, 7, 0);
      (p.lifecycle as ManualLifecycle).foreground();
      expect(value(core.date)).toBe('2026-11-15');
    } finally {
      vi.useRealTimers();
    }
  });

  test('sign-out forgets the account on this device', async () => {
    server = new MemoryServer();
    const p = device();
    const { core } = await signedUp(p);
    await core.signOut();
    expect(value(core.connection)).toBe('signed-out');
    expect(await ClientCore.resume(restart(p), OPTS)).toEqual([]);
  });

  test('Today and My tasks keep the order the user dragged them into, across the user’s devices', async () => {
    server = new MemoryServer();
    const { core, words } = await signedUp();
    const inbox = core.list(core.inbox);
    const [a, b, c] = ['a', 'b', 'c'].map((t) => inbox.addTask(t, { due: TODAY })) as [string, string, string];
    expect(value(core.today).map((r) => r.item.title)).toEqual(['a', 'b', 'c']);
    core.setTaskOrder([c, a]);
    expect(value(core.today).map((r) => r.item.title)).toEqual(['c', 'a', 'b']);
    expect(value(core.myTasks).today.map((r) => r.item.title)).toEqual(['c', 'a', 'b']);

    const other = await ClientCore.signIn(device(), SERVER, words, OPTS);
    running.push(other!);
    await until('the order on the other device', () => value(other!.today).map((r) => r.item.title).join() === 'c,a,b');
    void b;
  });

  describe('the log', () => {
    const logged = () => {
      const lines: string[] = [];
      return { lines, opts: { ...OPTS, sync: { ...OPTS.sync, log: (m: string) => void lines.push(m) } } };
    };

    test('follows a reminder to the OS in counts and durations, and says when handing it over failed', async () => {
      server = new MemoryServer();
      const p = device();
      const { lines, opts } = logged();
      const { core } = await ClientCore.signUp(p, SERVER, '', opts);
      running.push(core);
      await until('the permission', () => lines.includes('reminders: permission granted'));
      core.list(core.inbox).addTask('water the plants', { remindAt: NOW.getTime() + 120_000 });
      await until('handed over', () => lines.includes('reminders: plan accepted'));
      expect(lines).toContain('reminders: 1 upcoming, next in 120 s');

      p.notifications.replaceAll = () => Promise.reject(Object.assign(new Error('water the plants'), { code: 'notify' }));
      core.list(core.inbox).addTask('feed the cat', { remindAt: NOW.getTime() + 60_000 });
      await until('the failure', () => lines.includes('reminders: plan not accepted: notify'));
      expect(lines.join('\n')).not.toMatch(/water|cat|Indbakke/);
    });

    test('a change of permission is logged once; the same answer again is not', async () => {
      server = new MemoryServer();
      const p = device();
      p.notifications = new RecordingNotifier(64, 'prompt');
      const { lines, opts } = logged();
      const { core } = await ClientCore.signUp(p, SERVER, '', opts);
      running.push(core);
      await until('the permission', () => lines.includes('reminders: permission prompt'));
      await core.notificationPermission();
      await core.requestNotificationPermission();
      await core.notificationPermission();
      expect(lines.filter((l) => l.startsWith('reminders: permission'))).toEqual(['reminders: permission prompt', 'reminders: permission granted']);
    });

    test('is emptied on sign-out, which is then all it says', async () => {
      server = new MemoryServer();
      const { lines, opts } = logged();
      const clearLog = () => Promise.resolve(void lines.splice(0));
      const { core } = await ClientCore.signUp(device(), SERVER, '', { ...opts, clearLog });
      await core.signOut();
      expect(lines).toEqual(['app: signed out']);
    });

    test('an update coming in is no line of its own', async () => {
      server = new MemoryServer();
      const { lines, opts } = logged();
      const { core, accountKeyWords } = await ClientCore.signUp(device(), SERVER, '', opts);
      running.push(core);
      const other = (await ClientCore.signIn(device(), SERVER, accountKeyWords, OPTS))!;
      running.push(other);
      await until('online', () => value(core.connection) === 'online' && value(other.connection) === 'online');
      await until('caught up', () => lines.some((l) => l.includes('caught up')));
      const before = lines.length;
      other.list(other.inbox).addTask('from the other device');
      await until('it arrives', () => value(core.list(core.inbox).content).items.length === 1);
      expect(lines.slice(before).filter((l) => l.includes('update'))).toEqual([]);
    });
  });

  describe('reminders', () => {
    const at = NOW.getTime() + 3_600_000;

    test('are scheduled after every change, with the list name as body; the Inbox gets the UI’s name for it', async () => {
      server = new MemoryServer();
      const p = device();
      const notifier = p.notifications as RecordingNotifier;
      const { core } = await signedUp(p);
      const inbox = core.list(core.inbox);
      const id = inbox.addTask('water the plants', { remindAt: at });
      await until('scheduled', () => notifier.scheduled.length === 1);
      expect(notifier.scheduled[0]).toEqual({ id: `${core.inbox}:${id}`, at: new Date(at), title: 'water the plants', body: 'Indbakke' });

      const calls = notifier.calls;
      inbox.addNote('no reminder here');
      await new Promise((r) => setTimeout(r, 20));
      expect(notifier.calls).toBe(calls); // nothing changed for the OS

      inbox.toggleDone(id);
      await until('cleared', () => notifier.scheduled.length === 0);
    });

    test('the privacy setting hides titles, and is kept across restarts', async () => {
      server = new MemoryServer();
      const p = device();
      const { core } = await signedUp(p);
      expect(value(core.settings)).toEqual({ reminderTitles: true, widgetTitles: true });
      await core.setReminderTitles(false);
      core.list(core.inbox).addTask('see the doctor', { remindAt: at });
      const notifier = p.notifications as RecordingNotifier;
      await until('scheduled', () => notifier.scheduled.length === 1);
      expect(notifier.scheduled[0]!.title).toBe('Påmindelse');
      expect(notifier.scheduled[0]).not.toHaveProperty('body');
      await core.stop();
      running.splice(running.indexOf(core), 1);

      const again = restart(p);
      const [back] = await ClientCore.resume(again, OPTS);
      running.push(back!);
      expect(value(back!.settings)).toEqual({ reminderTitles: false, widgetTitles: true });
      await until('scheduled again', () => (again.notifications as RecordingNotifier).scheduled[0]?.title === 'Påmindelse');
    });

    test('the privacy settings and the theme follow the account: a connected device applies a change at once, reminders and widget included', async () => {
      server = new MemoryServer();
      const { core: phone, words } = await signedUp();
      const saved: (WidgetSnapshot | null)[] = [];
      const lp = createMemoryPlatform({ transport: server.transport(), widget: { save: async (s) => void saved.push(s) } });
      const laptop = (await ClientCore.signIn(lp, SERVER, words, OPTS))!;
      running.push(laptop);
      await until('the laptop is connected', () => value(laptop.connection) === 'online');
      laptop.list(laptop.inbox).addTask('see the doctor', { due: TODAY, remindAt: at });
      const notifier = lp.notifications as RecordingNotifier;
      await until('scheduled with its title', () => notifier.scheduled[0]?.title === 'see the doctor');

      await phone.setReminderTitles(false);
      await phone.setWidgetTitles(false);
      await phone.setTheme('harbor');
      await until('the laptop has them', () => value(laptop.settings).theme === 'harbor' && !value(laptop.settings).widgetTitles);
      expect(value(laptop.settings)).toEqual({ reminderTitles: false, widgetTitles: false, theme: 'harbor' });
      await until('rescheduled with the generic text', () => notifier.scheduled[0]?.title === 'Påmindelse');
      expect(notifier.scheduled[0]).not.toHaveProperty('body');
      await until('the widget has dates only', () => saved.at(-1)?.tasks[0]?.title === undefined);

      // A theme only a newer app knows still arrives; the UI treats it as unset.
      await laptop.setTheme('aurora');
      await until('the phone has it', () => value(phone.settings).theme === 'aurora');
    });

    test("this device's old privacy settings go to an account that has none, and leave the device once the account has them", async () => {
      server = new MemoryServer();
      const p = device();
      const { core, words } = await signedUp(p);
      await core.stop();
      running.splice(running.indexOf(core), 1);
      // As an app from before kept them: on this device only.
      const handle = (await p.vault.storedAccounts())[0]!.account;
      const row = (v: object) => p.storage.put('settings', handle, new TextEncoder().encode(JSON.stringify(v)));
      await row({ reminderTitles: false, widgetTitles: true });

      const again = restart(p);
      const [back] = await ClientCore.resume(again, OPTS);
      running.push(back!);
      expect(value(back!.settings)).toEqual({ reminderTitles: false, widgetTitles: true });
      const other = (await ClientCore.signIn(device(), SERVER, words, OPTS))!;
      running.push(other);
      await until('the account has them', () => value(other.settings).reminderTitles === false);
      expect(value(other.settings)).toEqual({ reminderTitles: false, widgetTitles: true });
      await until('the device row no longer has them', async () => {
        const kept = await p.storage.get('settings', handle);
        return kept !== null && new TextDecoder().decode(kept) === '{}';
      });

      // An account that has a value keeps it: a device still holding an old one doesn't overwrite it.
      await other.setReminderTitles(true);
      await back!.stop();
      running.splice(running.indexOf(back!), 1);
      await row({ reminderTitles: false });
      const [third] = await ClientCore.resume(restart(p), OPTS);
      running.push(third!);
      await until('it has the account’s value', () => value(third!.settings).reminderTitles === true);
      await new Promise((r) => setTimeout(r, 50));
      expect(value(other.settings).reminderTitles).toBe(true);
      expect(value(third!.settings).reminderTitles).toBe(true);
    });

    test('sign-out unschedules them; permission is asked through the core', async () => {
      server = new MemoryServer();
      const p = device();
      p.notifications = new RecordingNotifier(64, 'prompt');
      const notifier = p.notifications as RecordingNotifier;
      const { core } = await signedUp(p);
      expect(await core.notificationPermission()).toBe('prompt');
      expect(await core.requestNotificationPermission()).toBe('granted');
      core.list(core.inbox).addTask('pay rent', { remindAt: at });
      await until('scheduled', () => notifier.scheduled.length === 1);
      await core.signOut();
      expect(notifier.scheduled).toEqual([]);
    });

    test('a background wake catches up on another device’s reminder, schedules it, and closes the socket again', async () => {
      server = new MemoryServer();
      const { core: a, words } = await signedUp();
      const phone = createMemoryPlatform({ transport: server.transport(), info: { kind: 'ios' } });
      const life = phone.lifecycle as ManualLifecycle;
      const notifier = phone.notifications as RecordingNotifier;
      const b = (await ClientCore.signIn(phone, SERVER, words, OPTS))!;
      running.push(b);
      await until('online', () => value(b.connection) === 'online');
      life.background();
      await until('offline', () => value(b.connection) === 'offline');

      const id = a.list(a.inbox).addTask('water the plants', { remindAt: at });
      await new Promise((r) => setTimeout(r, 50));
      expect(notifier.scheduled).toEqual([]); // no socket in the background

      await life.wake();
      expect(notifier.scheduled).toEqual([{ id: `${a.inbox}:${id}`, at: new Date(at), title: 'water the plants', body: 'Indbakke' }]);
      await until('offline again', () => value(b.connection) === 'offline');
    });

    test('the widget gets Today in the user’s order, then tomorrow, with times, lists and the clock; dates only with titles off, and the theme; nothing after sign-out', async () => {
      server = new MemoryServer();
      const saved: (WidgetSnapshot | null)[] = [];
      const p = createMemoryPlatform({ transport: server.transport(), widget: { save: async (s) => void saved.push(s) } });
      const { core } = await signedUp(p);
      expect(core.hasWidget).toBe(true);
      const inbox = core.list(core.inbox);
      const late = inbox.addTask('file taxes', { due: '2026-10-01' });
      const now = inbox.addTask('call the plumber', { due: TODAY });
      const work = await core.createList('Work');
      const nine = new Date(2026, 9, 3, 9, 0).getTime();
      core.list(work).addTask('stand-up', { due: '2026-10-03', remindAt: nine });
      inbox.addTask('next week', { due: '2026-10-09' });
      inbox.addTask('someday');
      core.setTaskOrder([now, late]);
      await core.setClock('24h');
      await until('saved', () => saved.at(-1)?.tasks.length === 3 && saved.at(-1)?.tasks[0]?.title === 'call the plumber' && saved.at(-1)?.clock === '24h');
      expect(saved.at(-1)).toEqual({
        tasks: [
          { due: TODAY, title: 'call the plumber', list: 'Indbakke' },
          { due: '2026-10-01', title: 'file taxes', list: 'Indbakke' },
          { due: '2026-10-03', title: 'stand-up', at: nine, list: 'Work' },
        ],
        clock: '24h',
      });

      const writes = saved.length;
      inbox.addNote('not a task');
      await new Promise((r) => setTimeout(r, 20));
      expect(saved).toHaveLength(writes); // nothing changed for the widget

      await core.setWidgetTitles(false);
      expect(value(core.settings).widgetTitles).toBe(false);
      expect(saved.at(-1)).toEqual({ tasks: [{ due: TODAY }, { due: '2026-10-01' }, { due: '2026-10-03' }] });
      core.setWidgetTheme('harbor'); // the theme is no secret: kept with counts only
      expect(saved.at(-1)).toEqual({ tasks: [{ due: TODAY }, { due: '2026-10-01' }, { due: '2026-10-03' }], theme: 'harbor' });

      await core.signOut();
      running.splice(running.indexOf(core), 1);
      expect(saved.at(-1)).toBeNull();
    });

    describe('on a phone without the permission', () => {
      /** A phone, or `before` restarted. */
      function phone(perm: 'granted' | 'denied' | 'prompt', before?: Platform): Platform {
        const kept = before === undefined ? {} : { vault: new NodeVault((before.vault as NodeVault).device), storage: before.storage };
        return createMemoryPlatform({ transport: server.transport(), info: { kind: 'ios' }, notifications: new RecordingNotifier(64, perm), ...kept });
      }

      test('setting a reminder asks once; the reminder is kept whatever the answer', async () => {
        server = new MemoryServer();
        const p = phone('prompt');
        const notifier = p.notifications as RecordingNotifier;
        notifier.answer = 'denied';
        const { core } = await signedUp(p);
        const inbox = core.list(core.inbox);
        inbox.addTask('no reminder');
        await new Promise((r) => setTimeout(r, 20));
        expect(notifier.asked).toBe(0);

        const id = inbox.addTask('pay rent', { remindAt: at });
        await until('asked', () => value(core.notifications) === 'denied');
        expect(notifier.asked).toBe(1);
        expect(value(inbox.content).items.find((i) => i.id === id)).toMatchObject({ remindAt: at });

        inbox.setReminder(id, at + 60_000);
        await new Promise((r) => setTimeout(r, 20));
        expect(notifier.asked).toBe(1);
      });

      test('setting one with setReminder asks too, and a grant hands the plan over again', async () => {
        server = new MemoryServer();
        const p = phone('prompt');
        const notifier = p.notifications as RecordingNotifier;
        const { core } = await signedUp(p);
        const inbox = core.list(core.inbox);
        const id = inbox.addTask('pay rent');
        await until('the permission', () => value(core.notifications) === 'prompt');
        const calls = notifier.calls;
        inbox.setReminder(id, at);
        await until('granted', () => value(core.notifications) === 'granted');
        expect(notifier.asked).toBe(1);
        await until('handed over twice', () => notifier.calls >= calls + 2);
        expect(notifier.scheduled).toHaveLength(1);
      });

      test('the desktop is never asked on set', async () => {
        server = new MemoryServer();
        const p = device();
        p.notifications = new RecordingNotifier(64, 'prompt');
        const { core } = await signedUp(p);
        core.list(core.inbox).addTask('pay rent', { remindAt: at });
        await new Promise((r) => setTimeout(r, 20));
        expect((p.notifications as RecordingNotifier).asked).toBe(0);
        expect(value(core.reminderHint)).toBeNull();
      });

      test('the hint shows while there are upcoming reminders; with prompt it can’t be dismissed', async () => {
        server = new MemoryServer();
        const { core: desk, words } = await signedUp();
        const p = phone('prompt');
        const b = (await ClientCore.signIn(p, SERVER, words, OPTS))!;
        running.push(b);
        await until('the permission', () => value(b.notifications) === 'prompt');
        expect(value(b.reminderHint)).toBeNull();

        // Set on the other device: this phone never asked.
        desk.list(desk.inbox).addTask('water the plants', { remindAt: at });
        await until('the hint', () => value(b.reminderHint) === 'prompt');
        expect((p.notifications as RecordingNotifier).asked).toBe(0);
        await b.dismissReminderHint();
        expect(value(b.reminderHint)).toBe('prompt');

        await b.requestNotificationPermission();
        expect(value(b.reminderHint)).toBeNull();
      });

      test('with denied it can be dismissed, here only and across restarts, until the permission changes', async () => {
        server = new MemoryServer();
        const p = phone('denied');
        const notifier = p.notifications as RecordingNotifier;
        const { core } = await signedUp(p);
        core.list(core.inbox).addTask('water the plants', { remindAt: at });
        await until('the hint', () => value(core.reminderHint) === 'denied');
        expect(notifier.asked).toBe(0);
        await core.openNotificationSettings();
        expect(notifier.settingsOpened).toBe(1);
        await core.dismissReminderHint();
        expect(value(core.reminderHint)).toBeNull();
        await core.stop();
        running.splice(running.indexOf(core), 1);

        const again = phone('denied', p);
        const [back] = await ClientCore.resume(again, OPTS);
        running.push(back!);
        await until('the plan', () => (again.notifications as RecordingNotifier).scheduled.length === 1);
        expect(value(back!.reminderHint)).toBeNull();

        // Turned on in Settings and off again: the hint is back.
        const settings = again.notifications as RecordingNotifier;
        settings.perm = 'granted';
        (again.lifecycle as ManualLifecycle).foreground();
        await until('granted', () => value(back!.notifications) === 'granted');
        settings.perm = 'denied';
        (again.lifecycle as ManualLifecycle).foreground();
        await until('the hint again', () => value(back!.reminderHint) === 'denied');
      });

      test('the permission goes into each plan’s log line', async () => {
        server = new MemoryServer();
        const lines: string[] = [];
        const p = phone('denied');
        const { core } = await ClientCore.signUp(p, SERVER, '', { ...OPTS, sync: { ...OPTS.sync, log: (m: string) => void lines.push(m) } });
        running.push(core);
        await until('the permission', () => value(core.notifications) === 'denied');
        core.list(core.inbox).addTask('water the plants', { remindAt: NOW.getTime() + 120_000 });
        await until('the plan', () => lines.includes('reminders: 1 upcoming, next in 120 s, permission denied'));
      });
    });

    test('a wake that can’t reach the server still ends, within its bound', async () => {
      server = new MemoryServer();
      const { words } = await signedUp();
      const phone = createMemoryPlatform({ transport: server.transport(), info: { kind: 'ios' } });
      const life = phone.lifecycle as ManualLifecycle;
      const b = (await ClientCore.signIn(phone, SERVER, words, { ...OPTS, sync: { ...OPTS.sync, wakeMs: 100 } }))!;
      running.push(b);
      life.background();
      server.offline = true;
      const start = Date.now();
      await life.wake();
      expect(Date.now() - start).toBeLessThan(1000);
    });
  });
});
