function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Collect top-level and Responses Lite tool containers without altering their order. */
export function collectResponsesToolGroups(body) {
  if (!isPlainObject(body)) return [];

  const groups = [];
  if (Array.isArray(body.tools)) groups.push(body.tools);
  if (!Array.isArray(body.input)) return groups;

  for (const item of body.input) {
    if (isPlainObject(item) && item.type === 'additional_tools' && Array.isArray(item.tools)) {
      groups.push(item.tools);
    }
  }
  return groups;
}

export const CANONICAL_ONLY_TOOL_FIELDS = [
  { field: 'external_web_access', toolTypes: new Set(['web_search', 'web_search_preview']), capabilityGated: true },
  { field: 'defer_loading' },
];

export function stripCanonicalOnlyToolFields(body, includeCapabilityGated) {
  if (!isPlainObject(body)) return body;

  const rewriteTools = (tools) => {
    let changed = false;
    const rewritten = tools.map(tool => {
      if (!isPlainObject(tool)) return tool;
      let next = tool;
      for (const { field, toolTypes, capabilityGated } of CANONICAL_ONLY_TOOL_FIELDS) {
        if (capabilityGated && !includeCapabilityGated) continue;
        if (!Object.hasOwn(next, field)) continue;
        if (toolTypes && (typeof next.type !== 'string' || !toolTypes.has(next.type))) continue;
        const { [field]: _private, ...rest } = next;
        next = rest;
      }
      if (next === tool) return tool;
      changed = true;
      return next;
    });
    return changed ? rewritten : tools;
  };

  let rewrittenBody = body;
  if (Array.isArray(body.tools)) {
    const tools = rewriteTools(body.tools);
    if (tools !== body.tools) rewrittenBody = { ...rewrittenBody, tools };
  }
  if (!Array.isArray(body.input)) return rewrittenBody;

  let input;
  for (let index = 0; index < body.input.length; index += 1) {
    const item = body.input[index];
    if (!isPlainObject(item) || item.type !== 'additional_tools' || !Array.isArray(item.tools)) continue;
    const tools = rewriteTools(item.tools);
    if (tools === item.tools) continue;
    input ??= [...body.input];
    input[index] = { ...item, tools };
  }
  return input ? { ...rewrittenBody, input } : rewrittenBody;
}
