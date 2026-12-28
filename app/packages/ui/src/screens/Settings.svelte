<script lang="ts">
  import type { ClientCore } from '@runer/client-core';
  import { onMount } from 'svelte';
  import { fromStore } from 'svelte/store';
  import { appearance, setMode, setTheme, THEMES } from '../appearance.svelte.js';
  import { deviceHour12 } from '../clock.svelte.js';
  import { t } from '../messages.js';
  import Confirm from '../components/Confirm.svelte';
  import KeyWords from '../components/KeyWords.svelte';
  import type { DebugLog, Shell } from '../shell.js';

  /**
   * Settings, one section per row: what it is on the
   * left, the controls on the right. The account key,
   * reminders and their privacy, the look, the time format, support with the
   * device's log, and the server and sign-out.
   */
  let {
    core,
    signedOut,
    help,
    debugLog,
    openSite,
    reportProblem,
    version,
    defaultServer,
  }: {
    core: ClientCore;
    signedOut: () => void;
    help: () => void;
    debugLog?: DebugLog | undefined;
    openSite?: Shell['openSite'];
    reportProblem?: Shell['reportProblem'];
    version?: string | undefined;
    /** The server this build signs up on: shown as "Runer" under Advanced. */
    defaultServer?: string | undefined;
  } = $props();

  const settings = $derived(fromStore(core.settings));
  const clockChoice = $derived(settings.current.clock ?? (deviceHour12() ? '12h' : '24h'));
  let words = $state<string[] | null>(null);
  const keyChange = $derived(fromStore(core.keyChange));
  // Words on screen are hidden the moment they may be the old ones.
  $effect(() => {
    if (keyChange.current !== null) words = null;
  });
  // Read again on every return to the foreground, so a change made in the OS's settings shows here.
  const notifications = $derived(fromStore(core.notifications));
  const permission = $derived(notifications.current ?? null);
  let error = $state('');
  const accountName = $derived(fromStore(core.name));
  let name = $state('');
  $effect.pre(() => {
    name = accountName.current;
  });

  const sameServer = (a: string, b: string) => a.trim().replace(/\/+$/, '') === b.trim().replace(/\/+$/, '');
  const onDefault = $derived(defaultServer !== undefined && sameServer(core.server, defaultServer));
  const server = $derived.by(() => {
    try {
      return new URL(core.server).host;
    } catch {
      return core.server;
    }
  });

  onMount(() => {
    void core.notificationPermission().catch(() => undefined);
  });

  // The device's log, newest first, in local time. Read when Show log is opened.
  let log = $state('');
  async function readLog() {
    const raw = (await debugLog?.read().catch(() => '')) ?? '';
    log = raw
      .split('\n')
      .filter((l) => l !== '')
      .reverse()
      .map((l) => {
        const at = new Date(Number(l.slice(0, l.indexOf(' '))));
        const when = at.toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
        return `${when}  ${l.slice(l.indexOf(' ') + 1)}`;
      })
      .join('\n');
  }

  /** Set when the mail app couldn't be opened: the address is shown instead, to write to by hand. */
  let noMailApp = $state(false);
  function report(run: () => Promise<void>) {
    noMailApp = false;
    void run().catch(() => (noMailApp = true));
  }

  async function guard(fn: () => Promise<void>, message = t('settings.failed')) {
    error = '';
    try {
      await fn();
    } catch {
      error = message;
      throw new Error(message);
    }
  }

  let trying = $state(false);
  async function tryAgain() {
    trying = true;
    // Still unconfirmed afterwards: the text above the button already says so.
    await core.changeAccountKey().catch(() => undefined);
    trying = false;
  }

  // Each time the sign-out question opens: what it would lose. The button waits for the answer, which has a time limit.
  let leaving = $state(false);
  let unsent = $state<'checking' | 'sending' | 'edits' | 'lists' | null>(null);
  $effect(() => {
    if (!leaving) return;
    let live = true;
    const show = (now: typeof unsent) => {
      if (live) unsent = now;
    };
    show('checking');
    // Not knowing is no reason to stay silent.
    core.unsent(() => show('sending')).then(show, () => show('edits'));
    return () => (live = false);
  });
  const signOutDetail = $derived(
    unsent === 'sending'
      ? t('settings.signOutSending')
      : unsent === 'edits'
        ? t('settings.signOutLosesEdits')
        : unsent === 'lists'
          ? t('settings.signOutLosesLists')
          : undefined,
  );

  // Redraws the switches and choices after a failed save, so they show what is kept and not what was pressed.
  let unsaved = $state(0);

  /** A setting is kept on this device first and sent later, so a failure here is the device's, never the connection's. */
  function save(fn: () => Promise<void>) {
    void guard(fn, t('settings.notSaved')).catch(() => unsaved++);
  }

  function saveName(e: SubmitEvent) {
    e.preventDefault();
    save(() => core.setName(name));
  }

</script>

<h1>{t('nav.settings')}</h1>
{#if error !== ''}<p class="error" role="alert">{error}</p>{/if}

{#snippet about(title: string, lead?: string)}
  <div class="about">
    <h2>{title}</h2>
    {#if lead}<p class="muted">{lead}</p>{/if}
  </div>
{/snippet}

<section>
  {@render about(t('settings.name'), t('settings.nameLead'))}
  <form class="key" onsubmit={saveName}>
    <input class="field" bind:value={name} maxlength="60" autocomplete="name" aria-label={t('settings.name')} />
    <!-- An empty name is saved too: it clears the name, here and in the lists shared with others. -->
    <button class="small" type="submit" disabled={name.trim() === accountName.current}>{t('settings.saveName')}</button>
  </form>
</section>

<section>
  {@render about(t('settings.account'), t('settings.accountLead'))}
  <div class="stack">
    {#if keyChange.current === 'kept'}
      <div class="key">
        <span class="muted address" role="status">{t('settings.keyKept')}</span>
        <button class="small" onclick={() => void core.keyChangeSeen().catch(() => undefined)}>{t('notice.dismiss')}</button>
      </div>
    {/if}
    {#if keyChange.current === 'unconfirmed'}
      <div class="key">
        <span class="address" role="status">{t('settings.keyUnconfirmed')}</span>
        <button class="small" disabled={trying} onclick={() => void tryAgain()}>{t('settings.keyTryAgain')}</button>
      </div>
    {:else if words === null}
      <div class="key">
        <span class="mono muted">{t('settings.keyHidden')}</span>
        <button class="small" onclick={() => void core.showAccountKey().then((list) => (words = list)).catch(() => undefined)}>{t('settings.showKey')}</button>
      </div>
    {:else}
      <KeyWords {words} />
      <div><button class="small" onclick={() => (words = null)}>{t('settings.hideKey')}</button></div>
    {/if}
    {#if keyChange.current !== 'unconfirmed'}
    <div class="muted note">
      {t('settings.keyNote')}
      <Confirm
        look="link"
        label={t('settings.changeKey')}
        warning={t('settings.changeKeyWarning')}
        confirmLabel={t('settings.changeKeyConfirm')}
        run={() =>
          // The new words come up over the app (NewKey); a change that isn't confirmed is told above, not as a failure.
          guard(async () => {
            await core.changeAccountKey().catch((e: unknown) => {
              if (keyChange.current !== 'unconfirmed') throw e;
            });
          })}
      />
    </div>
    {/if}
  </div>
</section>

<section>
  {@render about(t('settings.reminders'), t('settings.remindersLead'))}
  <div class="stack roomy">
    <div class="setting">
      <span class="what">
        <span class="name">{t('settings.remindersHere')}</span>
        <span class="muted small-text">
          {#if permission === 'granted'}{t('settings.notificationsOn')}{:else if permission === 'denied'}{t('settings.notificationsDenied')}{:else if permission === 'prompt'}{t('settings.notificationsAsk')}{/if}
        </span>
      </span>
      {#if permission === 'prompt'}
        <button class="small" onclick={() => void core.requestNotificationPermission().catch(() => undefined)}>{t('settings.allowNotifications')}</button>
      {:else if permission === 'denied'}
        <button class="small" onclick={() => void core.openNotificationSettings().catch(() => undefined)}>{t('settings.openSettings')}</button>
      {:else if permission !== null}
        <span class="state" class:on={permission === 'granted'}>{permission === 'granted' ? t('settings.on') : t('settings.off')}</span>
      {/if}
    </div>
    <label class="setting">
      <span class="what">
        <span class="name">{t('settings.reminderTitles')}</span>
        <span class="muted small-text">{t('settings.reminderTitlesHint')}</span>
      </span>
      {#key unsaved}
        <input class="switch" type="checkbox" role="switch" checked={settings.current.reminderTitles} onchange={(e) => save(() => core.setReminderTitles(e.currentTarget.checked))} />
      {/key}
    </label>
  </div>
</section>

{#if core.hasWidget}
  <section>
    {@render about(t('settings.widget'), t('settings.widgetLead'))}
    <div class="stack roomy">
      <label class="setting">
        <span class="what">
          <span class="name">{t('settings.widgetTitles')}</span>
          <span class="muted small-text">{t('settings.widgetTitlesHint')}</span>
        </span>
        {#key unsaved}
          <input class="switch" type="checkbox" role="switch" checked={settings.current.widgetTitles} onchange={(e) => save(() => core.setWidgetTitles(e.currentTarget.checked))} />
        {/key}
      </label>
    </div>
  </section>
{/if}

<section>
  {@render about(t('settings.appearance'), t('settings.appearanceLead'))}
  <div class="stack roomy">
    <div>
      <p class="label" id="mode-label">{t('settings.mode')}</p>
      <div class="choice" role="radiogroup" aria-labelledby="mode-label">
        {#each [['system', t('settings.modeSystem')], ['light', t('settings.modeLight')], ['dark', t('settings.modeDark')]] as const as [value, label] (value)}
          <label>
            <input type="radio" name="mode" {value} checked={appearance.mode === value} onchange={() => setMode(value)} />
            <span>{label}</span>
          </label>
        {/each}
      </div>
    </div>
    <div>
      <p class="label" id="theme-label">{t('settings.theme')}</p>
      <div class="themes" role="radiogroup" aria-labelledby="theme-label">
        {#each THEMES as theme (theme)}
          <label class="theme">
            <input type="radio" name="theme" value={theme} checked={appearance.theme === theme} onchange={() => {
                setTheme(theme);
                save(() => core.setTheme(theme));
              }} />
            <!-- Drawn in that theme's own tokens, in the mode the app is in now. -->
            <span class="preview" data-theme={theme} data-mode={appearance.resolved} aria-hidden="true">
              <span class="side"><i></i><i class="short"></i></span>
              <span class="page">
                <i class="title"></i>
                <span class="row"><b class="done"></b><i></i></span>
                <span class="row"><b></b><i class="short"></i></span>
              </span>
            </span>
            <span class="theme-name">{t(`theme.${theme}`)}</span>
          </label>
        {/each}
      </div>
    </div>
  </div>
</section>

<section>
  {@render about(t('settings.clock'), t('settings.clockLead'))}
  <div>
    <div class="choice" role="radiogroup" aria-label={t('settings.clock')}>
      {#each [['24h', t('settings.clock24')], ['12h', t('settings.clock12')]] as const as [value, label] (value)}
        <label>
          {#key unsaved}
            <input type="radio" name="clock" {value} checked={clockChoice === value} onchange={() => save(() => core.setClock(value))} />
          {/key}
          <span>{label}</span>
        </label>
      {/each}
    </div>
  </div>
</section>

<section>
  {@render about(t('settings.support'), t('settings.supportLead'))}
  <div class="stack">
    <div class="buttons">
      {#if reportProblem}
        <button class="small" onclick={() => report(reportProblem)}>{t('settings.reportProblem')}</button>
      {/if}
      {#if openSite}
        <button class="small" onclick={() => void openSite('support').catch(() => (error = t('settings.failed')))}>{t('settings.supportPage')}</button>
        <button class="small" onclick={() => void openSite('privacy').catch(() => (error = t('settings.failed')))}>{t('settings.privacy')}</button>
      {/if}
      <!-- On a phone the tab bar has no Help: it is opened from here. -->
      <button class="small phone-only" onclick={help}>{t('settings.openHelp')}</button>
    </div>
    {#if noMailApp}
      <div class="key compact" role="alert">
        <span class="muted address">{t('settings.noMailApp')} <span class="mono">{t('settings.supportAddress')}</span></span>
        <button class="small" onclick={() => void navigator.clipboard.writeText(t('settings.supportAddress')).catch(() => undefined)}>{t('settings.copy')}</button>
      </div>
    {/if}
    {#if debugLog}
      <details ontoggle={(e) => e.currentTarget.open && void readLog()}>
        <summary>{t('settings.showLog')}</summary>
        <div class="stack">
          <p class="muted">{t('settings.logLead')}</p>
          <div class="buttons">
            <button class="small" onclick={() => void navigator.clipboard.writeText(log).catch(() => undefined)}>{t('settings.copy')}</button>
            <button class="small" onclick={() => void debugLog.clear().then(readLog)}>{t('settings.logClear')}</button>
          </div>
          <pre class="log">{log === '' ? t('settings.logEmpty') : log}</pre>
        </div>
      </details>
    {/if}
  </div>
</section>

<section class="last">
  {@render about(t('settings.advanced'))}
  <div>
    <div class="line">
      <span>{t('settings.serverLabel')}</span>
      {#if onDefault}
        <span class="muted">{t('settings.serverDefault')}</span>
      {:else}
        <span class="mono muted">{server}</span>
      {/if}
    </div>
    {#if version}
      <div class="line">
        <span>{t('settings.versionLabel')}</span>
        <span class="mono muted">{version}</span>
      </div>
    {/if}
    <div class="line end">
      <span>{t('settings.signOutHere')}</span>
      <Confirm
        look="outline"
        label={t('settings.signOut')}
        warning={t(keyChange.current === 'unconfirmed' ? 'settings.signOutUnconfirmed' : 'settings.signOutWarning')}
        detail={signOutDetail}
        wait={unsent === 'checking' || unsent === 'sending'}
        bind:asking={leaving}
        confirmLabel={t('settings.signOutConfirm')}
        run={async () => {
          await core.signOut();
          signedOut();
        }}
      />
    </div>
    <div class="line end">
      <span>{t('settings.deleteAccountLead')}</span>
      <Confirm
        look="outline"
        label={t('settings.deleteAccount')}
        warning={t('settings.deleteAccountWarning')}
        detail={t('settings.deleteAccountDetail')}
        confirmLabel={t('settings.deleteAccountConfirm')}
        run={async () => {
          await core.deleteAccount();
          signedOut();
        }}
      />
    </div>
  </div>
</section>

<style>
  h1 {
    margin: 8px 0 0;
    font-size: 32px;
    font-weight: 600;
    letter-spacing: -0.03em;
    line-height: 1.15;
  }
  /* What it is | its controls. */
  section {
    display: grid;
    grid-template-columns: 200px minmax(0, 1fr);
    column-gap: 40px;
    padding: 28px 0;
    border-bottom: 1px solid var(--divider);
    font-size: 14px;
  }
  section:first-of-type {
    margin-top: 8px;
  }
  section.last {
    border-bottom: 0;
  }
  .about {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  h2 {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
  }
  p {
    margin: 0;
  }
  .muted {
    color: var(--text-muted);
    font-size: 13px;
    line-height: 1.5;
  }
  .small-text {
    font-size: 12px;
  }
  .mono {
    font-family: var(--font-mono);
    font-size: 12px;
  }
  .stack {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
  }
  details {
    min-width: 0;
  }
  summary {
    width: fit-content;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
  }
  details[open] summary {
    margin-bottom: 14px;
  }
  .buttons {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  /* Help is in the sidebar, except on a phone (Main.svelte). */
  .phone-only {
    display: none;
  }
  .log {
    max-height: 420px;
    margin: 0;
    overflow: auto;
    color: var(--text-muted);
    font-family: var(--font-mono);
    font-size: 11px;
    line-height: 1.5;
    white-space: pre-wrap;
    user-select: text;
  }
  .stack.roomy {
    gap: 18px;
  }
  .note {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
  }
  .error {
    margin-top: 12px;
    color: var(--danger);
  }

  .small {
    flex: none;
    height: 32px;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
  }
  .small:hover {
    background: var(--surface-hover);
  }

  .key {
    position: relative;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 14px;
    border: 1px solid var(--divider);
    border-radius: 10px;
    background: var(--bg-sidebar);
  }
  .key.compact {
    padding: 6px 10px;
    gap: 8px;
  }
  .key .address {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .key > .mono {
    flex: 1;
    letter-spacing: 0.04em;
  }
  .what {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .name {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 500;
  }

  .setting {
    display: flex;
    align-items: flex-start;
    gap: 16px;
  }
  .state {
    flex: none;
    color: var(--text-muted);
    font-size: 13px;
  }
  .state.on {
    color: var(--accent-label);
  }
  /* A checkbox drawn as a switch. */
  .switch {
    flex: none;
    position: relative;
    width: 38px;
    height: 22px;
    border: 0;
    border-radius: 11px;
    background: var(--border);
    transition: background 120ms;
  }
  .switch::after {
    content: '';
    position: absolute;
    top: 2px;
    left: 2px;
    width: 18px;
    height: 18px;
    border-radius: 9px;
    background: var(--text);
    transition: transform 120ms;
  }
  .switch:checked {
    background: var(--accent);
    box-shadow: none;
  }
  .switch:checked::after {
    background: var(--bg);
    transform: translateX(16px);
  }
  @media (prefers-reduced-motion: reduce) {
    .switch,
    .switch::after {
      transition: none;
    }
  }

  .choice {
    display: inline-flex;
    padding: 3px;
    border: 1px solid var(--border);
    border-radius: 999px;
  }
  .choice label {
    position: relative;
  }
  .choice input {
    position: absolute;
    opacity: 0;
  }
  .choice span {
    display: block;
    padding: 5px 14px;
    border-radius: 999px;
    color: var(--text-muted);
    font-size: 13px;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
  }
  .choice input:checked + span {
    background: var(--surface-hover);
    color: var(--text);
  }
  .choice input:focus-visible + span {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .label {
    margin: 0 0 8px;
    font-size: 13px;
    font-weight: 500;
  }
  .themes {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(104px, 1fr));
    gap: 10px;
    max-width: 480px;
  }
  .theme {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 6px 6px 8px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
    cursor: pointer;
  }
  .theme:has(input:checked) {
    border-color: var(--accent);
    box-shadow: 0 0 0 1px var(--accent);
  }
  .theme:has(input:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .theme input {
    position: absolute;
    opacity: 0;
  }
  .theme-name {
    padding-left: 2px;
    font-size: 13px;
    font-weight: 500;
  }
  .preview {
    display: flex;
    height: 58px;
    overflow: hidden;
    border: 1px solid var(--divider);
    border-radius: 8px;
    background: var(--bg);
  }
  .preview i,
  .preview b {
    display: block;
    height: 4px;
    border-radius: 2px;
    background: var(--text-muted);
  }
  .preview .short {
    width: 60%;
  }
  .side {
    display: flex;
    flex-direction: column;
    gap: 4px;
    width: 30%;
    padding: 8px 5px;
    background: var(--bg-sidebar);
  }
  .side i {
    background: var(--text-faint);
  }
  .page {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 6px;
    padding: 8px 7px;
  }
  .page .title {
    width: 60%;
    height: 5px;
    background: var(--text);
  }
  .row {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .row i {
    flex: 1;
    height: 3px;
  }
  .row b {
    flex: none;
    width: 7px;
    height: 7px;
    border: 1px solid var(--checkbox);
    background: transparent;
  }
  .row b.done {
    border-color: var(--accent);
    background: var(--accent);
  }

  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-height: 44px;
    border-bottom: 1px solid var(--divider);
  }
  .line.end {
    border-bottom: 0;
  }

  @media (max-width: 700px) {
    section {
      grid-template-columns: 1fr;
      row-gap: 14px;
    }
    .phone-only {
      display: block;
    }
  }
</style>
