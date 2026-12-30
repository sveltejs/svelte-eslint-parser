<script lang="ts">
  import { writable } from 'svelte/store';
  const stores = [writable({ deep: async (n: number) => n + 1 })];
  export let index = 0;
  $: state = stores[index];
  async function load() { return await $state.deep(1); }
</script>
{load()}
