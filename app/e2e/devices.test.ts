import { Account, type Platform } from '@runer/client-core';
import { describe, expect, test } from 'vitest';
import { device, restart, server } from './device.js';

// New-device notices against the real server (E2EE §3.4, §9.1): each install
// sends its device id at every login, and the server says which devices are new.

async function signIn(p: Platform, words: string[]): Promise<Account> {
  const a = await Account.signIn(p, server.url, words.join(' '));
  expect(a).not.toBeNull();
  return a!;
}

/** The same device started again: its account from the vault, signed in on its first request. */
async function resumed(p: Platform): Promise<Account> {
  const [a] = await Account.resume(restart(p));
  await a!.syncSettings();
  return a!;
}

describe('devices (E2EE §3.4, §9.1)', () => {
  test('a restart is not a new device: no notice anywhere', async () => {
    const p = device();
    const { account: a, words } = await Account.signUp(p, server.url);
    const q = device();
    await signIn(q, words);
    await a.syncSettings();
    await a.dismissNewDevices();

    const again = await resumed(p);
    expect(again.newDevices.value).toEqual([]);
    const other = await resumed(q);
    expect(other.newDevices.value).toEqual([]);
    await a.syncSettings();
    expect(a.newDevices.value).toEqual([]);
  });

  test('a new device: the others are told once, with the date; the new one is not', async () => {
    const p = device();
    const { account: a, words } = await Account.signUp(p, server.url);
    await a.syncSettings();
    expect(a.newDevices.value).toEqual([]);

    const before = Date.now();
    const b = await signIn(device(), words);
    await b.syncSettings();
    expect(b.newDevices.value).toEqual([]);

    await a.syncSettings();
    expect(a.newDevices.value).toHaveLength(1);
    const at = a.newDevices.value[0]!.getTime();
    expect(at).toBeGreaterThan(before - 5_000);
    expect(at).toBeLessThan(Date.now() + 5_000);
    // Still there after a restart until it is dismissed, and gone for good once it is.
    expect((await resumed(p)).newDevices.value).toHaveLength(1);
    await a.dismissNewDevices();
    expect(a.newDevices.value).toEqual([]);
    expect((await resumed(p)).newDevices.value).toEqual([]);

    // One that signs in after the notices were fetched still comes, even if those are dismissed later.
    await signIn(device(), words);
    await signIn(device(), words);
    await b.syncSettings();
    expect(b.newDevices.value).toHaveLength(2);
    await signIn(device(), words);
    await b.dismissNewDevices();
    await b.syncSettings();
    expect(b.newDevices.value).toHaveLength(1);
  });

  test('signing out and in again on the same install is a new device', async () => {
    const { account: a, words } = await Account.signUp(device(), server.url);
    const q = device();
    await (await signIn(q, words)).signOut();
    await a.syncSettings();
    await a.dismissNewDevices();
    await signIn(q, words);
    await a.syncSettings();
    expect(a.newDevices.value).toHaveLength(1);
  });
});
