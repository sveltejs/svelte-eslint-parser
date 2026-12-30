<script lang="ts">
	let user = $state.deep({ name: 'Alice' }); // user: { name: string; }, $state.deep({ name: 'Alice' }): { name: string; }
	let empty = $state.deep<number>(); // empty: number | undefined, $state.deep<number>(): number | undefined
	function createTodo(text: string) { // createTodo: (text: string) => { done: boolean; text: string; }, text: string
		return $state.deep({ done: false, text }); // $state.deep({ done: false, text }): { done: boolean; text: string; }
	}
	const todo = createTodo('a'); // todo: { done: boolean; text: string; }, createTodo('a'): { done: boolean; text: string; }
</script>

{user.name} {empty} {todo.text} <!-- user.name: string, empty: number | undefined, todo.text: string -->
