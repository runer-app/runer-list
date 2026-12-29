<script lang="ts">
  import type { Item } from '@runer/client-core';
  import type { Snippet } from 'svelte';
  import { t } from '../messages.js';
  import Icon from './Icon.svelte';

  /**
   * A task in a view across lists (Today, Search): checkbox, title, and on
   * the right its date and the list it's in.
   */
  let {
    item,
    when,
    reminder = false,
    overdue = false,
    where,
    toggle,
    open,
    grip,
    dragged = false,
    drop = false,
    selected = false,
  }: {
    item: Item;
    /** The date, or date and time, beside the title. */
    when?: string | undefined;
    /** `when` has a time, which is the reminder. */
    reminder?: boolean;
    overdue?: boolean;
    /** The list's name. */
    where?: string | undefined;
    toggle: (e: Event) => void;
    /** Opens the item's detail. */
    open?: () => void;
    /** A drag handle, shown in the gutter on hover or focus. */
    grip?: Snippet;
    /** Being dragged; a drop would land before this row. */
    dragged?: boolean;
    drop?: boolean;
    /** Open in the side panel. */
    selected?: boolean;
  } = $props();
</script>

<li class:done={item.done} class:dragged class:drop class:selected>
  {#if grip}<span class="gutter">{@render grip()}</span>{/if}
  <input type="checkbox" checked={item.done} onchange={toggle} aria-label={`${t('task.done')}: ${item.title}`} />
  {#if open !== undefined}
    <button class="title" onclick={open}>{item.title}</button>
  {:else}
    <span class="title">{item.title}</span>
  {/if}
  {#if item.repeat !== undefined}<span class="repeat" title={t('task.repeats')} aria-label={t('task.repeats')} role="img"><Icon name="repeat" /></span>{/if}
  {#if overdue}<span class="when late">{t('task.overdue')}{when === undefined ? '' : ` · ${when}`}</span>
  {:else if when !== undefined}<span class="when" class:reminder>{#if reminder}<Icon name="bell" />{/if}{when}</span>{/if}
  {#if where !== undefined}<span class="where"><span class="ring" aria-hidden="true"></span><span class="name">{where}</span></span>{/if}
</li>

<style>
  li {
    position: relative;
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 40px;
    border-bottom: 1px solid var(--divider);
  }
  li.selected {
    margin: 0 -10px;
    padding: 0 10px;
    border-bottom-color: transparent;
    border-radius: 8px;
    background: var(--surface);
    box-shadow: inset 0 0 0 1px var(--border);
  }
  .title {
    flex: 1;
    min-width: 0;
    padding: 0;
    border: 0;
    background: none;
    font-size: 15px;
    text-align: left;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  button.title {
    cursor: pointer;
  }
  button.title:hover {
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
  }
  .done .title {
    color: var(--text-muted);
    text-decoration: line-through;
  }
  .when,
  .where {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--text-muted);
    font-size: 12px;
    white-space: nowrap;
  }
  .when :global(svg) {
    width: 12px;
    height: 12px;
    vertical-align: 0;
  }
  .when.reminder {
    color: var(--accent-label);
    font-weight: 500;
  }
  .when.late {
    color: var(--danger);
  }
  .repeat {
    flex: none;
    display: inline-flex;
    color: var(--text-muted);
  }
  .repeat :global(svg) {
    width: 13px;
    height: 13px;
  }
  .where {
    justify-content: flex-end;
    max-width: 140px;
    gap: 6px;
  }
  .name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ring {
    flex: none;
    width: 10px;
    height: 10px;
    border: 2px solid currentColor;
    border-radius: 50%;
    box-sizing: border-box;
  }
  .gutter {
    position: absolute;
    left: -28px;
    top: 50%;
    transform: translateY(-50%);
    opacity: 0;
  }
  li:hover .gutter,
  li:focus-within .gutter {
    opacity: 1;
  }
  /* Touch: nothing hovers, and a tap doesn't focus the row, so the handle is always there. */
  @media (hover: none) {
    .gutter {
      opacity: 1;
    }
  }
  @media (pointer: coarse) {
    /* Over the checkbox's own touch area, which reaches in under the dots. */
    .gutter {
      z-index: 1;
    }
    li {
      --grip-touch: 44px;
      min-height: 44px;
    }
    button.title {
      align-self: stretch;
    }
  }
  /* Phones: the title has the first line to itself; the date and list go on a second. */
  @media (max-width: 700px) {
    li {
      flex-wrap: wrap;
      align-content: center;
      padding: 8px 0;
      row-gap: 0;
    }
    li::after {
      content: '';
      order: 1;
      flex-basis: 100%;
    }
    /* As high as its text, so the second line sits close under it. */
    button.title {
      align-self: center;
      line-height: 22px;
    }
    .title {
      line-height: 22px;
    }
    /* Beside the checkbox and title, not between the two lines. */
    .gutter {
      top: 19px;
    }
    .when,
    .where {
      order: 2;
    }
    /* Under the title; the list at the far right. */
    .when {
      margin-left: 30px;
    }
    .where {
      margin-left: auto;
    }
    .where {
      flex: 0 1 auto;
      min-width: 0;
      max-width: calc(100% - 30px);
    }
  }
  li.dragged {
    opacity: 0.35;
  }
  /* A finger covers the handle: the row lights up as soon as it is touched. */
  @media (pointer: coarse) {
    li.dragged {
      opacity: 1;
      background: var(--accent-soft);
    }
  }
  li.drop::before {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    top: -2px;
    height: 2px;
    border-radius: 1px;
    background: var(--accent);
  }
</style>
