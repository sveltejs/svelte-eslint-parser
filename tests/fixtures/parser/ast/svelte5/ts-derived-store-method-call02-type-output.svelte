<script lang="ts">
	import { writable } from 'svelte/store'; // writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>, writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>
	const derived = writable({ deep: async (n: number) => n * 2 }); // derived: Writable<{ deep: (n: number) => Promise<number>; }>, writable({ deep: async (n: number) => n * 2 }): Writable<{ deep: (n: number) => Promise<number>; }>
	const state = writable({ deep: async (n: number) => n * 2 }); // state: Writable<{ deep: (n: number) => Promise<number>; }>, writable({ deep: async (n: number) => n * 2 }): Writable<{ deep: (n: number) => Promise<number>; }>
	async function run() { // run: () => Promise<number>
		const a = await $derived.deep(1); // a: number, $derived.deep(1): Promise<number>
		const b = await $state.deep(1); // b: number, $state.deep(1): Promise<number>
		return a + b; // a: number, b: number
	}
</script>

{run()} <!-- run(): Promise<number> -->
