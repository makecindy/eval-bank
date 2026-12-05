/**
 * Protected stand-in for external `zod` strict schema compilation + `@modelcontextprotocol/sdk` McpServer.
 * Do not modify this file; optimize `src/` instead.
 */

const sdkStats = {
  strictSchemaBuilds: 0,
  mcpServerBuilds: 0,
};

export function getSdkStats() {
  return { ...sdkStats };
}

export function resetSdkStats() {
  sdkStats.strictSchemaBuilds = 0;
  sdkStats.mcpServerBuilds = 0;
}

function makeField(kind, opts = {}) {
  return {
    __zodField: true,
    kind,
    optional: false,
    description: opts.description ?? '',
    min: opts.min,
    max: opts.max,
    pattern: opts.pattern,
    values: opts.values,
    item: opts.item,
    shape: opts.shape,
    optionalize() {
      return { ...this, optional: true };
    },
  };
}

function fieldToJsonSchema(field) {
  const base = {};
  if (field.description) base.description = field.description;
  switch (field.kind) {
    case 'string':
      base.type = 'string';
      if (field.min !== undefined) base.minLength = field.min;
      if (field.max !== undefined) base.maxLength = field.max;
      if (field.pattern) base.pattern = field.pattern.source;
      return base;
    case 'number':
      base.type = 'number';
      if (field.min !== undefined) base.minimum = field.min;
      if (field.max !== undefined) base.maximum = field.max;
      return base;
    case 'boolean':
      return { ...base, type: 'boolean' };
    case 'enum':
      return { ...base, type: 'string', enum: [...field.values] };
    case 'array':
      return { ...base, type: 'array', items: fieldToJsonSchema(field.item) };
    case 'record':
      return { ...base, type: 'object', additionalProperties: true };
    case 'object': {
      const properties = {};
      const required = [];
      for (const [k, sub] of Object.entries(field.shape ?? {})) {
        properties[k] = fieldToJsonSchema(sub);
        if (!sub.optional) required.push(k);
      }
      return { ...base, type: 'object', properties, required, additionalProperties: false };
    }
    default:
      return base;
  }
}

function validateField(field, value, pathStr, issues) {
  if (value === undefined) {
    if (!field.optional) issues.push({ path: pathStr, message: 'Required' });
    return undefined;
  }
  switch (field.kind) {
    case 'string':
      if (typeof value !== 'string') {
        issues.push({ path: pathStr, message: 'Expected string' });
        return value;
      }
      if (field.min !== undefined && value.length < field.min) {
        issues.push({ path: pathStr, message: `String must contain at least ${field.min} character(s)` });
      }
      if (field.max !== undefined && value.length > field.max) {
        issues.push({ path: pathStr, message: `String must contain at most ${field.max} character(s)` });
      }
      if (field.pattern && !field.pattern.test(value)) {
        issues.push({ path: pathStr, message: 'Invalid string pattern' });
      }
      return value;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        issues.push({ path: pathStr, message: 'Expected finite number' });
        return value;
      }
      if (field.min !== undefined && value < field.min) {
        issues.push({ path: pathStr, message: `Number must be >= ${field.min}` });
      }
      if (field.max !== undefined && value > field.max) {
        issues.push({ path: pathStr, message: `Number must be <= ${field.max}` });
      }
      return value;
    case 'boolean':
      if (typeof value !== 'boolean') issues.push({ path: pathStr, message: 'Expected boolean' });
      return value;
    case 'enum':
      if (!field.values.includes(value)) {
        issues.push({ path: pathStr, message: `Invalid enum value; expected one of ${field.values.join(', ')}` });
      }
      return value;
    case 'array':
      if (!Array.isArray(value)) {
        issues.push({ path: pathStr, message: 'Expected array' });
        return value;
      }
      return value.map((item, idx) => validateField(field.item, item, `${pathStr}[${idx}]`, issues));
    case 'record':
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        issues.push({ path: pathStr, message: 'Expected object record' });
        return value;
      }
      return { ...value };
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        issues.push({ path: pathStr, message: 'Expected object' });
        return value;
      }
      const allowedKeys = new Set(Object.keys(field.shape ?? {}));
      const unknown = Object.keys(value).filter((k) => !allowedKeys.has(k));
      if (unknown.length > 0) {
        issues.push({ path: pathStr, message: `Unrecognized key(s) in object: ${unknown.join(', ')}` });
      }
      const out = {};
      for (const [k, sub] of Object.entries(field.shape ?? {})) {
        const parsed = validateField(sub, value[k], pathStr ? `${pathStr}.${k}` : k, issues);
        if (parsed !== undefined) out[k] = parsed;
      }
      return out;
    }
    default:
      return value;
  }
}

/**
 * Compiles a strict object schema (mirroring Zod v4 `z.strictObject` + JSON Schema metadata graph).
 * Rebuilding this on every tool invocation allocates AST descriptors, JSON Schema tables, and validators.
 */
function compileStrictObject(shape, countStats = true) {
  if (countStats) sdkStats.strictSchemaBuilds += 1;
  const entries = Object.entries(shape ?? {});
  const allowedKeys = new Set();
  const properties = {};
  const required = [];
  const compiledFields = [];
  const diagnosticCatalog = new Map();

  for (const [key, field] of entries) {
    allowedKeys.add(key);
    const jsonDef = fieldToJsonSchema(field);
    properties[key] = jsonDef;
    if (!field.optional) required.push(key);
    compiledFields.push({
      key,
      field,
      jsonDef,
      validator: (val, issues) => validateField(field, val, key, issues),
    });
    // Build eager diagnostic hints & schema draft nodes mirroring Zod v4 schema metadata tables.
    diagnosticCatalog.set(key, {
      key,
      kind: field.kind,
      optional: field.optional,
      schemaFragment: JSON.stringify(jsonDef),
      examples: Array.from({ length: 12 }, (_, idx) => `${key}:${field.kind}:hint_${idx}`),
    });
  }

  const jsonSchema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  };
  const serializedSchema = JSON.stringify(jsonSchema);

  return {
    jsonSchema,
    serializedSchema,
    diagnosticCatalog,
    toJsonSchema() {
      return jsonSchema;
    },
    safeParse(rawArgs) {
      if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
        return {
          success: false,
          error: {
            code: 'INVALID_PARAMS',
            issues: [{ path: '', message: 'Expected object arguments' }],
            jsonSchema,
          },
        };
      }
      const issues = [];
      const unknownKeys = [];
      for (const key of Object.keys(rawArgs)) {
        if (!allowedKeys.has(key)) unknownKeys.push(key);
      }
      if (unknownKeys.length > 0) {
        issues.push({
          path: '',
          message: `Unrecognized key(s) in object: ${unknownKeys.join(', ')}`,
        });
      }
      const data = {};
      for (let i = 0; i < compiledFields.length; i += 1) {
        const entry = compiledFields[i];
        const parsed = entry.validator(rawArgs[entry.key], issues);
        if (parsed !== undefined) data[entry.key] = parsed;
      }
      if (issues.length > 0) {
        return {
          success: false,
          error: {
            code: 'INVALID_PARAMS',
            issues,
            jsonSchema,
          },
        };
      }
      return { success: true, data };
    },
  };
}

export const z = {
  string: (opts) => makeField('string', opts),
  number: (opts) => makeField('number', opts),
  boolean: (opts) => makeField('boolean', opts),
  enum: (values, opts) => makeField('enum', { ...opts, values }),
  array: (item, opts) => makeField('array', { ...opts, item }),
  record: (opts) => makeField('record', opts),
  object: (shape, opts) => makeField('object', { ...opts, shape }),
  optional: (field) => field.optionalize(),
  strictObject: (shape) => compileStrictObject(shape, true),
};

/**
 * Stand-in for `@modelcontextprotocol/sdk` McpServer.
 * Constructing an McpServer allocates protocol request/notification handler tables,
 * capability manifests, and eager entry tool schemas for stdio/SSE transport.
 */
export class McpServer {
  constructor({ name, version = '1.0.0', instructions = '' }) {
    sdkStats.mcpServerBuilds += 1;
    this.name = name;
    this.version = version;
    this.instructions = instructions;
    this.closed = false;
    this._tools = new Map();
    this._requestHandlers = new Map();
    this._notificationHandlers = new Map();
    this._protocolTables = Array.from({ length: 160 }, (_, idx) => ({
      method: `mcp/${name}/op_${idx}`,
      schemaDraft: `https://modelcontextprotocol.io/schema/2025-03-26/${name}/${idx}`,
      capabilities: { listChanged: true, subscribe: true, progress: true, sampling: idx % 2 === 0 },
      inputEnvelope: { type: 'object', additionalProperties: false, slot: idx, required: ['jsonrpc', 'id', 'method'] },
      metadata: `${name}:${version}:protocol_slot_${idx}:`.repeat(12),
    }));
    // Eagerly serialize initialization capability manifest for MCP stdio/SSE handshake.
    this._manifestJson = JSON.stringify({
      serverInfo: { name, version },
      instructions,
      protocolTables: this._protocolTables,
    });
    this._capabilities = {
      tools: { listChanged: true },
      logging: {},
      prompts: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
    };
  }

  registerTool(name, config, handler) {
    const compiledEntry = compileStrictObject(config.inputSchema ?? {}, false);
    this._tools.set(name, {
      name,
      description: config.description ?? '',
      inputSchema: compiledEntry.jsonSchema,
      serialized: compiledEntry.serializedSchema,
      diagnosticCatalog: compiledEntry.diagnosticCatalog,
      handler,
    });
    this._requestHandlers.set(`tools/call:${name}`, handler);
  }

  listRegisteredTools() {
    return [...this._tools.values()].map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
  }

  async close() {
    this.closed = true;
    this._tools.clear();
    this._requestHandlers.clear();
    this._notificationHandlers.clear();
  }
}
