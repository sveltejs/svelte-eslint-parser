<script lang="ts">
	class A {
		get val() {
			return 5;
		}
	}
	class B extends A {
		a = $derived({ a: super.val });
		b = $derived.deep({ a: super.val });
	}
	function f(..._args: number[]) {
		let x = $derived.deep({ a: arguments[0], arguments: 1 });
		return x;
	}
</script>

{new B().a.a} {new B().b.a} {f(1).a}
