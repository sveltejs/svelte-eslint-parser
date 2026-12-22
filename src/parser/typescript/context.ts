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

  /** The number of the insertions that are already processed. */
  private insertedCount = 0;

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
    while (
      this.insertedCount < this.insertions.length &&
      this.insertions[this.insertedCount].offset <= index
    ) {
      const { offset, text } = this.insertions[this.insertedCount++];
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
   * Call this before any of them is appended. The original name is restored after parsing.
   */
  public renameIdentifiers(
    identifiers: { range: [number, number]; shorthand: boolean }[],
    originalName: string,
    /** It must start with the original name. */
    newName: string,
  ): void {
    this.restoreContext.addRenamedIdentifier(newName, originalName);
    for (const { range, shorthand } of identifiers) {
      this.insertions.push({
        offset: range[1],
        // Keep the key of a shorthand property. e.g. `{ $state }` to `{ $state: $state2 }`
        text: shorthand ? `: ${newName}` : newName.slice(originalName.length),
      });
    }
    this.insertions.sort((a, b) => a.offset - b.offset);
  }

  /** Get the original code in the given range, with the names used in the virtual code. */
  public getRenamedText(start: number, end: number): string {
    let text = "";
    let index = start;
    for (const insertion of this.insertions) {
      // The same offset can be there twice, as in `appendOriginal`.
      if (insertion.offset <= index || end < insertion.offset) continue;
      text += this.originalCode.slice(index, insertion.offset) + insertion.text;
      index = insertion.offset;
    }
    return text + this.originalCode.slice(index, end);
  }

  public generateUniqueId(base: string): string {
    return this.unique.generate(base, this.originalCode, this.script);
  }
}
