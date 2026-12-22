<script lang="ts">
  import { writable } from 'svelte/store'; // writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>, writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>
  const stores = [writable({ deep: async (n: number) => n + 1 })]; // stores: Writable<{ deep: (n: number) => Promise<number>; }>[], writable({ deep: async (n: number) => n + 1 }): Writable<{ deep: (n: number) => Promise<number>; }>
  export let index = 0; // index: number
  $: state = stores[index]; // $: any, state: Writable<{ deep: (n: number) => Promise<number>; }>, stores[index]: Writable<{ deep: (n: number) => Promise<number>; }>
  async function load() { return await $state.deep(1); } // load: () => Promise<number>, $state.deep(1): Promise<number>
</script>
{load()} <!-- load(): Promise<number> -->
