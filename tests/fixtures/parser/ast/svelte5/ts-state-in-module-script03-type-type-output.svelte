<script module lang="ts">
	export type T = typeof $state; // T: typeof $state, $state: typeof $state
	export function init(make: T) { // init: (make: typeof $state) => number, make: typeof $state
		return make(1); // make(1): 1
	}
</script>

<script lang="ts">
	import { writable } from 'svelte/store'; // writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>, writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>
	const state = writable({ deep: async (n: number) => n * 2 }); // state: Writable<{ deep: (n: number) => Promise<number>; }>, writable({ deep: async (n: number) => n * 2 }): Writable<{ deep: (n: number) => Promise<number>; }>
	async function run() { // run: () => Promise<number>
		return await $state.deep(1); // $state.deep(1): Promise<number>
	}
</script>

{run()} <!-- run(): Promise<number> -->
