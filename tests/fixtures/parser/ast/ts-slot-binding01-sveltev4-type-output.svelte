<script lang="ts">
  import Component from "./ts-slot-binding01-sveltev4-input-child.svelte"; // Component: new (options: ComponentConstructorOptions<{ [key: string]: any; }>) => SvelteComponent<{ [key: string]: any; }, { [evt: string]: CustomEvent<any>; }, { [key: string]: any; }>
</script>

<Component> <!-- Component: new (options: ComponentConstructorOptions<{ [key: string]: any; }>) => SvelteComponent<{ [key: string]: any; }, { [evt: string]: CustomEvent<any>; }, { [key: string]: any; }> -->
  <div let:foo={bar}>{bar.prop}</div> <!-- bar: any, bar.prop: any -->
</Component>
