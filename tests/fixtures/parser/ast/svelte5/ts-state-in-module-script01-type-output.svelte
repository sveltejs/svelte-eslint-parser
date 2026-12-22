<script module lang="ts">
	let count = $state(0); // count: number, $state(0): 0
	let double = $derived(count * 2); // double: number, $derived(count * 2): number
	export function get() { // get: () => number
		return count + double; // count: number, double: number
	}
</script>

<script lang="ts">
	let state = 'ready'; // state: string
	let derived = 'done'; // derived: string
</script>

{state} {derived} {get()} <!-- state: string, derived: string, get(): number -->
