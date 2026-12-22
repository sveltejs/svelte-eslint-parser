import type {
  SvelteActionDirective,
  SvelteAnimationDirective,
  SvelteAttribute,
  SvelteShorthandAttribute,
  SvelteAttachTag,
  SvelteBindingDirective,
  SvelteClassDirective,
  SvelteDirective,
  SvelteEventHandlerDirective,
  SvelteLetDirective,
  SvelteSpreadAttribute,
  SvelteTransitionDirective,
  SvelteStartTag,
  SvelteName,
  SvelteStyleDirective,
  SvelteStyleDirectiveLongform,
  SvelteStyleDirectiveShorthand,
  SvelteElement,
  SvelteScriptElement,
  SvelteStyleElement,
  SvelteElseBlock,
  SvelteAwaitBlock,
  SvelteFunctionBindingsExpression,
} from "../../ast/index.js";
import type ESTree from "estree";
import type { Context } from "../../context/index.js";
import type * as SvAST from "../svelte-ast-types.js";
import type * as Compiler from "../svelte-ast-types-for-v5.js";
import { getWithLoc, indexOf } from "./common.js";
import {
  getComponentPropsType,
  getDynamicComponentName,
} from "./component-props.js";
import { convertMustacheTag } from "./mustache.js";
import { convertTextToLiteral } from "./text.js";
import { ParseError } from "../../errors.js";
import type { ScriptLetCallback } from "../../context/script-let.js";
import { svelteVersion } from "../svelte-version.js";
import { hasTypeInfo } from "../../utils/index.js";
import { getModifiers } from "../compat.js";

type LetDirective = Omit<Compiler.LetDirective, "expression"> & {
  expression: SvAST.LetDirective["expression"];
};
type StandardDirective =
  | Exclude<Compiler.Directive, Compiler.StyleDirective | Compiler.LetDirective>
  | LetDirective;

/** Convert for Attributes */
export function* convertAttributes(
  attributes: (
    | SvAST.AttributeOrDirective
    | Compiler.Attribute
    | Compiler.SpreadAttribute
    | Compiler.AttachTag
    | Compiler.Directive
  )[],
  parent: SvelteStartTag,
  ctx: Context,
): IterableIterator<
  | SvelteAttribute
  | SvelteShorthandAttribute
  | SvelteSpreadAttribute
  | SvelteAttachTag
  | SvelteDirective
  | SvelteStyleDirective
> {
  for (const attr of attributes) {
    if (attr.type === "Attribute") {
      yield convertAttribute(attr, parent, ctx);
      continue;
    }
    if (attr.type === "SpreadAttribute" || attr.type === "Spread") {
      yield convertSpreadAttribute(attr, parent, ctx);
      continue;
    }
    if (attr.type === "AttachTag") {
      yield convertAttachTag(attr, parent, ctx);
      continue;
    }
    if (attr.type === "BindDirective" || attr.type === "Binding") {
      yield convertBindingDirective(attr, parent, ctx);
      continue;
    }
    if (attr.type === "OnDirective" || attr.type === "EventHandler") {
      yield convertEventHandlerDirective(attr, parent, ctx);
      continue;
    }
    if (attr.type === "ClassDirective" || attr.type === "Class") {
      yield convertClassDirective(attr, parent, ctx);
      continue;
    }
    if (attr.type === "StyleDirective") {
      yield convertStyleDirective(attr, parent, ctx);
      continue;
    }
    if (attr.type === "TransitionDirective" || attr.type === "Transition") {
      yield convertTransitionDirective(attr, parent, ctx);
      continue;
    }
    if (attr.type === "AnimateDirective" || attr.type === "Animation") {
      yield convertAnimationDirective(attr, parent, ctx);
      continue;
    }
    if (attr.type === "UseDirective" || attr.type === "Action") {
      yield convertActionDirective(attr, parent, ctx);
      continue;
    }
    if (attr.type === "LetDirective") {
      yield convertLetDirective(attr as LetDirective, parent, ctx);
      continue;
    }
    if (attr.type === "Let") {
      yield convertLetDirective(attr, parent, ctx);
      continue;
    }
    if (attr.type === "Ref") {
      throw new ParseError("Ref are not supported.", attr.start, ctx);
    }
    if ((attr as any).type === "Style") {
      throw new ParseError(
        `Svelte v3.46.0 is no longer supported. Please use Svelte>=v3.46.1.`,
        attr.start,
        ctx,
      );
    }
    throw new ParseError(
      `Unknown directive or attribute (${attr.type}) are not supported.`,
      attr.start,
      ctx,
    );
  }
}

/** Convert for Attribute */
function convertAttribute(
  node: SvAST.Attribute | Compiler.Attribute,
  parent: SvelteAttribute["parent"],
  ctx: Context,
): SvelteAttribute | SvelteShorthandAttribute {
  const attribute: SvelteAttribute = {
    type: "SvelteAttribute",
    boolean: false,
    key: null as any,
    value: [],
    parent,
    ...ctx.getConvertLocation(node),
  };
  const keyStart = ctx.code.indexOf(node.name, node.start);
  const keyRange = { start: keyStart, end: keyStart + node.name.length };
  attribute.key = {
    type: "SvelteName",
    name: node.name,
    parent: attribute,
    ...ctx.getConvertLocation(keyRange),
  };

  if (node.value === true) {
    // Boolean attribute
    attribute.boolean = true;
    ctx.addToken("HTMLIdentifier", keyRange);
    return attribute;
  }
  const value = node.value;
  const shorthand =
    isAttributeShorthandForSvelteV4(value) ||
    isAttributeShorthandForSvelteV5(value);
  if (shorthand) {
    const key: ESTree.Identifier = {
      ...attribute.key,
      type: "Identifier",
    };
    const sAttr: SvelteShorthandAttribute = {
      type: "SvelteShorthandAttribute",
      key,
      value: key,
      parent,
      loc: attribute.loc,
      range: attribute.range,
    };
    (key as any).parent = sAttr;
    ctx.scriptLet.addObjectShorthandProperty(attribute.key, sAttr, (es) => {
      if (
        // FIXME: Older parsers may use the same node. In that case, do not replace.
        // We will drop support for ESLint v7 in the next major version and remove this branch.
        es.key !== es.value
      ) {
        sAttr.key = es.key;
      }
      sAttr.value = es.value;
    });
    return sAttr;
  }
  // Not required for shorthands. Therefore, register the token here.
  ctx.addToken("HTMLIdentifier", keyRange);

  processAttributeValue(value, attribute, parent, ctx);

  return attribute;

  function isAttributeShorthandForSvelteV4(
    value: Exclude<(SvAST.Attribute | Compiler.Attribute)["value"], boolean>,
  ): value is [SvAST.AttributeShorthand] {
    return Array.isArray(value) && value[0]?.type === "AttributeShorthand";
  }

  function isAttributeShorthandForSvelteV5(
    value: Exclude<
      (SvAST.Attribute | Compiler.Attribute)["value"],
      boolean | [SvAST.AttributeShorthand]
    >,
  ): boolean {
    return (
      !Array.isArray(value) &&
      value.type === "ExpressionTag" &&
      ctx.code[node.start] === "{" &&
      ctx.code[node.end - 1] === "}"
    );
  }
}

/** Common process attribute value */
function processAttributeValue(
  nodeValue:
    | (
        SvAST.Text | SvAST.MustacheTag | Compiler.Text | Compiler.ExpressionTag
      )[]
    | Compiler.ExpressionTag,
  attribute: SvelteAttribute | SvelteStyleDirectiveLongform,
  attributeParent: (SvelteAttribute | SvelteStyleDirectiveLongform)["parent"],
  ctx: Context,
) {
  const nodes = (Array.isArray(nodeValue) ? nodeValue : [nodeValue])
    .filter(
      (v) =>
        v.type !== "Text" ||
        // ignore empty
        // https://github.com/sveltejs/svelte/pull/6539
        v.start < v.end,
    )
    .map((v, index, array) => {
      if (v.type === "Text") {
        const next = array[index + 1];
        if (next && next.start < v.end) {
          // Maybe bug in Svelte can cause the completion index to shift.
          return {
            ...v,
            end: next.start,
          };
        }
      }
      return v;
    });
  if (
    nodes.length === 1 &&
    (nodes[0].type === "ExpressionTag" || nodes[0].type === "MustacheTag") &&
    attribute.type === "SvelteAttribute"
  ) {
    const typing = buildAttributeType(
      attributeParent.parent,
      attribute.key.name,
      ctx,
    );
    const mustache = convertMustacheTag(nodes[0], attribute, typing, ctx);
    attribute.value.push(mustache);
    return;
  }
  for (const v of nodes) {
    if (v.type === "Text") {
      attribute.value.push(convertTextToLiteral(v, attribute, ctx));
      continue;
    }
    if (v.type === "ExpressionTag" || v.type === "MustacheTag") {
      const mustache = convertMustacheTag(v, attribute, null, ctx);
      attribute.value.push(mustache);
      continue;
    }
    const u: any = v;
    throw new ParseError(
      `Unknown attribute value (${u.type}) are not supported.`,
      u.start,
      ctx,
    );
  }
}

/** Build attribute type */
function buildAttributeType(
  element: SvelteElement | SvelteScriptElement | SvelteStyleElement,
  attrName: string,
  ctx: Context,
) {
  if (
    svelteVersion.gte(5) &&
    attrName.startsWith("on") &&
    (element.type !== "SvelteElement" ||
      element.kind === "html" ||
      isTypedSpecialElement(element, ctx))
  ) {
    const name = attrName.slice(2);
    return buildEventHandlerType(
      element,
      isCaptureEvent(name) ? name.slice(0, -"capture".length) : name,
      ctx,
      attrName,
    );
  }
  if (element.type !== "SvelteElement" || element.kind !== "component") {
    return null;
  }
  const componentPropsType = getComponentPropsType(element, ctx);
  // Look the prop up in each member of a union separately: `keyof` of the whole
  // union keeps only the keys every member has, so it drops a prop only some
  // members declare, and TypeScript gives up on it as too complex (TS2590) for
  // unions of large props such as HTML attributes.
  return conditional({
    check: componentPropsType,
    extends: `infer MEMBER`,
    true: conditional({
      check: `MEMBER`,
      extends: `unknown`,
      true: conditional({
        check: `'${attrName}'`,
        extends: `keyof MEMBER`,
        true: `MEMBER['${attrName}']`,
        false: `never`,
      }),
      false: `never`,
    }),
    false: `never`,
  });

  /** Generate `C extends E ? T : F` type. */
  function conditional(types: {
    check: string;
    extends: string;
    true: string;
    false: string;
  }) {
    return `${types.check} extends ${types.extends}?(${types.true}):(${types.false})`;
  }
}

/** Whether Svelte 5 listens to this event attribute in the capture phase. */
function isCaptureEvent(name: string): boolean {
  return (
    name.endsWith("capture") &&
    name !== "gotpointercapture" &&
    name !== "lostpointercapture"
  );
}

/** Special elements whose attributes `svelte/elements` declares. */
const TYPED_SPECIAL_ELEMENTS = new Set([
  "svelte:window",
  "svelte:document",
  "svelte:body",
  "svelte:boundary",
]);

/** Whether `svelte/elements` declares the attributes of this special element. */
function isTypedSpecialElement(element: SvelteElement, ctx: Context): boolean {
  return (
    element.kind === "special" &&
    TYPED_SPECIAL_ELEMENTS.has(ctx.elements.get(element)!.name)
  );
}

/** Convert for Spread */
function convertSpreadAttribute(
  node: SvAST.Spread | Compiler.SpreadAttribute,
  parent: SvelteSpreadAttribute["parent"],
  ctx: Context,
): SvelteSpreadAttribute {
  const attribute: SvelteSpreadAttribute = {
    type: "SvelteSpreadAttribute",
    argument: null as any,
    parent,
    ...ctx.getConvertLocation(node),
  };

  const spreadStart = ctx.code.indexOf("...", node.start);
  ctx.addToken("Punctuator", {
    start: spreadStart,
    end: spreadStart + 3,
  });

  ctx.scriptLet.addExpression(node.expression, attribute, null, (es) => {
    attribute.argument = es;
  });

  return attribute;
}

function convertAttachTag(
  node: Compiler.AttachTag,
  parent: SvelteAttachTag["parent"],
  ctx: Context,
): SvelteAttachTag {
  const attachTag: SvelteAttachTag = {
    type: "SvelteAttachTag",
    expression: node.expression,
    parent,
    ...ctx.getConvertLocation(node),
  };

  ctx.scriptLet.addExpression(
    node.expression,
    attachTag,
    buildAttachmentType(parent.parent, ctx),
    (es) => {
      attachTag.expression = es;
    },
  );

  const atAttachStart = ctx.code.indexOf("@attach", attachTag.range[0]);
  ctx.addToken("MustacheKeyword", {
    start: atAttachStart,
    end: atAttachStart + 7,
  });

  return attachTag;
}

/**
 * Type of an `{@attach}` expression: an attachment of the element, as
 * `svelte/elements` declares it, or the attachment prop of a component, which
 * receives it under a symbol key.
 */
function buildAttachmentType(
  element: SvelteElement | SvelteScriptElement | SvelteStyleElement,
  ctx: Context,
): string | null {
  if (
    !ctx.isTypeScript() ||
    !svelteVersion.gte(5) ||
    element.type !== "SvelteElement"
  ) {
    return null;
  }
  if (
    element.kind === "component" ||
    getDynamicComponentName(element, ctx) != null
  ) {
    const componentPropsType = getComponentPropsType(element, ctx);
    return `(${componentPropsType} extends infer MEMBER?(MEMBER extends unknown?symbol extends keyof MEMBER?MEMBER[symbol]:never:never) extends infer ATTACHMENT?[ATTACHMENT] extends [never]?any:ATTACHMENT:never:never)`;
  }
  const name = ctx.elements.get(element)!.name;
  if (name === "svelte:element") {
    // It renders a tag known only at runtime.
    return "import('svelte/elements').HTMLAttributes<globalThis.Element>[symbol]";
  }
  if (element.kind !== "html" && !isTypedSpecialElement(element, ctx)) {
    return null;
  }
  // `svelte/elements` declares no attachment on SVG elements.
  return `(import('svelte/elements').SvelteHTMLElements['${name}'] extends infer ATTRS?symbol extends keyof ATTRS?ATTRS[symbol]:import('svelte/attachments').Attachment<${buildTagElementType(name)}>:never)`;
}

/** Convert for Binding Directive */
function convertBindingDirective(
  node: SvAST.DirectiveForExpression | Compiler.BindDirective,
  parent: SvelteDirective["parent"],
  ctx: Context,
): SvelteBindingDirective {
  const directive: SvelteBindingDirective = {
    type: "SvelteDirective",
    kind: "Binding",
    key: null as any,
    shorthand: false,
    expression: null,
    parent,
    ...ctx.getConvertLocation(node),
  };
  processDirective(node, directive, ctx, {
    processExpression(expression, shorthand) {
      directive.shorthand = shorthand;
      if (ctx.isTypeScript() && expression.type === "Identifier") {
        // TypeScript keeps a `let` narrowed inside closures unless it sees a
        // write, so the write the binding performs must be visible to it.
        ctx.scriptLet.addTypeOnlyStatement(
          `${expression.name} = ${expression.name};`,
        );
      }
      return ctx.scriptLet.addExpression(
        expression,
        directive,
        buildFunctionBindingsType(node, parent.parent, expression, ctx),
        (es, { getScope }) => {
          directive.expression = es;
          if (isFunctionBindings(ctx, es)) {
            (
              directive.expression as any as SvelteFunctionBindingsExpression
            ).type = "SvelteFunctionBindingsExpression";
            return;
          }
          const scope = getScope(es);
          const reference = scope.references.find(
            (ref) => ref.identifier === es,
          );
          if (reference) {
            // The bind directive does read and write.
            reference.isWrite = () => true;
            reference.isWriteOnly = () => false;
            reference.isReadWrite = () => true;
            reference.isReadOnly = () => false;
            reference.isRead = () => true;
          }
        },
      );
    },
  });
  return directive;
}

/**
 * Function bindings are typed as a setter of the bound value: what the getter
 * returns, or the element or component instance for `bind:this`. The
 * assertion applies to the whole `getter, setter` sequence, so it contextually
 * types only the setter, whose parameter receives the value.
 */
function buildFunctionBindingsType(
  node: SvAST.DirectiveForExpression | Compiler.BindDirective,
  element: SvelteStartTag["parent"],
  expression: ESTree.Expression,
  ctx: Context,
): string | null {
  if (
    element.type !== "SvelteElement" ||
    expression.type !== "SequenceExpression" ||
    !isFunctionBindings(ctx, {
      ...expression,
      range: [getWithLoc(expression).start, getWithLoc(expression).end],
    })
  ) {
    return null;
  }
  if (node.name === "this") {
    const instanceType = buildBindThisType(element, ctx);
    // The binding is reset to `null` when the element or component goes away.
    return instanceType && `(value: ${instanceType} | null) => void`;
  }
  if (element.kind !== "component") {
    return buildBoundValueType(expression.expressions[0], "any", ctx);
  }
  const propType = buildAttributeType(element, node.name, ctx);
  // An undeclared prop resolves to `never`, which would poison the parameter.
  const contextualType = propType
    ? `[${propType}] extends [never] ? any : (${propType})`
    : "any";
  return buildBoundValueType(expression.expressions[0], contextualType, ctx);
}

/**
 * svelte2tsx compiles a function binding to
 * `__sveltets_2_get_set_binding(get, set)`, which returns `T` and gives `T` to
 * the setter, in a place whose contextual type is the bound prop. `T` is
 * inferred the same way here, so it is what the getter returns, with literal
 * types kept when the prop has them, or the prop's type for a `null` getter
 * (for a readonly binding).
 */
function buildBoundValueType(
  getter: ESTree.Expression,
  contextualType: string,
  ctx: Context,
): string | null {
  if (!ctx.isTypeScript()) {
    return null;
  }
  const loc = getWithLoc(getter);
  const id = ctx.scriptLet.generateUniqueId("boundValue");
  ctx.scriptLet.addTypeOnlyStatement(
    `const ${id} = (<T,>(get: (() => T) | null | undefined, set: (value: T) => void): T => null!)((${ctx.code.slice(loc.start, loc.end)}), (_) => {}) satisfies (${contextualType});`,
    "VariableDeclaration",
  );
  return `(value: typeof ${id}) => void`;
}

/** Type of the value `bind:this` receives from the element or component. */
function buildBindThisType(
  element: SvelteElement,
  ctx: Context,
): string | null {
  // The element's own name node is not converted yet.
  const name = ctx.elements.get(element)!.name;
  if (element.kind === "component") {
    // A Svelte 5 component instance is the object of its exports.
    return `(typeof ${name} extends import('svelte').Component<any, infer E extends Record<string, any>> ? E : typeof ${name} extends new (...args: any[]) => infer I ? I : any)`;
  }
  if (element.kind === "special") {
    return name === "svelte:element" ? "Element" : null;
  }
  return buildTagElementType(name);
}

/** DOM type of the element a tag name creates. */
function buildTagElementType(name: string): string {
  const tag = JSON.stringify(name);
  // `globalThis` because the component may declare its own `Element` type.
  return `(${tag} extends infer K ? K extends keyof HTMLElementTagNameMap ? HTMLElementTagNameMap[K] : K extends keyof SVGElementTagNameMap ? SVGElementTagNameMap[K] : globalThis.Element : never)`;
}

/**
 * Checks whether the given expression is Function bindings (added in Svelte 5.9.0) or not.
 * See https://svelte.dev/docs/svelte/bind#Function-bindings
 */
function isFunctionBindings(
  ctx: Context,
  expression: ESTree.Expression,
): expression is ESTree.SequenceExpression {
  // Svelte 3/4 does not support Function bindings.
  if (!svelteVersion.gte(5)) {
    return false;
  }
  if (
    expression.type !== "SequenceExpression" ||
    expression.expressions.length !== 2
  ) {
    return false;
  }
  const bindValueOpenIndex = ctx.code.lastIndexOf("{", expression.range![0]);
  if (bindValueOpenIndex < 0) return false;
  const betweenText = ctx.code
    .slice(bindValueOpenIndex + 1, expression.range![0])
    // Strip comments
    .replace(/\/\/[^\n]*\n|\/\*[\s\S]*?\*\//g, "")
    .trim();
  return !betweenText;
}

/** Convert for EventHandler Directive */
function convertEventHandlerDirective(
  node: SvAST.DirectiveForExpression | Compiler.OnDirective,
  parent: SvelteDirective["parent"],
  ctx: Context,
): SvelteEventHandlerDirective {
  const directive: SvelteEventHandlerDirective = {
    type: "SvelteDirective",
    kind: "EventHandler",
    key: null as any,
    expression: null,
    parent,
    ...ctx.getConvertLocation(node),
  };
  const typing = buildEventHandlerType(parent.parent, node.name, ctx);
  processDirective(node, directive, ctx, {
    processExpression: buildProcessExpressionForExpression(
      directive,
      ctx,
      typing,
    ),
  });
  return directive;
}

/** Build event handler type */
function buildEventHandlerType(
  element: SvelteElement | SvelteScriptElement | SvelteStyleElement,
  eventName: string,
  ctx: Context,
  /** The Svelte 5 attribute, such as `onclick`, when the handler is one. */
  attributeName?: string,
) {
  const nativeEventHandlerType = `(e:${conditional({
    check: `'${eventName}'`,
    extends: `infer EVT`,
    true: conditional({
      check: `EVT`,
      extends: `keyof HTMLElementEventMap`,
      true: `HTMLElementEventMap[EVT]`,
      false: `CustomEvent<any>`,
    }),
    false: `never`,
  })})=>void`;
  if (element.type !== "SvelteElement") {
    return nativeEventHandlerType;
  }
  const elementName = ctx.elements.get(element)!.name;
  if (element.kind === "component") {
    const componentEventsType = `import('svelte').ComponentEvents<${elementName}>`;
    return `(e:${conditional({
      check: `0`,
      extends: `(1 & ${componentEventsType})`,
      // `componentEventsType` is `any`
      //   `@typescript-eslint/parser` currently cannot parse `*.svelte` import types correctly.
      //   So if we try to do a correct type parsing, it's argument type will be `any`.
      //   A workaround is to inject the type directly, as `CustomEvent<any>` is better than `any`.
      true: `CustomEvent<any>`,
      // `componentEventsType` has an exact type.
      false: conditional({
        check: `'${eventName}'`,
        extends: `infer EVT`,
        true: conditional({
          check: `EVT`,
          extends: `keyof ${componentEventsType}`,
          true: `${componentEventsType}[EVT]`,
          false: `CustomEvent<any>`,
        }),
        false: `never`,
      }),
    })})=>void`;
  }
  // An `on:` directive keeps the native event type on special elements.
  if (element.kind === "special" && attributeName == null) {
    if (elementName === "svelte:component") return `(e:CustomEvent<any>)=>void`;
    return nativeEventHandlerType;
  }
  const svelteHTMLElementsType = "import('svelte/elements').SvelteHTMLElements";
  const legacyHandlerType = conditional({
    check: `'on:${eventName}'`,
    extends: "infer ATTR",
    true: conditional({
      check: `ATTR`,
      extends: `keyof ${svelteHTMLElementsType}[EL]`,
      true: `${svelteHTMLElementsType}[EL][ATTR]`,
      false: nativeEventHandlerType,
    }),
    false: `never`,
  });
  return conditional({
    check: `'${elementName}'`,
    extends: "infer EL",
    true: conditional({
      check: `EL`,
      extends: `keyof ${svelteHTMLElementsType}`,
      true: getHandlerAttributeNames().reduceRight(
        (fallback, name) =>
          declaredAttributeType(
            `${svelteHTMLElementsType}[EL]`,
            name,
            fallback,
          ),
        attributeName == null
          ? legacyHandlerType
          : conditional({
              check: `'${attributeName}'`,
              extends: `keyof ${svelteHTMLElementsType}[EL]`,
              true: `${svelteHTMLElementsType}[EL]['${attributeName}']`,
              false: legacyHandlerType,
            }),
      ),
      false: nativeEventHandlerType,
    }),
    false: `never`,
  });

  /**
   * Names a Svelte 5 event attribute may be declared under, best match first:
   * its own, such as `onkeydown` or a custom element's `onmy-event`, then the
   * `on:` one. A capture attribute gets the same event as the plain one.
   */
  function getHandlerAttributeNames(): string[] {
    if (attributeName == null) {
      return [];
    }
    const names = [attributeName, `on:${attributeName.slice(2)}`];
    if (isCaptureEvent(attributeName.slice(2))) {
      names.push(`on${eventName}`, `on:${eventName}`);
    }
    return names;
  }

  /**
   * Type of an attribute some member of the `attributes` union declares. An
   * `any` one does not count: it is usually from an index signature, which
   * would hide the other names.
   */
  function declaredAttributeType(
    attributes: string,
    name: string,
    fallback: string,
  ) {
    const declared = conditional({
      check: "MEMBER",
      extends: "unknown",
      true: conditional({
        check: `'${name}'`,
        extends: "keyof MEMBER",
        true: conditional({
          check: "unknown",
          extends: `MEMBER['${name}']`,
          true: "never",
          false: `MEMBER['${name}']`,
        }),
        false: "never",
      }),
      false: "never",
    });
    return `(${attributes} extends infer MEMBER?(${declared}):never) extends infer HANDLER?([HANDLER] extends [never]?(${fallback}):HANDLER):never`;
  }

  /** Generate `C extends E ? T : F` type. */
  function conditional(types: {
    check: string;
    extends: string;
    true: string;
    false: string;
  }) {
    return `${types.check} extends ${types.extends}?(${types.true}):(${types.false})`;
  }
}

/** Convert for Class Directive */
function convertClassDirective(
  node: SvAST.DirectiveForExpression | Compiler.ClassDirective,
  parent: SvelteDirective["parent"],
  ctx: Context,
): SvelteClassDirective {
  const directive: SvelteClassDirective = {
    type: "SvelteDirective",
    kind: "Class",
    key: null as any,
    shorthand: false,
    expression: null,
    parent,
    ...ctx.getConvertLocation(node),
  };
  processDirective(node, directive, ctx, {
    processExpression(expression, shorthand) {
      directive.shorthand = shorthand;
      return ctx.scriptLet.addExpression(expression, directive);
    },
  });
  return directive;
}

/** Convert for Style Directive */
function convertStyleDirective(
  node: SvAST.StyleDirective | Compiler.StyleDirective,
  parent: SvelteStyleDirective["parent"],
  ctx: Context,
): SvelteStyleDirective {
  const directive: SvelteStyleDirectiveLongform = {
    type: "SvelteStyleDirective",
    key: null as any,
    shorthand: false,
    value: [],
    parent,
    ...ctx.getConvertLocation(node),
  };
  processDirectiveKey(node, directive, ctx);

  const keyName = directive.key.name;
  if (node.value === true) {
    const shorthandDirective =
      directive as unknown as SvelteStyleDirectiveShorthand;
    shorthandDirective.shorthand = true;
    ctx.scriptLet.addExpression(
      keyName,
      shorthandDirective.key,
      null,
      (expression) => {
        if (expression.type !== "Identifier") {
          throw new ParseError(
            `Expected JS identifier or attribute value.`,
            expression.range![0],
            ctx,
          );
        }
        shorthandDirective.key.name = expression;
      },
    );
    return shorthandDirective;
  }
  ctx.addToken("HTMLIdentifier", {
    start: keyName.range[0],
    end: keyName.range[1],
  });

  processAttributeValue(node.value, directive, parent, ctx);

  return directive;
}

/** Convert for Transition Directive */
function convertTransitionDirective(
  node: SvAST.TransitionDirective | Compiler.TransitionDirective,
  parent: SvelteDirective["parent"],
  ctx: Context,
): SvelteTransitionDirective {
  const directive: SvelteTransitionDirective = {
    type: "SvelteDirective",
    kind: "Transition",
    intro: node.intro,
    outro: node.outro,
    key: null as any,
    expression: null,
    parent,
    ...ctx.getConvertLocation(node),
  };
  processDirective(node, directive, ctx, {
    processExpression: buildProcessExpressionForExpression(
      directive,
      ctx,
      null,
    ),
    processName: (name) =>
      ctx.scriptLet.addExpression(
        name,
        directive.key,
        null,
        buildFunctionNameTypeChecker(getFunctionNameTypes(), ctx),
      ),
  });
  return directive;
}

/** Convert for Animation Directive */
function convertAnimationDirective(
  node: SvAST.DirectiveForExpression | Compiler.AnimateDirective,
  parent: SvelteDirective["parent"],
  ctx: Context,
): SvelteAnimationDirective {
  const directive: SvelteAnimationDirective = {
    type: "SvelteDirective",
    kind: "Animation",
    key: null as any,
    expression: null,
    parent,
    ...ctx.getConvertLocation(node),
  };
  processDirective(node, directive, ctx, {
    processExpression: buildProcessExpressionForExpression(
      directive,
      ctx,
      null,
    ),
    processName: (name) =>
      ctx.scriptLet.addExpression(
        name,
        directive.key,
        null,
        buildFunctionNameTypeChecker(getFunctionNameTypes(), ctx),
      ),
  });
  return directive;
}

/**
 * Get the allowed node types for the name of `transition:`, `in:`, `out:` and `animate:`.
 * Svelte 5 compiles a member name such as `t.fade`. Svelte 3 and 4 do not resolve it.
 */
function getFunctionNameTypes(): ("Identifier" | "MemberExpression")[] {
  return svelteVersion.gte(5)
    ? ["Identifier", "MemberExpression"]
    : ["Identifier"];
}

/**
 * A chained name such as `t?.fade` is parsed as a `ChainExpression`, so check the expression inside
 * the chain as the name.
 */
function buildFunctionNameTypeChecker(
  expected: ("Identifier" | "MemberExpression")[],
  ctx: Context,
): ScriptLetCallback<
  ESTree.Identifier | ESTree.MemberExpression | ESTree.ChainExpression
> {
  const allowedNameTypes = new Set<string>(expected);
  return (node) => {
    let nameNode: ESTree.Node = node;
    if (node.type === "ChainExpression" && svelteVersion.gte(5)) {
      nameNode = node.expression;
    }
    if (allowedNameTypes.has(nameNode.type)) {
      return;
    }
    throw new ParseError(
      `Expected JS ${expected.join(", or ")}, but ${nameNode.type} found.`,
      nameNode.range![0],
      ctx,
    );
  };
}

/** Convert for Action Directive */
function convertActionDirective(
  node: SvAST.DirectiveForExpression | Compiler.UseDirective,
  parent: SvelteDirective["parent"],
  ctx: Context,
): SvelteActionDirective {
  const directive: SvelteActionDirective = {
    type: "SvelteDirective",
    kind: "Action",
    key: null as any,
    expression: null,
    parent,
    ...ctx.getConvertLocation(node),
  };
  processDirective(node, directive, ctx, {
    processExpression: buildProcessExpressionForExpression(
      directive,
      ctx,
      getActionParameterTyping(node.name),
    ),
    processName: (name) =>
      ctx.scriptLet.addExpression(
        name,
        directive.key,
        null,
        buildFunctionNameTypeChecker(["Identifier", "MemberExpression"], ctx),
      ),
  });
  return directive;
}

/**
 * Get the type of the parameter of `use:`.
 * A type query cannot contain `?.`, so `use:a?.b` uses `typeof a.b`. TypeScript still resolves
 * the type when `a` may be `undefined`. `?.[` has no such form, so it gets no type.
 */
function getActionParameterTyping(name: string): string | null {
  if (name.includes("?.[")) {
    return null;
  }
  return `Parameters<typeof ${name.replace(/\?\./gu, ".")}>[1]`;
}

/** Convert for Let Directive */
function convertLetDirective(
  node: SvAST.LetDirective | LetDirective,
  parent: SvelteLetDirective["parent"],
  ctx: Context,
): SvelteLetDirective {
  const directive: SvelteLetDirective = {
    type: "SvelteDirective",
    kind: "Let",
    key: null as any,
    expression: null,
    parent,
    ...ctx.getConvertLocation(node),
  };
  processDirective(node, directive, ctx, {
    processPattern(pattern) {
      return ctx.letDirCollections
        .getCollection()
        .addPattern(
          pattern,
          directive,
          buildLetDirectiveType(parent.parent, node.name, ctx),
        );
    },
    processName: node.expression
      ? undefined
      : (name) => {
          // shorthand
          ctx.letDirCollections
            .getCollection()
            .addPattern(
              name,
              directive,
              buildLetDirectiveType(parent.parent, node.name, ctx),
              (es) => {
                directive.expression = es;
              },
            );
          return [];
        },
  });
  return directive;
}

/** Build let directive param type */
function buildLetDirectiveType(
  element: SvelteElement | SvelteScriptElement | SvelteStyleElement,
  letName: string,
  ctx: Context,
) {
  if (element.type !== "SvelteElement") {
    return "any";
  }
  let slotName = "default";
  let componentName: string;
  const svelteNode = ctx.elements.get(element)!;
  const slotAttr = (
    svelteNode.attributes as (
      | SvAST.AttributeOrDirective
      | Compiler.Attribute
      | Compiler.SpreadAttribute
      | Compiler.Directive
    )[]
  ).find((attr): attr is SvAST.Attribute | Compiler.Attribute => {
    return attr.type === "Attribute" && attr.name === "slot";
  });
  if (slotAttr) {
    if (
      Array.isArray(slotAttr.value) &&
      slotAttr.value.length === 1 &&
      slotAttr.value[0].type === "Text"
    ) {
      slotName = slotAttr.value[0].data;
    } else {
      return "any";
    }
    const parent = findParentComponent(element);
    if (parent == null) return "any";
    componentName = ctx.elements.get(parent)!.name;
  } else {
    if (element.kind === "component") {
      componentName = svelteNode.name;
    } else {
      const parent = findParentComponent(element);
      if (parent == null) return "any";
      componentName = ctx.elements.get(parent)!.name;
    }
  }
  return `${String(componentName)}['$$slot_def'][${JSON.stringify(
    slotName,
  )}][${JSON.stringify(letName)}]`;

  /** Find parent component element */
  function findParentComponent(node: SvelteElement) {
    let parent:
      SvelteElement["parent"] | SvelteElseBlock | SvelteAwaitBlock | null =
      node.parent;
    while (parent && parent.type !== "SvelteElement") {
      parent = parent.parent;
    }
    if (!parent || parent.kind !== "component") {
      return null;
    }
    return parent;
  }
}

type DirectiveProcessors<
  D extends SvAST.Directive | StandardDirective,
  S extends SvelteDirective,
  E extends Exclude<
    D["expression"] & S["expression"],
    SvelteFunctionBindingsExpression
  >,
> =
  | {
      processExpression: (
        expression: E,
        shorthand: boolean,
      ) => ScriptLetCallback<NonNullable<E>>[];
      processPattern?: undefined;
      processName?: (
        expression: SvelteName,
      ) => ScriptLetCallback<Exclude<S["key"]["name"], SvelteName>>[];
    }
  | {
      processExpression?: undefined;
      processPattern: (
        expression: E,
        shorthand: boolean,
      ) => ScriptLetCallback<NonNullable<E>>[];
      processName?: (
        expression: SvelteName,
      ) => ScriptLetCallback<Exclude<S["key"]["name"], SvelteName>>[];
    };

/** Common process for directive */
function processDirective<
  D extends SvAST.Directive | StandardDirective,
  S extends SvelteDirective,
  E extends Exclude<
    D["expression"] & S["expression"],
    SvelteFunctionBindingsExpression
  >,
>(
  node: D & { expression: null | E },
  directive: S,
  ctx: Context,
  processors: DirectiveProcessors<D, S, E>,
) {
  processDirectiveKey(node, directive, ctx);
  processDirectiveExpression<D, S, E>(node, directive, ctx, processors);
}

/** Common process for directive key */
function processDirectiveKey<
  D extends
    | SvAST.Directive
    | SvAST.StyleDirective
    | StandardDirective
    | Compiler.StyleDirective,
  S extends SvelteDirective | SvelteStyleDirective,
>(node: D, directive: S, ctx: Context) {
  const colonIndex = ctx.code.indexOf(":", directive.range[0]);
  ctx.addToken("HTMLIdentifier", {
    start: directive.range[0],
    end: colonIndex,
  });
  const nameIndex = ctx.code.indexOf(node.name, colonIndex + 1);
  const nameRange = {
    start: nameIndex,
    end: nameIndex + node.name.length,
  };

  let keyEndIndex = nameRange.end;

  // modifiers
  if (ctx.code[nameRange.end] === "|") {
    let nextStart = nameRange.end + 1;
    let nextEnd = indexOf(
      ctx.code,
      (c) => c === "=" || c === ">" || c === "/" || c === "|" || !c.trim(),
      nextStart,
    );
    ctx.addToken("HTMLIdentifier", { start: nextStart, end: nextEnd });
    while (ctx.code[nextEnd] === "|") {
      nextStart = nextEnd + 1;
      nextEnd = indexOf(
        ctx.code,
        (c) => c === "=" || c === ">" || c === "/" || c === "|" || !c.trim(),
        nextStart,
      );
      ctx.addToken("HTMLIdentifier", { start: nextStart, end: nextEnd });
    }
    keyEndIndex = nextEnd;
  }

  const key = (directive.key = {
    type: "SvelteDirectiveKey",
    name: null as any,
    modifiers: getModifiers(
      node as SvAST.Directive | SvAST.StyleDirective | Compiler.Directive,
    ),
    parent: directive,
    ...ctx.getConvertLocation({ start: node.start, end: keyEndIndex }),
  });

  // put name
  key.name = {
    type: "SvelteName",
    name: node.name,
    parent: key,
    ...ctx.getConvertLocation(nameRange),
  };
}

/** Common process for directive expression */
function processDirectiveExpression<
  D extends SvAST.Directive | StandardDirective,
  S extends SvelteDirective,
  E extends Exclude<D["expression"], SvelteFunctionBindingsExpression>,
>(
  node: D & { expression: null | E },
  directive: S,
  ctx: Context,
  processors: DirectiveProcessors<D, S, E>,
) {
  const key = directive.key;
  const keyName = key.name as SvelteName;
  let shorthand = false;

  if (node.expression) {
    shorthand =
      node.expression.type === "Identifier" &&
      node.expression.name === node.name &&
      getWithLoc(node.expression).start === keyName.range[0];
    if (shorthand && getWithLoc(node.expression).end !== keyName.range[1]) {
      // The identifier location may be incorrect in some edge cases.
      // e.g. bind:value=""
      getWithLoc(node.expression).end = keyName.range[1];
    }
    if (processors.processExpression) {
      processors.processExpression(node.expression, shorthand).push((es) => {
        if (
          node.expression &&
          ((es.type as string) === "SvelteFunctionBindingsExpression"
            ? "SequenceExpression"
            : es.type) !== node.expression.type
        ) {
          throw new ParseError(
            `Expected ${node.expression.type}, but ${es.type} found.`,
            es.range![0],
            ctx,
          );
        }
        directive.expression = es;
      });
    } else {
      processors.processPattern(node.expression, shorthand).push((es) => {
        directive.expression = es;
      });
    }
  }
  if (!shorthand) {
    if (processors.processName) {
      processors.processName(keyName).push((es) => {
        key.name = es;
      });
    } else {
      ctx.addToken("HTMLIdentifier", {
        start: keyName.range[0],
        end: keyName.range[1],
      });
    }
  }
}

/** Build processExpression for Expression */
function buildProcessExpressionForExpression(
  directive: SvelteDirective & { expression: null | ESTree.Expression },
  ctx: Context,
  typing: string | null,
): (expression: ESTree.Expression) => ScriptLetCallback<ESTree.Expression>[] {
  return (expression) => {
    if (hasTypeInfo(expression)) {
      return ctx.scriptLet.addExpression(expression, directive, null);
    }
    return ctx.scriptLet.addExpression(expression, directive, typing);
  };
}
