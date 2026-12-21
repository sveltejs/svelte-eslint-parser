import { UniqueIdGenerator } from "../../context/unique.js";
import { RestoreContext } from "./restore.js";
import type { TSESParseForESLintResult } from "./types.js";

/**
 * Context for virtual TypeScript code.
 * See https://github.com/sveltejs/svelte-eslint-parser/blob/main/docs/internal-mechanism.md#scope-types
 */
export class VirtualTypeScriptContext {
  private readonly originalCode: string;

  public readonly restoreContext: RestoreContext;

  public script = "";

  private consumedIndex = 0;

  /** The virtual text to insert at offsets of the original code, in order. */
  private readonly insertions: { offset: number; text: string }[] = [];

  private readonly unique = new UniqueIdGenerator();

  public _beforeResult: TSESParseForESLintResult | null = null;

  public constructor(code: string) {
    this.originalCode = code;
    this.restoreContext = new RestoreContext(code);
  }

  public skipOriginalOffset(offset: number): void {
    this.consumedIndex += offset;
  }

  public skipUntilOriginalOffset(offset: number): void {
    this.consumedIndex = Math.max(offset, this.consumedIndex);
  }

  public appendOriginalToEnd(): void {
    this.appendOriginal(this.originalCode.length);
  }

  public appendOriginal(index: number): void {
    while (this.insertions.length && this.insertions[0].offset <= index) {
      const { offset, text } = this.insertions.shift()!;
      // Skip the insertions in code that was skipped.
      if (offset <= this.consumedIndex) continue;
      this.appendOriginalCode(offset);
      this.appendVirtualScript(text);
    }
    this.appendOriginalCode(index);
  }

  private appendOriginalCode(index: number): void {
    if (this.consumedIndex >= index) {
      return;
    }
    this.restoreContext.addOffset({
      original: this.consumedIndex,
      dist: this.script.length,
    });
    this.script += this.originalCode.slice(this.consumedIndex, index);
    this.consumedIndex = index;
  }

  public appendVirtualScript(virtualFragment: string): void {
    const start = this.script.length;
    this.script += virtualFragment;
    this.restoreContext.addVirtualFragmentRange(start, this.script.length);
  }

  /**
   * Use another name for the given identifiers in the virtual code.
   * The original name is restored after parsing.
   */
  public renameIdentifiers(
    identifiers: { name: string; range?: [number, number] }[],
    newName: string,
  ): void {
    for (const { name, range } of identifiers) {
      this.insertions.push({
        offset: range![1],
        // The new name starts with the original name.
        text: newName.slice(name.length),
      });
      this.restoreContext.addRenamedIdentifier(newName, name);
    }
    this.insertions.sort((a, b) => a.offset - b.offset);
  }

  public generateUniqueId(base: string): string {
    return this.unique.generate(base, this.originalCode, this.script);
  }
}
