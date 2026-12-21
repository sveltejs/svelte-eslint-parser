<script lang="ts">
	let name: string | null = $state(null); // name: string | null, $state(null): null
	let a = $derived.deep!({ name }); // a: { name: string | null; }, $derived.deep!({ name }): { name: string | null; }
	let b = ($derived.deep as typeof $derived.deep)({ name }); // b: { name: string | null; }, ($derived.deep as typeof $derived.deep)({ name }): { name: string | null; }
	let c = $derived!((name)); // c: string | null, $derived!((name)): string | null
	name = 'Ada'; // name: string | null
</script>

{a.name} {b.name} {c} <!-- a.name: string | null, b.name: string | null, c: string | null -->
