<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../messages.js';
  import Button from './Button.svelte';
  import Dialog from './Dialog.svelte';
  import KeyWords from './KeyWords.svelte';

  /** The new words after a change of account key. Only the button closes it: until then the words may be written down nowhere. */
  let { words, saved }: { words: string[]; saved: () => void } = $props();

  // It can come up by itself: typing must not go on in the page behind it.
  onMount(() => (document.activeElement as HTMLElement | null)?.blur());
</script>

<Dialog title={t('create.wordsTitle')} lead={t('settings.newKey')} close={() => undefined} alert closeButton={false}>
  <div class="words"><KeyWords {words} /></div>
  <div class="buttons"><Button onclick={saved}>{t('create.wordsDone')}</Button></div>
</Dialog>

<style>
  .words {
    margin-top: 16px;
  }
  .buttons {
    display: flex;
    justify-content: flex-end;
    margin-top: 20px;
  }
</style>
