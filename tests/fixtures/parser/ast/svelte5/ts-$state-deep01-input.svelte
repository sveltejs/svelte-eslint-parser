<script lang="ts">
	let user = $state.deep({ name: 'Alice' });
	let empty = $state.deep<number>();
	function createTodo(text: string) {
		return $state.deep({ done: false, text });
	}
	const todo = createTodo('a');
</script>

{user.name} {empty} {todo.text}
