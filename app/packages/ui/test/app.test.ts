import { get } from 'svelte/store';
import { ApiError, ClientCore, Writable, type ClientCoreOptions, type Platform, type SecurityWarning, type Transport } from '@runer/client-core';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { MemoryServer } from '../../client-core/test/platform-node/memory-server.js';
import { createMemoryPlatform } from '../../client-core/test/platform-node/memory.js';
import { NodeVault } from '../../client-core/test/platform-node/vault.js';
import App from '../src/App.svelte';
import { errorMessage, logFailures } from '../src/messages.js';
import Main from '../src/screens/Main.svelte';
import Warnings from '../src/screens/Warnings.svelte';
import type { Shell } from '../src/shell.js';

// The thin slice through the real components and ClientCore, on the
// in-process server and the real vault.

const SERVER = 'https://runer.test';
const OPTS: ClientCoreOptions = { sync: { backoff: { firstMs: 5, maxMs: 20, jitterMs: 1 }, snapshotDelayMs: () => 0 } };
const cores: ClientCore[] = [];

afterEach(async () => {
  cleanup();
  for (const c of cores.splice(0)) await c.stop();
});

/** A shell on one device's platform, as apps/tauri builds it. */
function shellOn(platform: Platform): Shell {
  const keep = <T extends ClientCore | null>(c: T) => (c !== null && cores.push(c), c);
  return {
    defaultServer: SERVER,
    resume: async () => keep((await ClientCore.resume(platform, OPTS))[0] ?? null),
    signUp: async (server, name) => {
      const r = await ClientCore.signUp(platform, server, name, OPTS);
      keep(r.core);
      return r;
    },
    signIn: async (server, words) => keep(await ClientCore.signIn(platform, server, words, OPTS)),
  };
}

/** What the Rust side rejects with when the network fails. */
const unreachable = () => Object.assign(new Error('error sending request for url (https://runer.test/v1)'), { code: 'network' });

const offline: Transport = { request: () => Promise.reject(new Error('offline')), openSocket: () => Promise.reject(new Error('offline')) };

describe('failures in plain words', () => {
  test('each error gets a sentence, never its own text, and its code goes to the log', () => {
    const log: string[] = [];
    logFailures((line) => log.push(line));
    const network = 'Couldn’t reach the server. Check the address and your connection.';
    const failed = 'That didn’t work. Check your connection and try again.';
    expect(errorMessage(unreachable())).toBe(network);
    expect(errorMessage(new Error('network: HTTP 502 from something in front of the server'))).toBe(network);
    expect(errorMessage(new ApiError(401, 'invalid_credentials', 'HTTP 401'))).toMatch(/^This server doesn’t know that key/);
    expect(errorMessage(new ApiError(403, 'list_limit', 'list_limit', 1))).toBe('You can have one list of your own.');
    expect(errorMessage(new ApiError(426, 'client_too_old', 'HTTP 426'))).toMatch(/too old for its server/);
    expect(errorMessage(new ApiError(500, 'unknown', 'HTTP 500'))).toBe(failed);
    expect(errorMessage('boom')).toBe(failed);
    expect(errorMessage(undefined)).toBe(failed);
    expect(log[0]).toBe('ui: failed: network');
    logFailures(() => undefined);
  });

  test('sign-in with a key the server doesn’t know, and with no network; create account with no network', async () => {
    const elsewhere = createMemoryPlatform({ transport: new MemoryServer().transport() });
    const { core, accountKeyWords } = await ClientCore.signUp(elsewhere, SERVER, '', OPTS);
    cores.push(core);
    const signIn = async () => {
      await fireEvent.click(await screen.findByRole('button', { name: 'Sign in with my account key' }));
      await fireEvent.input(screen.getByRole('textbox', { name: 'Account key' }), { target: { value: accountKeyWords.join(' ') } });
      await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      return (await screen.findByRole('alert')).textContent;
    };
    render(App, { shell: shellOn(createMemoryPlatform({ transport: new MemoryServer().transport() })) });
    expect(await signIn()).toMatch(/^This server doesn’t know that key/);
    cleanup();

    const down: Transport = { request: () => Promise.reject(unreachable()), openSocket: () => Promise.reject(unreachable()) };
    render(App, { shell: shellOn(createMemoryPlatform({ transport: down })) });
    expect(await signIn()).toMatch(/^Couldn’t reach the server/);
    await fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Create account' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Create account' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/^Couldn’t reach the server/);
  });
});

describe('a new device', () => {
  test('says it is fetching until the lists are here, not that there are none', async () => {
    const server = new MemoryServer();
    const { core, accountKeyWords } = await ClientCore.signUp(createMemoryPlatform({ transport: server.transport() }), SERVER, '', OPTS);
    cores.push(core);
    await core.createList('Recipes');

    // The list of lists hangs until `answer`.
    const real = server.transport();
    let answer = () => {};
    const held = new Promise<void>((r) => (answer = r));
    const slow: Transport = {
      request: async (method, path, body) => {
        if (path === '/v1/groups') await held;
        return real.request(method, path, body);
      },
      openSocket: (path) => real.openSocket(path),
    };
    const device = (await ClientCore.signIn(createMemoryPlatform({ transport: slow }), SERVER, accountKeyWords, OPTS))!;
    cores.push(device);
    render(Main, { core: device, signedOut: vi.fn() });
    const main = within(screen.getByRole('main'));
    expect(main.getByText('Fetching your lists…')).toBeTruthy(); // Today
    await fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Lists' }));
    expect(main.getByText('Fetching your lists…')).toBeTruthy();
    expect(main.queryByText(/No lists yet/)).toBeNull();

    answer();
    expect(await main.findByRole('button', { name: /Recipes/ })).toBeTruthy();
    await waitFor(() => expect(main.queryByText('Fetching your lists…')).toBeNull());
    await fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Today' }));
    await waitFor(() => expect(main.getByText('A clear day')).toBeTruthy());
  });

  test('an account with no lists says so once that is known', async () => {
    const server = new MemoryServer();
    const { core, accountKeyWords } = await ClientCore.signUp(createMemoryPlatform({ transport: server.transport() }), SERVER, '', OPTS);
    cores.push(core);
    const device = (await ClientCore.signIn(createMemoryPlatform({ transport: server.transport() }), SERVER, accountKeyWords, OPTS))!;
    cores.push(device);
    render(Main, { core: device, signedOut: vi.fn() });
    await fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Lists' }));
    expect(await screen.findByText(/No lists yet/)).toBeTruthy();
  });
});

describe('security warnings', () => {
  test('each ends with something to do; a list’s says to compare the people too, not only the codes', async () => {
    const { core } = await ClientCore.signUp(createMemoryPlatform({ transport: new MemoryServer().transport() }), SERVER, '', OPTS);
    cores.push(core);
    const warnings: SecurityWarning[] = [
      ...(['log-fork', 'log-rollback', 'withheld-removal'] as const).map((kind) => ({ kind, list: core.inbox })),
      { kind: 'bundle-rollback' },
      { kind: 'invite-already-used' },
    ];
    const lists = (shared: boolean) => new Writable(get(core.lists).map((l) => ({ ...l, shared })));
    const shown = (shared: boolean) => ({ warnings: new Writable(warnings), lists: lists(shared) }) as unknown as ClientCore;
    const { rerender } = render(Warnings, { core: shown(true), back: () => {} });
    const texts = screen.getAllByRole('listitem').map((li) => li.textContent);
    expect(texts).toHaveLength(5);
    for (const text of texts.slice(0, 3)) expect(text).toMatch(/the same people with the same safety codes\. If not, stop using the list\.\s*$/);
    expect(texts[2]).toMatch(/This can happen when people edit at the same time/);
    expect(texts[3]).toMatch(/Ask whoever runs it/);
    expect(texts[4]).toMatch(/Ask the owner to check who joined/);

    // Alone in the list, there is nobody to compare with.
    await rerender({ core: shown(false) });
    const alone = screen.getAllByRole('listitem').map((li) => li.textContent);
    for (const text of alone.slice(0, 2)) expect(text).toMatch(/Ask whoever runs the server if it was restored from a backup\./);
    for (const text of alone.slice(0, 2)) expect(text).not.toMatch(/safety codes/);
  });
});

describe('the app', () => {
  test('its own title bar: minimize, maximize then restore, and close, on every screen', async () => {
    let report: (maximized: boolean) => void = () => {};
    const controls = {
      minimize: vi.fn(() => Promise.resolve()),
      toggleMaximize: vi.fn(() => Promise.resolve(report(true))),
      close: vi.fn(() => Promise.resolve()),
      onMaximized: (cb: (m: boolean) => void) => ((report = cb), cb(false), () => {}),
    };
    render(App, { shell: { ...shellOn(createMemoryPlatform({ transport: new MemoryServer().transport() })), windowControls: controls } });
    await screen.findByRole('button', { name: 'Minimize' });
    await fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Maximize' }));
    expect(await screen.findByRole('button', { name: 'Restore' })).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect([controls.minimize, controls.toggleMaximize, controls.close].map((f) => f.mock.calls.length)).toEqual([1, 1, 1]);
  });

  test('no title bar buttons where the system draws them', async () => {
    render(App, { shell: shellOn(createMemoryPlatform({ transport: new MemoryServer().transport() })) });
    await waitFor(() => expect(screen.queryByText('Opening…')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Minimize' })).toBeNull();
  });

  test('a list the server lost: put off, asked again when opened, then kept', async () => {
    const server = new MemoryServer();
    const p = createMemoryPlatform({ transport: server.transport() });
    const { core } = await ClientCore.signUp(p, SERVER, '', OPTS);
    const id = await core.createList('Recipes');
    core.list(id).addTask('Soup');
    await core.stop();
    server.groups.delete(id);
    render(App, { shell: shellOn(p) });

    let ask = await screen.findByRole('alertdialog', { name: 'The server no longer has “Recipes”' });
    await fireEvent.keyDown(ask, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: /Recipes/ }));
    ask = await screen.findByRole('alertdialog');
    await fireEvent.click(within(ask).getByRole('button', { name: 'Keep' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(server.groups.get(id)?.updates.length).toBeGreaterThan(0));
    expect(screen.getByRole('heading', { name: 'Recipes' })).toBeTruthy();
  });

  test('a change the server refuses: the list says so, also after a restart, and stays editable', async () => {
    const server = new MemoryServer();
    const p = createMemoryPlatform({ transport: server.transport() });
    const { core } = await ClientCore.signUp(p, SERVER, '', OPTS);
    const id = await core.createList('Recipes');
    server.trouble = (f) => (f.t === 'update' ? { code: 'too-large', detail: 'update exceeds size limit' } : undefined);
    core.list(id).addTask('Soup');
    await waitFor(() => expect(server.received.some((f) => f.t === 'update')).toBe(true));
    await new Promise((r) => setTimeout(r, 50));
    await core.stop();
    render(App, { shell: shellOn(p) });

    await fireEvent.click(within(await screen.findByRole('navigation')).getByRole('button', { name: /Recipes/ }));
    expect(await screen.findByText('Some changes here couldn’t be synced. They are only on this device.')).toBeTruthy();
    expect(screen.getByDisplayValue('Soup').closest('[inert]')).toBeNull();
  });

  test('a paste or drop that makes a text too long is refused with a message; a note counts as a whole', async () => {
    const p = createMemoryPlatform({ transport: new MemoryServer().transport() });
    const { core } = await ClientCore.signUp(p, SERVER, '', OPTS);
    const id = await core.createList('Recipes');
    core.list(id).addTask('Soup');
    core.list(id).addNote(`${'x'.repeat(99_000)}\nshort`);
    await core.stop();
    render(App, { shell: shellOn(p) });
    await fireEvent.click(within(await screen.findByRole('navigation')).getByRole('button', { name: /Recipes/ }));
    const message = 'Text can be up to 100,000 characters.';
    const data = (n: number) => ({ getData: () => 'y'.repeat(n) });
    const task = await screen.findByDisplayValue('Soup');

    // `false`: the browser is told not to put the text in.
    expect(await fireEvent.paste(task, { clipboardData: data(500) })).toBe(true);
    expect(screen.queryByText(message)).toBeNull();
    expect(await fireEvent.paste(screen.getByDisplayValue('short'), { clipboardData: data(1000) })).toBe(false);
    expect(await screen.findByText(message)).toBeTruthy();
    expect(await fireEvent.paste(task, { clipboardData: data(99_997) })).toBe(false);
    expect(await fireEvent.drop(task, { dataTransfer: data(99_997) })).toBe(false);
    (task as HTMLTextAreaElement).setSelectionRange(0, 4); // replaces what is selected
    expect(await fireEvent.paste(task, { clipboardData: data(100_000) })).toBe(true);
  });

  test('a downloaded update offers "Restart to update"; an install that fails says so', async () => {
    const p = createMemoryPlatform({ transport: new MemoryServer().transport() });
    await (await ClientCore.signUp(p, SERVER, '', OPTS)).core.stop();
    let ready = () => {};
    const restart = vi.fn(() => Promise.reject(new Error('installer')));
    render(App, { shell: { ...shellOn(p), update: { onReady: (cb) => void (ready = cb), restart } } });
    await screen.findByRole('navigation');
    expect(screen.queryByRole('button', { name: 'Restart to update' })).toBeNull();

    ready();
    await fireEvent.click(await screen.findByRole('button', { name: 'Restart to update' }));
    expect(restart).toHaveBeenCalledOnce();
    expect(await screen.findByText(/couldn’t be installed/)).toBeTruthy();
  });

  test('a reminder that comes due shows a banner that can be dismissed', async () => {
    const p = createMemoryPlatform({ transport: new MemoryServer().transport() });
    await (await ClientCore.signUp(p, SERVER, '', OPTS)).core.stop();
    let due: (r: { title: string }) => void = () => {};
    render(App, { shell: { ...shellOn(p), onReminder: (cb) => ((due = cb), () => {}) } });
    await screen.findByRole('navigation');
    due({ title: 'Reminder' });
    expect((await screen.findByRole('alert')).textContent).toContain('Reminder');
    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('Welcome → create account → 12 words → confirm 3 → Today → capture → restart → still there', async () => {
    const server = new MemoryServer();
    const p = createMemoryPlatform({ transport: server.transport() });
    render(App, { shell: shellOn(p) });

    // Welcome says what an account takes: a 12-word key, and no password.
    expect(await screen.findByText('No password. Just a 12-word key.')).toBeTruthy();

    // A name is offered, and nothing else is asked for: the account is created with the field left empty.
    await fireEvent.click(await screen.findByRole('button', { name: 'Create account' }));
    expect(await screen.findByText(/only shown to the people you share lists with/)).toBeTruthy();
    expect(((await screen.findByRole('textbox', { name: 'Your name (optional)' })) as HTMLInputElement).value).toBe('');
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    await fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    const list = await screen.findByRole('list', { name: 'Your account key' });
    const words = within(list)
      .getAllByRole('listitem')
      .map((li) => li.querySelector('.word')!.textContent!);
    expect(words).toHaveLength(12);
    // The words are copied or written down, not printed.
    expect(screen.queryByRole('button', { name: /Print/ })).toBeNull();

    // Copy puts the words on the clipboard in the form sign-in takes.
    let clip = '';
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (s: string) => void (clip = s) }, configurable: true });
    await fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy();
    expect(clip).toBe(words.join(' '));

    // The button opens the app only once the key is marked saved.
    const open = screen.getByRole('button', { name: 'Open Runer' }) as HTMLButtonElement;
    expect(open.disabled).toBe(true);
    await fireEvent.click(screen.getByRole('checkbox', { name: 'I’ve saved my key somewhere safe' }));
    await fireEvent.click(open);

    expect(await screen.findByRole('heading', { name: 'Today' })).toBeTruthy();
    const capture = screen.getByRole('textbox', { name: 'Add a task for today' });
    await fireEvent.input(capture, { target: { value: 'call the plumber' } });
    await fireEvent.submit(capture.closest('form')!);
    expect(await screen.findByText('call the plumber')).toBeTruthy();
    expect((capture as HTMLInputElement).value).toBe('');

    // The Inbox holds it too.
    await fireEvent.click(screen.getByRole('button', { name: /Inbox/ }));
    expect(await screen.findByRole('heading', { name: 'Inbox' })).toBeTruthy();
    expect(screen.getByDisplayValue('call the plumber')).toBeTruthy();

    // Quit, reopen with no network: still there.
    cleanup();
    for (const c of cores.splice(0)) await c.stop();
    const again = createMemoryPlatform({ vault: new NodeVault((p.vault as NodeVault).device), storage: p.storage, transport: offline });
    render(App, { shell: shellOn(again) });
    expect(await screen.findByText('call the plumber')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Offline|Connecting/));
  });

  test('your own server: the field starts blank, and Cancel goes back to the hosted one', async () => {
    render(App, { shell: shellOn(createMemoryPlatform({ transport: offline })) });
    const create = () => screen.getByRole('button', { name: 'Create account' }) as HTMLButtonElement;

    await fireEvent.click(await screen.findByRole('button', { name: 'Use your own server' }));
    const field = screen.getByRole('textbox', { name: 'Server' }) as HTMLInputElement;
    expect(field.value).toBe('');
    expect(field.placeholder).not.toBe('');
    expect(screen.queryByText(SERVER)).toBeNull();
    expect(create().disabled).toBe(true);

    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('textbox', { name: 'Server' })).toBeNull();
    expect(create().disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'Use your own server' })).toBeTruthy();
  });

  test('sign in refuses a typo before any request', async () => {
    const server = new MemoryServer();
    const requests: string[] = [];
    const t = server.transport();
    const p = createMemoryPlatform({ transport: { ...t, request: (m, path, b) => (requests.push(path), t.request(m, path, b)) } });
    render(App, { shell: shellOn(p) });
    await fireEvent.click(await screen.findByRole('button', { name: 'Sign in with my account key' }));
    await fireEvent.input(screen.getByRole('textbox', { name: 'Account key' }), { target: { value: Array(12).fill('abandon').join(' ') } });
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/valid key/);
    expect(requests).toEqual([]);
  });

  test('words the server doesn’t know, as after a deleted account, are refused with a message', async () => {
    const server = new MemoryServer();
    render(App, { shell: shellOn(createMemoryPlatform({ transport: server.transport() })) });
    await fireEvent.click(await screen.findByRole('button', { name: 'Sign in with my account key' }));
    const words = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
    await fireEvent.input(screen.getByRole('textbox', { name: 'Account key' }), { target: { value: words } });
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/\w/);
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
  });

  test('a new device signing in shows a notice on the others, which leads to Change account key and stays dismissed', async () => {
    const server = new MemoryServer();
    /** A transport whose `fetched` resolves once `GET /v1/account` (where the notices come from) has answered. */
    const watched = () => {
      const inner = server.transport();
      let done = () => {};
      const fetched = new Promise<void>((r) => (done = r));
      const transport: Transport = {
        ...inner,
        request: async (method, path, body) => {
          const res = await inner.request(method, path, body);
          if (method === 'GET' && path === '/v1/account' && res.status === 200) done();
          return res;
        },
      };
      return { transport, fetched };
    };
    const p = createMemoryPlatform({ transport: server.transport() });
    const { core, accountKeyWords: words } = await ClientCore.signUp(p, SERVER, '', OPTS);
    await core.stop();
    const second = watched();
    const other = createMemoryPlatform({ transport: second.transport });
    await (await ClientCore.signIn(other, SERVER, words, OPTS))!.stop();
    await second.fetched;

    // The device that signed in isn't told about itself.
    const otherAgain = watched();
    render(App, { shell: shellOn({ ...other, transport: otherAgain.transport }) });
    await screen.findByRole('navigation');
    await otherAgain.fetched;
    expect(screen.queryByText(/A new device signed in/)).toBeNull();
    cleanup();

    render(App, { shell: shellOn({ ...p, transport: server.transport() }) });
    const day = new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short' }).format(new Date());
    expect(await screen.findByText(`A new device signed in on ${day}.`)).toBeTruthy();
    expect(screen.getByText('Not you? Change your account key.')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Change account key' }));
    expect(await screen.findByRole('button', { name: 'Replace key…' })).toBeTruthy();

    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByText(/A new device signed in/)).toBeNull());
    cleanup();
    for (const c of cores.splice(0)) await c.stop();

    // Seen on this device: not shown again after a restart.
    const later = watched();
    render(App, { shell: shellOn({ ...p, transport: later.transport }) });
    await screen.findByRole('navigation');
    await later.fetched;
    expect(screen.queryByText(/A new device signed in/)).toBeNull();
  });
});
