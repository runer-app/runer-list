<script lang="ts">
  import type { ClientCore } from '@runer/client-core';
  import { fromStore } from 'svelte/store';
  import { dayLabel } from '../dates.js';
  import { t } from '../messages.js';
  import Icon from './Icon.svelte';

  /** A new device signed in to the account (E2EE §9.1), until dismissed; then the server doesn't show it here again. */
  let { core, changeKey }: { core: ClientCore; changeKey: () => void } = $props();

  const devices = $derived(fromStore(core.newDevices));
</script>

{#if devices.current.length > 0}
  <div class="device" role="alert">
    <Icon name="warning" />
    <div class="text">
      {#each devices.current as d, i (i)}
        <p>{t('notice.new-device', { date: dayLabel(d) })}</p>
      {/each}
      <p class="muted">{t('notice.new-device-help')}</p>
    </div>
    <button class="change" onclick={changeKey}>{t('notice.change-key')}</button>
    <button class="close" aria-label={t('notice.dismiss')} onclick={() => void core.dismissNewDevices().catch(() => undefined)}><Icon name="close" /></button>
  </div>
{/if}

<style>
  .device {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    margin: 0 0 20px;
    padding: 6px 6px 6px 14px;
    border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
    border-radius: 12px;
    background: var(--accent-soft);
    font-size: 13px;
  }
  .device > :global(svg) {
    flex: none;
    width: 16px;
    height: 16px;
    color: var(--accent-soft-text);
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
  .change {
    flex: none;
    padding: 6px 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
  }
  .change:hover {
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
