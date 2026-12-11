import { collectAmbiguousDottedAliases, dottedAliasIsUnambiguous, wireToolInnerName } from './tool-name-aliases.mjs';
import {
  CODE_MODE_EXEC_TOOL_NAME,
  dottedToolName,
  namespacedToolName,
} from './tools.mjs';

const BUILTIN_FUNCTIONS_NAMESPACE = 'functions';

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function addWireToolName(names, tool, namespace, ambiguousDottedAliases) {
  if (!isPlainObject(tool)) return;
  const name = wireToolInnerName(tool);
  if (!name) return;
  if (!namespace || namespace === BUILTIN_FUNCTIONS_NAMESPACE) {
    names.add(name);
    return;
  }
  names.add(namespacedToolName(namespace, name));
  const dotted = dottedToolName(namespace, name);
  if (dottedAliasIsUnambiguous(namespace, name) && !ambiguousDottedAliases?.has(dotted)) {
    names.add(dotted);
  }
  if (name !== CODE_MODE_EXEC_TOOL_NAME) names.add(name);
}

function addWireToolSpecs(names, specs, ambiguousDottedAliases) {
  if (!Array.isArray(specs)) return;
  for (const spec of specs) {
    if (!isPlainObject(spec)) continue;
    if (spec.type === 'namespace' && Array.isArray(spec.tools)) {
      const namespace = typeof spec.name === 'string' ? spec.name : undefined;
      for (const inner of spec.tools) addWireToolName(names, inner, namespace, ambiguousDottedAliases);
      continue;
    }
    addWireToolName(names, spec, undefined, ambiguousDottedAliases);
  }
}

/** Tool names the outbound Responses body actually declared. */
export function collectDeclaredWireToolNames(body) {
  const names = new Set();
  if (!isPlainObject(body)) return names;
  const specGroups = [body.tools];
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (
        isPlainObject(item)
        && (item.type === 'additional_tools' || item.type === 'tool_search_output')
      ) specGroups.push(item.tools);
    }
  }
  const ambiguousDottedAliases = collectAmbiguousDottedAliases(specGroups);
  for (const specs of specGroups) addWireToolSpecs(names, specs, ambiguousDottedAliases);
  return names;
}
