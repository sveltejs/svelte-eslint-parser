<script lang="ts">
	type Fn = (i: string) => number;
	let a = $derived<{ fn: (i: string) => number }>({ fn: (i) => i.length });
	let b = $derived.deep<{ fn: Fn }>({ fn: (i) => i.length });
	let d = ($derived<{ fn: Fn }>)({ fn: (i) => i.length });
	let e = ($derived.deep as (f: Fn) => Fn)((i) => i.length);
	let f: { fn: Fn } = $derived.deep({ fn: (i) => i.length });
	type User = { name: string };
	let user = $state({ name: 'Ada' });
	let g = $derived.deep<User>(user);
	class A<T extends string> {
		c = $derived<(t: T) => this>((t) => (t.length ? this : this));
	}
</script>

{a.fn('')} {b.fn('')} {new A().c} {d.fn('')} {e('')} {f.fn('')} {g.name}
