import { ClientCore, type ClientCoreOptions, type Readable, type Transport } from '@runer/client-core';
import { afterEach, describe, expect, test } from 'vitest';
import { createMemoryPlatform } from '../packages/client-core/test/platform-node/memory.js';
import { device, restart, server, transport } from './device.js';
import { ProxyTransport } from './proxy.js';

// The facade against the server, without the UI.

const OPTS: ClientCoreOptions = { sync: { backoff: { firstMs: 50, maxMs: 200, jitterMs: 10 }, snapshotDelayMs: () => 0 } };
const running: ClientCore[] = [];

afterEach(async () => {
  for (const c of running.splice(0)) await c.stop();
});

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

describe('ClientCore', () => {
  test('sign up, capture to the Inbox, restart, still there and on a second device', async () => {
    const p = device();
    const { core, accountKeyWords } = await ClientCore.signUp(p, server.url, '', OPTS);
    running.push(core);
    core.list(core.inbox).addTask('call the plumber');
    await until('online', () => value(core.connection) === 'online');
    await until('the task on the server', () => value(core.lists).some((l) => l.inbox && l.openTasks === 1));
    await core.stop();
    running.pop();

    const [back] = await ClientCore.resume(restart(p), OPTS);
    running.push(back!);
    expect(value(back!.list(back!.inbox).content).items.map((i) => i.title)).toEqual(['call the plumber']);

    const other = (await ClientCore.signIn(device(), server.url, accountKeyWords, OPTS))!;
    running.push(other);
    await until('the task on the other device', () => value(other.lists).some((l) => l.inbox && l.openTasks === 1));
  });

  test('a connected device applies a settings change from another device at once, without reconnecting', async () => {
    const { core: phone, accountKeyWords } = await ClientCore.signUp(device(), server.url, '', OPTS);
    running.push(phone);
    const inner = transport();
    let sockets = 0;
    const counting: Transport = { request: (m, p, b) => inner.request(m, p, b), openSocket: (p) => (sockets++, inner.openSocket(p)) };
    const laptop = (await ClientCore.signIn(createMemoryPlatform({ transport: counting }), server.url, accountKeyWords, OPTS))!;
    running.push(laptop);
    await until('the laptop is connected', () => value(laptop.connection) === 'online');
    const opened = sockets;

    await phone.setTheme('harbor');
    await phone.setReminderTitles(false);
    await until('the laptop has them', () => value(laptop.settings).theme === 'harbor' && !value(laptop.settings).reminderTitles);
    expect(sockets).toBe(opened);
    expect(value(laptop.connection)).toBe('online');
  });

  test('a device whose network was gone during a change has it once the network is back, without a restart', async () => {
    const { core: phone, accountKeyWords } = await ClientCore.signUp(device(), server.url, '', OPTS);
    running.push(phone);
    const net = new ProxyTransport(transport());
    const laptop = (await ClientCore.signIn(createMemoryPlatform({ transport: net }), server.url, accountKeyWords, OPTS))!;
    running.push(laptop);
    await until('the laptop is connected', () => value(laptop.connection) === 'online');

    // Asleep: the network is gone, and the frame it would have had goes nowhere.
    net.offline = true;
    net.drop();
    await until('the laptop is offline', () => value(laptop.connection) === 'offline');
    await phone.setTheme('ember');
    await phone.setWidgetTitles(false);

    net.offline = false;
    await until('the laptop has them', () => value(laptop.settings).theme === 'ember' && !value(laptop.settings).widgetTitles);
  });
});
