import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { stripCanonicalOnlyToolFields } from './tool-groups.mjs';
import {
  collectSelfNamedNamespaceScrubAuthorization,
  createSelfNamedToolCallNamespaceScrubRewrite,
  scrubSelfNamedToolCallNamespaceInJson,
} from './self-named-namespace-scrub.mjs';
import { rewriteRoutedCustomToolsForUpstream, restoreRoutedCustomCallsInJson } from './custom-tool-compat.mjs';
import { rewriteRoutedNamespaceToolsForUpstream, restoreRoutedNamespaceCallsInJson } from './namespace-tool-compat.mjs';
import { collectFunctionCallRepairSchemas, repairFunctionCallsInJson } from './function-call-compat.mjs';
import { createRoutedCustomToolRestoreBlockRewrite } from './responses-custom-tool-repair.mjs';
import { createResponsesFunctionToolRepairBlockRewrite } from './responses-function-tool-repair.mjs';
import { createTranslatorBudget } from './translator-budget.mjs';
import { collectDeclaredWireToolNames } from './undeclared-tool-guard.mjs';
import { composeSseBlockRewrites, payloadRewriteAsBlockRewrite, nextSseBlock } from './sse-payload-rewrite.mjs';

/** One request owns both forward conversion and reverse tool identities. */
export function prepareResponsesCompatibility(body, policy = {}) {
  // Allocate wire identities while original declaration/selector kinds are still intact.
  // Custom conversion then sees unique names rather than ambiguous namespace spellings.
  const namespace = policy.namespaceTools === 'functions'
    ? rewriteRoutedNamespaceToolsForUpstream(body, undefined, true)
    : { body, aliases: new Map(), declarations: new Map() };
  // Preserve the route's apply_patch exception by original name, even after alias allocation.
  const passthroughNames = new Set(['apply_patch']);
  for (const [wireName, identity] of namespace.declarations) {
    if (identity.kind === 'custom' && identity.name === 'apply_patch') passthroughNames.add(wireName);
  }
  const custom = policy.customTools && policy.customTools !== 'native'
    ? rewriteRoutedCustomToolsForUpstream(namespace.body, policy.customTools === 'functions' ? false : undefined, passthroughNames)
    : { body: namespace.body, names: new Set(), repairNames: new Set() };
  // Custom restoration runs before namespace restoration, so it must recognize the
  // same authorized aliases, without treating native passthrough tools as converted.
  const convertedCustomIdentities = new Map();
  const convertedCustomAliases = new Map();
  const selectedNamespaceCoordinates = new Set([...namespace.aliases.values()].map(identity =>
    JSON.stringify([identity.namespace, identity.name])));
  for (const [wireName, identity] of namespace.declarations) {
    if (identity.kind === 'custom' && custom.names.has(wireName)) {
      convertedCustomIdentities.set(JSON.stringify([identity.namespace, identity.name]), wireName);
    }
  }
  for (const [alias, identity] of namespace.aliases) {
    if (identity.kind === 'custom' && convertedCustomIdentities.has(JSON.stringify([identity.namespace, identity.name]))) {
      custom.names.add(alias);
      convertedCustomAliases.set(alias, identity.namespace);
    }
  }
  // Resolve original coordinates and matching qualified aliases to the allocated
  // custom identity before conversion. Do not broaden the bare-name authority:
  // concatenated qualified spellings can belong to unrelated ordinary functions.
  const normalizeCustomCallIdentity = (text) => {
    if (convertedCustomAliases.size === 0) return text;
    let changed = false;
    let payload;
    try {
      payload = JSON.parse(text, (_key, value) => {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const item = value;
          if (item.type === 'function_call' && typeof item.name === 'string'
            && typeof item.namespace === 'string') {
            const coordinate = JSON.stringify([item.namespace, item.name]);
            const wireName = selectedNamespaceCoordinates.has(coordinate)
              ? convertedCustomIdentities.get(coordinate)
              : convertedCustomAliases.get(item.name) === item.namespace ? item.name : undefined;
            if (wireName !== undefined) {
              const { namespace: _namespace, ...rest } = item;
              changed = true;
              return { ...rest, name: wireName };
            }
          }
        }
        return value;
      });
    } catch { return text; }
    return changed ? JSON.stringify(payload) : text;
  };
  const schemas = policy.repairFunctionArguments ? collectFunctionCallRepairSchemas(body) : new Map();
  // Logical names remain conflict guards even after allocating distinct wire names.
  const declared = new Set([...collectDeclaredWireToolNames(body), ...collectDeclaredWireToolNames(namespace.body)]);
  const functionWireNames = new Set();
  for (const schema of schemas.values()) {
    if (!schema.namespace) functionWireNames.add(schema.name);
    else for (const [wireName, identity] of namespace.aliases) {
      if (identity.namespace === schema.namespace && identity.name === schema.name) functionWireNames.add(wireName);
    }
  }
  // Only selected namespace identities can disambiguate a self-named provider echo.
  // Reuse the namespace plan's kind-aware selector decision instead of reinterpreting it.
  const selectedNamespaceTools = new Set([...namespace.aliases.values()].map(identity =>
    JSON.stringify([identity.namespace, identity.name, identity.kind])));
  const loweredNamespaceTools = new Set([...namespace.declarations.values()].map(identity =>
    JSON.stringify([identity.namespace, identity.name, identity.kind])));
  const scrubAuthorization = collectSelfNamedNamespaceScrubAuthorization(
    namespace.body,
    new Set([...custom.names, ...custom.repairNames]),
    functionWireNames,
    body,
    policy.namespaceTools === 'functions'
      ? (ns, name, kind) => {
        const key = JSON.stringify([ns, name, kind]);
        return !loweredNamespaceTools.has(key) || selectedNamespaceTools.has(key);
      }
      : undefined,
  );
  const restoreNamespace = (text) => restoreRoutedNamespaceCallsInJson(text, namespace.aliases);
  return {
    body: policy.namespaceTools === 'functions' ? stripCanonicalOnlyToolFields(custom.body, false) : custom.body,
    needsResponseTransform: custom.names.size > 0 || custom.repairNames.size > 0 || namespace.aliases.size > 0 || schemas.size > 0,
    restoreJson(text) {
      let next = scrubSelfNamedToolCallNamespaceInJson(text, scrubAuthorization);
      next = normalizeCustomCallIdentity(next);
      next = restoreRoutedCustomCallsInJson(next, custom.names, custom.repairNames, declared);
      next = restoreNamespace(next);
      next = repairFunctionCallsInJson(next, schemas);
      return next;
    },
    createStreamRewrite() {
      const budget = createTranslatorBudget();
      const stages = [
        payloadRewriteAsBlockRewrite(createSelfNamedToolCallNamespaceScrubRewrite(scrubAuthorization)),
        payloadRewriteAsBlockRewrite(normalizeCustomCallIdentity),
        createRoutedCustomToolRestoreBlockRewrite(custom.names, budget, custom.repairNames, declared),
        payloadRewriteAsBlockRewrite(restoreNamespace),
        createResponsesFunctionToolRepairBlockRewrite(schemas, budget),
      ];
      const rewrite = composeSseBlockRewrites(...stages);
      const dispose = rewrite.dispose;
      rewrite.dispose = () => { dispose?.(); budget.dispose(); };
      return rewrite;
    },
  };
}

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

class CompatibilityResponseTransform extends Transform {
  constructor(prepared, sse) {
    super();
    this.prepared = prepared;
    this.sse = sse;
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.rewrite = sse ? prepared.createStreamRewrite() : undefined;
  }

  drain(final = false) {
    if (this.sse) {
      let frame;
      while ((frame = nextSseBlock(this.buffer))) {
        if (Buffer.byteLength(frame.block) > MAX_RESPONSE_BYTES) throw new Error('model compatibility response buffer exceeded');
        this.buffer = frame.rest;
        for (const block of this.rewrite(frame.block)) this.push(block + frame.delimiter);
      }
      if (final && this.buffer) {
        if (Buffer.byteLength(this.buffer) > MAX_RESPONSE_BYTES) throw new Error('model compatibility response buffer exceeded');
        for (const block of this.rewrite(this.buffer)) this.push(block + '\n\n');
        this.buffer = '';
      }
    } else if (final) {
      if (Buffer.byteLength(this.buffer) > MAX_RESPONSE_BYTES) throw new Error('model compatibility response buffer exceeded');
      this.push(this.prepared.restoreJson(this.buffer));
      this.buffer = '';
    }
    if (Buffer.byteLength(this.buffer) > MAX_RESPONSE_BYTES) throw new Error('model compatibility response buffer exceeded');
  }

  _transform(chunk, _encoding, callback) {
    try {
      this.buffer += this.decoder.write(chunk);
      this.drain();
      callback();
    } catch (error) {
      callback(error);
    }
  }

  _flush(callback) {
    try {
      this.buffer += this.decoder.end();
      this.drain(true);
      callback();
    } catch (error) {
      callback(error);
    }
  }

  _destroy(error, callback) {
    this.buffer = '';
    this.rewrite?.dispose?.();
    callback(error);
  }
}

export function createResponsesCompatibilityAdapter(policy = {}) {
  const pending = new Map();
  return {
    adaptRequest(body, requestId, overrides = {}) {
      pending.delete(requestId);
      const now = Date.now();
      for (const [id, entry] of pending) if (now - entry.at >= 15 * 60_000) pending.delete(id);
      if (!pending.has(requestId) && pending.size >= 256) throw new Error('too many in-flight compatibility requests');
      const prepared = prepareResponsesCompatibility(body, { ...policy, ...overrides });
      if (prepared.needsResponseTransform) pending.set(requestId, { prepared, at: now });
      return prepared.body === body ? null : prepared.body;
    },
    releaseResponse(requestId) {
      pending.delete(requestId);
    },
    createResponseTransform(requestId, response) {
      const entry = pending.get(requestId);
      pending.delete(requestId);
      if (!entry) return null;
      const encoding = (response.contentEncoding ?? '').trim().toLowerCase();
      if (encoding && encoding !== 'identity') throw new Error('compressed compatibility response cannot be rewritten');
      const type = (response.contentType ?? '').toLowerCase();
      const sse = type.startsWith('text/event-stream');
      if (!sse && !type.includes('application/json')) throw new Error('unsupported compatibility response content type');
      return new CompatibilityResponseTransform(entry.prepared, sse);
    },
  };
}
