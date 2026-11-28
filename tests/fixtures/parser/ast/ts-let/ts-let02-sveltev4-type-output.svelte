<script lang="ts">
  import Component, { ListItem } from "./lib/Component.svelte"; // Component: new (options: ComponentConstructorOptions<{ items?: ListItem[] | undefined; }>) => SvelteComponent<{ items?: ListItem[] | undefined; }, { [evt: string]: CustomEvent<any>; }, { ...; }>, ListItem: any, ListItem: any

  const items: ListItem[] = []; // items: ListItem[]
  const item = "outside"; // item: "outside"
</script>

<Component {items} let:item> <!-- Component: new (options: ComponentConstructorOptions<{ items?: ListItem[] | undefined; }>) => SvelteComponent<{ items?: ListItem[] | undefined; }, { [evt: string]: CustomEvent<any>; }, { ...; }>, items: ListItem[], items: ListItem[], item: any -->
  <div>
    {item.title} <!-- item.title: any -->
  </div>
  <span slot="count" let:count> <!-- count: any -->
    {item} {count} <!-- item: "outside", count: any -->
  </span>
</Component>
