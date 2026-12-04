function asSchema(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function declaresInteger(schema) {
  const type = schema.type;
  if (type === 'integer') return true;
  return Array.isArray(type) && type.includes('integer');
}

function declaresString(schema) {
  const type = schema.type;
  if (type === 'string') return true;
  return Array.isArray(type) && type.includes('string');
}

const U64_NUMBER_FIELDS = new Set(['timeout_ms']);
const U64_NUMBER_FIELDS_BY_TOOL = new Map([
  ['wait', new Set(['yield_time_ms', 'max_tokens'])],
]);

function declaresNumeric(schema) {
  const type = schema.type;
  if (type === 'integer' || type === 'number') return true;
  return Array.isArray(type) && (type.includes('integer') || type.includes('number'));
}

function resolveRef(schema, root, seen) {
  const ref = schema.$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return schema;
  if (seen.has(ref)) return undefined;
  seen.add(ref);
  let node = root;
  for (const rawSegment of ref.slice(2).split('/')) {
    const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
    const current = asSchema(node);
    if (!current) return undefined;
    node = current[segment];
  }
  const resolved = asSchema(node);
  return resolved ? resolveRef(resolved, root, seen) : undefined;
}

const COMPOSITION_KEYS = ['anyOf', 'oneOf', 'allOf'];

function compositionBranches(schema) {
  const branches = [];
  for (const key of COMPOSITION_KEYS) {
    const value = schema[key];
    if (!Array.isArray(value)) continue;
    for (const branch of value) {
      const node = asSchema(branch);
      if (node) branches.push(node);
    }
  }
  return branches;
}

function safelyIntegral(value) {
  return Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
}

function coerceValue(value, schema, root, depth, toolName, propertyName) {
  if (depth > 64) return { value, changed: false };
  const resolved = schema ? resolveRef(schema, root, new Set()) : undefined;

  if (typeof value === 'number') {
    if (!resolved) return { value, changed: false };
    const branches = compositionBranches(resolved);
    const nativeU64Field = propertyName !== undefined
      && (
        U64_NUMBER_FIELDS.has(propertyName)
        || U64_NUMBER_FIELDS_BY_TOOL.get(toolName ?? '')?.has(propertyName) === true
      );
    const nativeU64Declared = nativeU64Field
      && (declaresNumeric(resolved) || branches.some(declaresNumeric));
    const integerDeclared = declaresInteger(resolved)
      || branches.some(declaresInteger)
      || nativeU64Declared;
    if (!integerDeclared && safelyIntegral(value)) {
      const stringDeclared = declaresString(resolved) || branches.some(declaresString);
      const numericDeclared = declaresNumeric(resolved) || branches.some(declaresNumeric);
      if (stringDeclared && !numericDeclared) {
        return { value: String(value), changed: true };
      }
    }
    if (!integerDeclared || !safelyIntegral(value)) return { value, changed: false };
    return { value, changed: true };
  }

  if (Array.isArray(value)) {
    const itemSchema = resolved ? asSchema(resolved.items) : undefined;
    let changed = false;
    const next = value.map(entry => {
      const result = coerceValue(entry, itemSchema, root, depth + 1, toolName);
      if (result.changed) changed = true;
      return result.value;
    });
    return changed ? { value: next, changed: true } : { value, changed: false };
  }

  const object = asSchema(value);
  if (!object) return { value, changed: false };

  const properties = resolved ? asSchema(resolved.properties) : undefined;
  const additional = resolved ? asSchema(resolved.additionalProperties) : undefined;
  let changed = false;
  const next = {};
  for (const [key, entry] of Object.entries(object)) {
    const childSchema = asSchema(properties?.[key]) ?? additional;
    const result = coerceValue(entry, childSchema, root, depth + 1, toolName, key);
    if (result.changed) changed = true;
    next[key] = result.value;
  }
  return changed ? { value: next, changed: true } : { value, changed: false };
}

export function coerceIntegerToolArguments(args, parameters, toolName) {
  if (!parameters || !args) return args;
  if (!/\d/.test(args)) return args;
  let parsed;
  try {
    parsed = JSON.parse(args);
  } catch {
    return args;
  }
  const result = coerceValue(parsed, parameters, parameters, 0, toolName);
  if (!result.changed) return args;
  return JSON.stringify(result.value);
}
