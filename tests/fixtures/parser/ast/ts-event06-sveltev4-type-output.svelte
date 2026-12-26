<script lang="ts">
    import Component from './ts-event03-input.svelte'; // Component: new (options: ComponentConstructorOptions<{ [key: string]: any; }>) => SvelteComponent<{ [key: string]: any; }, { [evt: string]: CustomEvent<any>; }, { [key: string]: any; }>
</script>

<Component on:foo="{e=>{ // Component: new (options: ComponentConstructorOptions<{ [key: string]: any; }>) => SvelteComponent<{ [key: string]: any; }, { [evt: string]: CustomEvent<any>; }, { [key: string]: any; }>, e: CustomEvent<any>
    // e.detail is number
    e.detail; // e.detail: any
}}" />
