<script module lang="ts">
	export type T = typeof $state; // T: { deep: (n: number) => Promise<number>; }, $state: { deep: (n: number) => Promise<number>; }
</script>

<script lang="ts">
	import { writable } from 'svelte/store'; // writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>, writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>
	const state = writable({ deep: async (n: number) => n * 2 }); // state: Writable<{ deep: (n: number) => Promise<number>; }>, writable({ deep: async (n: number) => n * 2 }): Writable<{ deep: (n: number) => Promise<number>; }>
	async function run() { // run: () => Promise<number>
		return await $state.deep(1); // $state.deep(1): Promise<number>
	}
</script>

{run()} <!-- run(): Promise<number> -->
