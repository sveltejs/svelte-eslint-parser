<script lang="ts">
	let name: string | null = $state(null);
	let a = $derived.deep!({ name });
	let b = ($derived.deep as typeof $derived.deep)({ name });
	let c = $derived!((name));
	name = 'Ada';
</script>

{a.name} {b.name} {c}
