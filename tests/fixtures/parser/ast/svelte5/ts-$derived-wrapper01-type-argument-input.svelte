<script lang="ts">
	type Fn = (i: string) => number;
	let a = $derived<{ fn: (i: string) => number }>({ fn: (i) => i.length });
	let b = $derived.deep<{ fn: Fn }>({ fn: (i) => i.length });
	class A<T extends string> {
		c = $derived<(t: T) => this>((t) => (t.length ? this : this));
	}
</script>

{a.fn('')} {b.fn('')} {new A().c}
