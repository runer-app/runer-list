<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../messages.js';
  import type { WindowControls } from '../shell.js';

  /**
   * Minimize, maximize and close, top right, for a window without the system's title bar (Linux and Windows).
   * The strip they sit in (`--titlebar`) drags the window, and a double-click on it maximizes.
   */
  let { controls }: { controls: WindowControls } = $props();

  let maximized = $state(false);
  onMount(() => controls.onMaximized((m) => (maximized = m)));
</script>

<div class="controls">
  <button type="button" aria-label={t('window.minimize')} title={t('window.minimize')} onclick={() => void controls.minimize()}>
    <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5.5h10" /></svg>
  </button>
  <button
    type="button"
    aria-label={maximized ? t('window.restore') : t('window.maximize')}
    title={maximized ? t('window.restore') : t('window.maximize')}
    onclick={() => void controls.toggleMaximize()}
  >
    <svg viewBox="0 0 10 10" aria-hidden="true">
      {#if maximized}
        <path d="M2.5 2.5V.5h7v7h-2M.5 2.5h7v7h-7z" />
      {:else}
        <path d="M.5 .5h9v9h-9z" />
      {/if}
    </svg>
  </button>
  <button type="button" class="close" aria-label={t('window.close')} title={t('window.close')} onclick={() => void controls.close()}>
    <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M.5 .5l9 9M9.5 .5l-9 9" /></svg>
  </button>
</div>

<style>
  .controls {
    position: fixed;
    top: 0;
    right: 0;
    z-index: 51;
    display: flex;
    height: var(--titlebar);
  }
  button {
    display: grid;
    place-items: center;
    width: 46px;
    height: 100%;
    padding: 0;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: var(--text-muted);
    cursor: default;
  }
  button:hover {
    background: var(--surface-hover);
    color: var(--text);
  }
  button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  /* The systems' own red for closing. */
  .close:hover {
    background: #c42b1c;
    color: #fff;
  }
  svg {
    width: 10px;
    height: 10px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1;
    shape-rendering: crispEdges;
  }
</style>
