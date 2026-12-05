import { dottedToolName, namespacedToolName } from './tools.mjs';

const BUILTIN_FUNCTIONS_NAMESPACE = 'functions';

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A dotted spelling is a safe alias only when it cannot ALSO be read as some other identity's
 * canonical `ns__name`.
 */
export function dottedAliasIsUnambiguous(namespace, name) {
  return !namespace.includes('__') && !name.includes('__');
}

export function wireToolInnerName(tool) {
  if (!isPlainObject(tool)) return undefined;
  const nestedFunction = tool.type === 'function' && isPlainObject(tool.function)
    ? tool.function
    : undefined;
  return typeof tool.name === 'string' && tool.name.length > 0
    ? tool.name
    : typeof nestedFunction?.name === 'string' && nestedFunction.name.length > 0
      ? nestedFunction.name
      : undefined;
}

/**
 * Dotted aliases that more than one declared identity would claim, plus dotted aliases that
 * collide with a canonical or bare declared name.
 */
export function collectAmbiguousDottedAliases(specGroups) {
  const owners = new Map();
  const claim = (alias, identity) => {
    const owner = owners.get(alias);
    if (owner === undefined) owners.set(alias, identity);
    else if (owner !== identity) owners.set(alias, null);
  };
  for (const specs of specGroups) {
    if (!Array.isArray(specs)) continue;
    for (const spec of specs) {
      if (!isPlainObject(spec)) continue;
      if (spec.type === 'namespace' && Array.isArray(spec.tools)) {
        const namespace = typeof spec.name === 'string' ? spec.name : undefined;
        if (!namespace) continue;
        for (const inner of spec.tools) {
          const name = wireToolInnerName(inner);
          if (!name) continue;
          if (namespace === BUILTIN_FUNCTIONS_NAMESPACE) {
            claim(name, JSON.stringify([undefined, name]));
            continue;
          }
          const identity = JSON.stringify([namespace, name]);
          claim(dottedToolName(namespace, name), identity);
          claim(namespacedToolName(namespace, name), identity);
          claim(name, identity);
        }
        continue;
      }
      const name = wireToolInnerName(spec);
      if (name) claim(name, JSON.stringify([undefined, name]));
    }
  }
  const ambiguous = new Set();
  for (const [alias, owner] of owners) if (owner === null) ambiguous.add(alias);
  return ambiguous;
}
