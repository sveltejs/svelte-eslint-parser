<script module lang="ts">
	export const count = $state(0); // count: 0, $state(0): 0
</script>

<script lang="ts">
	import { writable } from 'svelte/store'; // writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>, writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>
	const state = writable(0); // state: Writable<number>, writable(0): Writable<number>
	let {
		reset = (data: { $state?: number }) => { // reset: any, reset: any, data: { $state?: number | undefined; }
			({ $state = 0 } = data); // $state: number, $state: number, data: { $state?: number | undefined; }
		}
	} = $props(); // $props(): unknown
</script>

<button onclick={() => reset({})}>{$state}</button> <!-- reset({}): any, $state: number -->
