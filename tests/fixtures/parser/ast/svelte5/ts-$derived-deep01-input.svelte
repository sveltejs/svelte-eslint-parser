<script lang="ts">
	let name: string | null = $state(null);
	let draft = $derived.deep({ name });
	class Foo {
		a = $state(1);
		b = $derived.deep({ a: this.a });
	}
	const foo = new Foo();
	name = 'a';
</script>

<input bind:value={draft.name} />
{foo.b.a}
