<script lang="ts">
  import { MAX_TEXT } from '@runer/client-core';
  import { t } from '../messages.js';

  /**
   * Refuses a paste or a drop that would make a text longer than `MAX_TEXT`, before it reaches the field, and says so
   * for a few seconds. A field that shows only part of a text has the length of the rest in `data-beside`.
   */
  let shown = $state(0);
  $effect(() => {
    if (shown === 0) return;
    const timer = setTimeout(() => (shown = 0), 6000);
    return () => clearTimeout(timer);
  });

  function check(e: Event, data: DataTransfer | null) {
    const el = e.target;
    if (!(el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)) return;
    const added = data?.getData('text/plain').length ?? 0;
    // A paste replaces the selection; a drop doesn't.
    const replaced = e.type === 'paste' ? (el.selectionEnd ?? 0) - (el.selectionStart ?? 0) : 0;
    if (added === 0 || el.value.length + Number(el.dataset['beside'] ?? 0) - replaced + added <= MAX_TEXT) return;
    e.preventDefault();
    e.stopPropagation();
    shown++;
  }
</script>

<svelte:window onpastecapture={(e) => check(e, e.clipboardData)} ondropcapture={(e) => check(e, e.dataTransfer)} />

{#if shown > 0}
  <p class="note" role="alert">{t('text.limit', { n: MAX_TEXT.toLocaleString('en') })}</p>
{/if}

<style>
  .note {
    position: fixed;
    left: 50%;
    bottom: calc(24px + env(safe-area-inset-bottom));
    z-index: 30;
    margin: 0;
    padding: 10px 14px;
    width: max-content;
    max-width: calc(100vw - 32px);
    box-sizing: border-box;
    border-radius: 10px;
    background: var(--text);
    color: var(--bg);
    font-size: 13px;
    font-weight: 500;
    transform: translateX(-50%);
    pointer-events: none;
  }
  /* Phones: above the tab bar. */
  @media (max-width: 700px) {
    .note {
      bottom: calc(76px + env(safe-area-inset-bottom));
    }
  }
</style>
