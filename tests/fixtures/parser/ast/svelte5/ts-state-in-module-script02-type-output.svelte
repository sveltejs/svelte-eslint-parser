<script module lang="ts">
	export const shared = $state({ a: 1 }); // shared: { a: number; }, $state({ a: 1 }): { a: number; }
	export class Total { // Total: Total
		value = $derived(shared.a * 2); // value: number, $derived(shared.a * 2): number
	}
</script>

<script lang="ts">
	import { writable } from 'svelte/store'; // writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>, writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>
	const state = writable({ a: 1, deep: async (n: number) => n * 2 }); // state: Writable<{ a: number; deep: (n: number) => Promise<number>; }>, writable({ a: 1, deep: async (n: number) => n * 2 }): Writable<{ a: number; deep: (n: number) => Promise<number>; }>
	const derived = writable((s: string) => s.length); // derived: Writable<(s: string) => number>, writable((s: string) => s.length): Writable<(s: string) => number>
	let view = $effect.tracking() ? 1 : 2; // view: number, $effect.tracking(): boolean
	async function run() { // run: () => Promise<number>
		$state = { ...$state, a: $derived('a') }; // $state: { a: number; deep: (n: number) => Promise<number>; }, $state: { a: number; deep: (n: number) => Promise<number>; }, a: number, $derived('a'): number
		return (await $state.deep(1)) + view; // $state.deep(1): Promise<number>, view: number
	}
</script>

{shared.a} {$state.a} {$state.a} {$derived('b')} {run()} <!-- shared.a: number, $state.a: number, $state.a: number, $derived('b'): number, run(): Promise<number> -->
{#each [$state.a] as n}{n + $state.a}{/each} <!-- $state.a: number, n: number, n: number, $state.a: number -->
