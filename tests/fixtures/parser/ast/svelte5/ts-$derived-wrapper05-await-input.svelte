<script lang="ts">
	let pending = Promise.resolve({ a: 1 });
	let name: string | null = $state(null);
	let x = $derived.deep(await (pending));
	let y = $derived({ name, value: await pending });
	let z = $derived<{ fn: (i: string) => number }>({ fn: (i) => i.length, ...(await pending) });
	name = 'Ada';
</script>

{x.a} {y.name} {y.value.a} {z.fn('')}
