<script lang="ts">
	class A { // A: A
		get val() { // val: number
			return 5;
		}
	}
	class B extends A { // B: B, A: typeof A
		a = $derived({ a: super.val }); // a: { a: number; }, $derived({ a: super.val }): { a: number; }
		b = $derived.deep({ a: super.val }); // b: { a: number; }, $derived.deep({ a: super.val }): { a: number; }
	}
	function f(..._args: number[]) { // f: (..._args: number[]) => { a: any; arguments: number; }, _args: number[]
		let x = $derived.deep({ a: arguments[0], arguments: 1 }); // x: { a: any; arguments: number; }, $derived.deep({ a: arguments[0], arguments: 1 }): { a: any; arguments: number; }
		return x; // x: { a: any; arguments: number; }
	}
	function make() { // make: () => { length: number; count: number; }
		let name: string | null = $state(null); // name: string | null, $state(null): null
		let x = $derived({ length: name?.length ?? 0, count: arguments.length }); // x: { length: number; count: number; }, $derived({ length: name?.length ?? 0, count: arguments.length }): { length: number; count: number; }
		name = 'Ada'; // name: string | null
		return x; // x: { length: number; count: number; }
	}
</script>

{new B().a.a} {new B().b.a} {f(1).a} {make().length} <!-- new B().a.a: number, new B().b.a: number, f(1).a: any, make().length: number -->
