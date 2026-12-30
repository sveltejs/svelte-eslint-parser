<script lang="ts">
  import { writable } from 'svelte/store'
  const stores = [writable({ deep: async (n: number) => n + 1 })]
  export let index = 0
  async function load() { return await $state.deep(1) }
  $: state = stores[index]
</script>
{load()}
