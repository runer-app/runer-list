import { describe, expect, test } from 'vitest';
import { Account } from '../src/account/account.js';
import type { Platform, Transport } from '../src/platform/index.js';
import { MemoryServer } from './platform-node/memory-server.js';
import { createMemoryPlatform } from './platform-node/memory.js';

// The device id and the new-device notice (E2EE §3.4, §9.1), against the
// in-process server and the real vault. The real server's side: e2e/devices.test.ts.

const SERVER = 'https://runer.test';

/** A transport that records every login's `device_id`, and can answer `GET /v1/account` as an older server would. */
function recording(server: MemoryServer, logins: (string | undefined)[], old = false): Transport {
  const inner = server.transport();
  return {
    ...inner,
    request: async (method, path, body) => {
      if (path === '/v1/auth/login') logins.push((body as { device_id?: string }).device_id);
      const res = await inner.request(method, path, body);
      if (old && path === '/v1/account') delete (res.body as { data: { new_devices?: unknown } }).data.new_devices;
      return res;
    },
  };
}

const restart = (p: Platform, transport: Transport): Platform => ({ ...p, transport });

describe('devices', () => {
  test('every login from one install sends the same id, a restart too; another install sends another', async () => {
    const server = new MemoryServer();
    const logins: (string | undefined)[] = [];
    const p = createMemoryPlatform({ transport: recording(server, logins) });
    const { words } = await Account.signUp(p, SERVER);
    const [again] = await Account.resume(restart(p, recording(server, logins)));
    await again!.syncSettings();
    await Account.signIn(createMemoryPlatform({ transport: recording(server, logins) }), SERVER, words.join(' '));

    expect(logins).toHaveLength(3);
    expect(logins[0]).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(logins[1]).toBe(logins[0]);
    expect(logins[2]).not.toBe(logins[0]);
  });

  test('against a server without device notices there are none', async () => {
    const server = new MemoryServer();
    const { account: a, words } = await Account.signUp(createMemoryPlatform({ transport: recording(server, [], true) }), SERVER);
    await Account.signIn(createMemoryPlatform({ transport: server.transport() }), SERVER, words.join(' '));
    await a.syncSettings();
    expect(a.newDevices.value).toEqual([]);
    await a.dismissNewDevices(); // nothing to send
  });
});
