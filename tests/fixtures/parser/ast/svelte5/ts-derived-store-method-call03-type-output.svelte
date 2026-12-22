<script lang="ts">
	import { writable } from 'svelte/store'; // writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>, writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>
	const derived = writable({ create: () => writable({ deep: async (n: number) => n + 1 }) }); // derived: Writable<{ create: () => Writable<{ deep: (n: number) => Promise<number>; }>; }>, writable({ create: () => writable({ deep: async (n: number) => n + 1 }) }): Writable<{ create: () => Writable<{ deep: (n: number) => Promise<number>; }>; }>
	const state = $derived.create(); // state: Writable<{ deep: (n: number) => Promise<number>; }>, $derived.create(): Writable<{ deep: (n: number) => Promise<number>; }>
	async function run() { // run: () => Promise<number>
		return await $state.deep(1); // $state.deep(1): Promise<number>
	}
</script>

{run()} <!-- run(): Promise<number> -->
