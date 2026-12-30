<script lang="ts">
    import Component from './ts-event03-input.svelte'; // Component: Component<{ onfoo: (e: { detail: number; }) => void; }, {}, string>
</script>

<Component onfoo="{e=>{ // Component: Component<{ onfoo: (e: { detail: number; }) => void; }, {}, string>, e: { detail: number; }
    // e.detail is number
    //   `@typescript-eslint/parser` doesn't get the correct types.
    //   Using `typescript-eslint-parser-for-extra-files` will give we the correct types.
    //   See `ts-event06-input.svelte` test case
    e.detail; // e.detail: number
}}" />
