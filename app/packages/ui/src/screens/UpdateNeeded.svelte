<script lang="ts">
  import { t } from '../messages.js';
  import type { AppUpdate } from '../shell.js';
  import Centered from '../components/Centered.svelte';
  import UpdateBanner from '../components/UpdateBanner.svelte';

  /**
   * The server can't serve this app: the app is too old for it (`app`), or
   * it is too old for the app (`server`). Nothing else works until one updates.
   */
  let { kind, update }: { kind: 'app' | 'server'; update?: AppUpdate | undefined } = $props();
</script>

<Centered>
  <h1>{t(`updateNeeded.${kind}.title`)}</h1>
  <p>{t(`updateNeeded.${kind}.lead`)}</p>
  {#if kind === 'app'}
    {#if update}<UpdateBanner {update} />{:else}<p>{t('updateNeeded.app.how')}</p>{/if}
  {/if}
</Centered>
