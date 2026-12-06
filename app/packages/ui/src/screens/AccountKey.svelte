<script lang="ts">
  import { t } from '../messages.js';
  import Button from '../components/Button.svelte';
  import Centered from '../components/Centered.svelte';
  import KeyWords from '../components/KeyWords.svelte';

  /** Sign-up's last step: show the 12 words once; the user confirms they have saved them. */
  let { words, done }: { words: string[]; done: () => void } = $props();
  let saved = $state(false);
</script>

<Centered>
  <h1>{t('create.wordsTitle')}</h1>
  <p>{t('create.wordsLead')}</p>
  <div class="words"><KeyWords {words} /></div>
  <label class="saved"><input type="checkbox" bind:checked={saved} />{t('create.saved')}</label>
  <div class="actions">
    <Button large disabled={!saved} onclick={done}>{t('create.open')}</Button>
  </div>
</Centered>

<style>
  .words {
    margin-top: 28px;
  }
  .saved {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: 24px;
    cursor: pointer;
  }
</style>
