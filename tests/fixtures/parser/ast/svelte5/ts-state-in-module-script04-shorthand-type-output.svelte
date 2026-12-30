<script module lang="ts">
	export const count = $state(0); // count: 0, $state(0): 0
</script>

<script lang="ts">
	import { writable } from 'svelte/store'; // writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>, writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>
	const state = writable(1); // state: Writable<number>, writable(1): Writable<number>
	const obj = { $state }; // obj: { $state: number; }, $state: number, $state: number
	const nested = { a: { $state, b: $state } }; // nested: { a: { $state: number; b: number; }; }, a: { $state: number; b: number; }, $state: number, $state: number, b: number, $state: number
	function set(values: { $state: number }[]) { // set: (values: { $state: number; }[]) => void, values: { $state: number; }[]
		[{ $state }] = values; // $state: number, $state: number, values: { $state: number; }[]
		({ $state = 2 } = values[0]); // $state: number, $state: number, values[0]: { $state: number; }
	}
	let { value = $state }: { value?: number } = $props(); // value: number, value: number, $state: number, value: number | undefined, $props(): { value?: number | undefined; }
</script>

{obj.$state.toFixed()} {nested.a.$state} {JSON.stringify({ $state })} {value} <!-- obj.$state.toFixed(): string, nested.a.$state: number, JSON.stringify({ $state }): string, value: number -->
<button onclick={() => set([obj])}>set</button> <!-- set([obj]): void -->
