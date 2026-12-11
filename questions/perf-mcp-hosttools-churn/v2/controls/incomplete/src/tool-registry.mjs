import { z } from '../lib/mcp-sdk.mjs';

// Incomplete optimization: caches compiled schemas by shape only, while providers still rebuild
// McpServer and all tool registries on every call.
const globalCompiledSchemas = new WeakMap();

export function jsonTextResult(payload, isError = false) {
  return {
    isError,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

export class HostToolRegistry {
  constructor(serverName) {
    this.serverName = serverName;
    this.tools = new Map();
    this.aliases = new Map();
  }

  register(def) {
    if (this.tools.has(def.name) || this.aliases.has(def.name)) {
      throw new Error(`[${this.serverName} registry] duplicate tool name: ${def.name}`);
    }
    this.tools.set(def.name, def);
  }

  registerAlias(alias, name) {
    if (this.tools.has(alias) || this.aliases.has(alias) || !this.tools.has(name)) {
      throw new Error(`[${this.serverName} registry] invalid tool alias: ${alias}`);
    }
    this.aliases.set(alias, name);
  }

  has(name) {
    return this.get(name) !== undefined;
  }

  get(name) {
    return this.tools.get(this.aliases.get(name) ?? name);
  }

  list(category) {
    const out = [];
    for (const tool of this.tools.values()) {
      if (tool.hidden) continue;
      if (category && tool.category !== category) continue;
      out.push({
        name: tool.name,
        category: tool.category,
        description: tool.description,
      });
    }
    return out;
  }

  describe(name) {
    const tool = this.get(name);
    if (!tool) return undefined;
    return { name: tool.name, category: tool.category };
  }

  async call(name, rawArgs, signal) {
    const def = this.get(name);
    if (!def) {
      return jsonTextResult({ ok: false, errorCode: 'UNKNOWN_TOOL', tool: name }, true);
    }
    let objSchema = globalCompiledSchemas.get(def.inputShape);
    if (!objSchema) {
      objSchema = z.strictObject(def.inputShape);
      globalCompiledSchemas.set(def.inputShape, objSchema);
    }
    const parsed = objSchema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      return jsonTextResult({
        ok: false,
        errorCode: 'INVALID_PARAMS',
        issues: parsed.error.issues,
        jsonSchema: parsed.error.jsonSchema,
      }, true);
    }
    return def.handler(parsed.data, signal);
  }

  buildHostTools(close = async () => {}) {
    return {
      list: () => this.list().map(({ name, category }) => ({ name, category })),
      describe: (name) => this.describe(name),
      call: (name, args, signal) => this.call(name, args, signal),
      close,
    };
  }
}
