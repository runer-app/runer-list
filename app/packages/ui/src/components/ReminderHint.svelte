<script lang="ts">
  import type { ClientCore } from '@runer/client-core';
  import { fromStore } from 'svelte/store';
  import { t } from '../messages.js';
  import Icon from './Icon.svelte';

  /**
   * On a phone with upcoming reminders the OS won't show (`ClientCore.reminderHint`).
   * Not asked yet: one tap asks. Turned off: a way to the app's page in the
   * OS's settings, and a dismiss, kept on this device.
   */
  let { core }: { core: ClientCore } = $props();

  const hint = $derived(fromStore(core.reminderHint));
  const act = () =>
    hint.current === 'prompt' ? core.requestNotificationPermission().then(() => undefined) : core.openNotificationSettings();
</script>

{#if hint.current !== null}
  <div class="hint" role="status">
    <Icon name="bell" />
    <div class="text">
      <p>{t('today.remindersOff')}</p>
      <p class="muted">{t(hint.current === 'prompt' ? 'today.remindersAsk' : 'today.remindersDenied')}</p>
    </div>
    <button class="act" onclick={() => void act().catch(() => undefined)}>
      {t(hint.current === 'prompt' ? 'today.allowNotifications' : 'settings.openSettings')}
    </button>
    {#if hint.current === 'denied'}
      <button class="close" aria-label={t('notice.dismiss')} onclick={() => void core.dismissReminderHint().catch(() => undefined)}><Icon name="close" /></button>
    {/if}
  </div>
{/if}

<style>
  .hint {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    margin: 0 0 20px;
    padding: 6px 6px 6px 14px;
    border: 1px solid var(--divider);
    border-radius: 12px;
    background: var(--bg-sidebar);
    font-size: 13px;
  }
  .hint > :global(svg) {
    flex: none;
    width: 16px;
    height: 16px;
    color: var(--text-muted);
  }
  .text {
    flex: 1;
    min-width: 12em;
    padding: 5px 0;
  }
  p {
    margin: 0;
  }
  .muted {
    color: var(--text-muted);
  }
  .act {
    flex: none;
    padding: 6px 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
  }
  .act:hover {
    background: var(--surface-hover);
  }
  .close {
    display: grid;
    flex: none;
    place-items: center;
    width: 32px;
    height: 32px;
    padding: 0;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--text-muted);
    cursor: pointer;
  }
  .close:hover {
    background: var(--surface-hover);
    color: var(--text);
  }
  .close :global(svg) {
    width: 14px;
    height: 14px;
  }
</style>
