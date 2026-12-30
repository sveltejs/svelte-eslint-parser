<script module lang="ts">
	let count = $state(0);
	let double = $derived(count * 2);
	export function get() {
		return count + double;
	}
</script>

<script lang="ts">
	let state = 'ready';
	let derived = 'done';
</script>

{state} {derived} {get()}
