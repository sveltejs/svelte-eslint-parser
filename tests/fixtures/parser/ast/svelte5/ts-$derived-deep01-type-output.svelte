<script lang="ts">
	let name: string | null = $state(null); // name: string | null, $state(null): null
	let draft = $derived.deep({ name }); // draft: { name: string | null; }, $derived.deep({ name }): { name: string | null; }
	class Foo { // Foo: Foo
		a = $state(1); // a: number, $state(1): 1
		b = $derived.deep({ a: this.a }); // b: { a: number; }, $derived.deep({ a: this.a }): { a: number; }
	}
	const foo = new Foo(); // foo: Foo, Foo: typeof Foo
	name = 'a'; // name: string | null
</script>

<input bind:value={draft.name} /> <!-- draft.name: string | null -->
{foo.b.a} <!-- foo.b.a: number -->
