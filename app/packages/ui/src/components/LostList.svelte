<script lang="ts">
  import type { ClientCore, ListId, ListSummary } from '@runer/client-core';
  import { limitMessage, t } from '../messages.js';
  import Button from './Button.svelte';
  import Dialog from './Dialog.svelte';

  /** The server no longer has one of our lists: keep it or delete it. Closing it puts the question off. */
  let { core, list, close, kept }: { core: ClientCore; list: ListSummary; close: () => void; kept: (id: ListId) => void } = $props();

  let busy = $state(false);
  let error = $state('');

  async function run(answer: () => Promise<void>) {
    busy = true;
    error = '';
    try {
      await answer();
    } catch (e) {
      error = limitMessage(e) ?? (e instanceof Error ? e.message : String(e));
    } finally {
      busy = false;
    }
  }
</script>

<Dialog title={t('lost.title', { name: list.name || t('list.untitled') })} close={() => !busy && close()} width={420} alert>
  <p>{t('lost.question')}</p>
  {#if list.shared}<p class="detail">{t('lost.keepShared')}</p>{/if}
  {#if error !== ''}<p class="error" role="alert">{error}</p>{/if}
  <div class="buttons">
    <Button variant="danger" disabled={busy} onclick={() => run(() => core.list(list.id).discard())}>{t('lost.delete')}</Button>
    <Button disabled={busy} onclick={() => run(async () => kept(await core.list(list.id).keep()))}>{t('lost.keep')}</Button>
  </div>
</Dialog>

<style>
  p {
    margin: 8px 0 0;
    font-size: 14px;
    line-height: 1.55;
  }
  .detail {
    color: var(--text-muted);
    font-size: 13px;
  }
  .error {
    color: var(--danger);
    font-size: 13px;
  }
  .buttons {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 20px;
  }
</style>
