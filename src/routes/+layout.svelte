<script lang="ts">
  import { onMount } from 'svelte';
  import '../app.css';
  import { unreadable } from '#lib/account.svelte.ts';
  import { startAnalytics } from '#lib/analytics.ts';
  import UnreadableData from '#lib/UnreadableData.svelte';

  let { children } = $props();

  onMount(startAnalytics);
</script>

<!-- Temporary: remove once kiosk connections are back to normal. -->
<p class="status-banner" role="status">
  Connections between kiosks and teacher computers have stabilized. Still having trouble?
  Email <a href="mailto:support@teacher.dev">support@teacher.dev</a>.
</p>

<!-- Saved data that couldn't be read: nothing else runs, so nothing can save over it. -->
{#if unreadable.raw !== null}
  <UnreadableData />
{:else}
  {@render children()}
{/if}

<style>
  .status-banner {
    margin: 0;
    padding: 0.6rem 1rem;
    background: var(--warn-wash);
    color: var(--warn);
    border-bottom: 1px solid var(--border-strong);
    font-weight: 600;
    text-align: center;
    line-height: 1.4;
  }

  .status-banner a {
    color: inherit;
    text-decoration: underline;
  }
</style>
