<script lang="ts">
	import type { Writable } from 'svelte/store'; // Writable: Writable<T>, Writable: Writable<T>
	type Store = Writable<{ deep: (n: number) => Promise<number> }>; // Store: Store, Writable: Writable<T>, deep: (n: number) => Promise<number>, n: number, Promise: Promise<T>
	let { state }: { state: Store } = $props(); // state: Store, state: Store, state: Store, Store: Store, $props(): { state: Store; }
	async function run() { // run: () => Promise<number>
		const x = await $state.deep(1); // x: number, $state.deep(1): Promise<number>
		return x; // x: number
	}
</script>

{run()} <!-- run(): Promise<number> -->
