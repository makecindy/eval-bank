/**
 * Anthropic Messages request -> OpenAI Responses request translator.
 */
function systemToInstructions(system) {
  if (system == null) return undefined;
  if (typeof system === 'string') return system || undefined;
  if (Array.isArray(system)) {
    const joined = system
      .map((b) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join('\n\n');
    return joined || undefined;
  }
  return undefined;
}

function imageToDataUrl(block) {
  const src = block && typeof block === 'object' ? block.source : null;
  if (!src || typeof src !== 'object') return null;
  if (src.type === 'url' && typeof src.url === 'string' && src.url) return src.url;
  if (src.type === 'base64' && typeof src.data === 'string' && src.data) {
    const mt = typeof src.media_type === 'string' && src.media_type ? src.media_type : 'image/png';
    return `data:${mt};base64,${src.data}`;
  }
  return null;
}

function toolResultToOutput(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content.map((b) => {
      if (b && typeof b === 'object') {
        if (b.type === 'text' && typeof b.text === 'string') {
          return { type: 'input_text', text: b.text };
        }
        if (b.type === 'image') {
          const url = imageToDataUrl(b);
          return url
            ? { type: 'input_image', image_url: url }
            : { type: 'input_text', text: '[image omitted: missing or unsupported image source]' };
        }
        return { type: 'input_text', text: JSON.stringify(b) };
      }
      return { type: 'input_text', text: String(b) };
    });
    if (parts.some((p) => p.type === 'input_image')) return parts;
    return parts.map((p) => (p.type === 'input_text' ? p.text : '')).join('\n');
  }
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

function splitReasoningBlob(blob) {
  if (blob.startsWith('#id=')) {
    const end = blob.indexOf('#', 4);
    if (end > 4) {
      return { id: blob.slice(4, end), encrypted: blob.slice(end + 1) };
    }
  }
  return { encrypted: blob };
}

function messageToInputItems(msg, reasoning) {
  const items = [];
  const role = msg.role === 'system' ? 'developer' : msg.role;
  const isAssistant = role === 'assistant';

  if (typeof msg.content === 'string') {
    if (msg.content.length === 0) return items;
    items.push({
      type: 'message',
      role,
      content: [{ type: isAssistant ? 'output_text' : 'input_text', text: msg.content }],
    });
    return items;
  }

  let pending = [];
  const flush = () => {
    if (pending.length === 0) return;
    items.push({ type: 'message', role, content: pending });
    pending = [];
  };

  for (const block of msg.content ?? []) {
    if (!block || typeof block !== 'object') continue;
    switch (block.type) {
      case 'text': {
        const text = typeof block.text === 'string' ? block.text : '';
        pending.push(isAssistant ? { type: 'output_text', text } : { type: 'input_text', text });
        break;
      }
      case 'image': {
        const url = imageToDataUrl(block);
        if (url) pending.push({ type: 'input_image', image_url: url });
        break;
      }
      case 'tool_use': {
        flush();
        items.push({
          type: 'function_call',
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
          call_id: block.id,
        });
        break;
      }
      case 'tool_result': {
        flush();
        items.push({
          type: 'function_call_output',
          call_id: block.tool_use_id,
          output: toolResultToOutput(block.content),
        });
        break;
      }
      case 'thinking': {
        flush();
        if (reasoning.dropAll) break;
        if (typeof block.signature !== 'string' || !block.signature) break;
        if (!reasoning.providerPrefix || !block.signature.startsWith(reasoning.providerPrefix)) break;
        const blob = splitReasoningBlob(block.signature.slice(reasoning.providerPrefix.length));
        items.push({
          type: 'reasoning',
          ...(blob.id ? { id: blob.id } : {}),
          summary: block.thinking ? [{ type: 'summary_text', text: block.thinking }] : [],
          encrypted_content: blob.encrypted,
        });
        break;
      }
      case 'redacted_thinking': {
        flush();
        if (reasoning.dropAll) break;
        if (typeof block.data !== 'string' || !block.data) break;
        if (!reasoning.providerPrefix || !block.data.startsWith(reasoning.providerPrefix)) break;
        const blob = splitReasoningBlob(block.data.slice(reasoning.providerPrefix.length));
        items.push({
          type: 'reasoning',
          ...(blob.id ? { id: blob.id } : {}),
          summary: [],
          encrypted_content: blob.encrypted,
        });
        break;
      }
      default:
        break;
    }
  }

  flush();
  return items;
}

export function translateAnthropicRequest(req, opts = {}) {
  const out = {
    model: opts.model ?? req.model,
    store: false,
    include: ['reasoning.encrypted_content'],
    input: [],
  };

  if (typeof req.max_tokens === 'number') {
    out.max_output_tokens = req.max_tokens;
  }

  const instructions = systemToInstructions(req.system);
  if (instructions !== undefined) {
    out.instructions = instructions;
  }

  const reasoning = {
    providerPrefix: typeof opts.providerPrefix === 'string' ? opts.providerPrefix : '',
    dropAll: Boolean(opts.dropReasoning),
  };

  for (const msg of req.messages ?? []) {
    out.input.push(...messageToInputItems(msg, reasoning));
  }

  if (Array.isArray(req.tools) && req.tools.length > 0) {
    out.tools = req.tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    }));
  }

  if (req.tool_choice && typeof req.tool_choice === 'object') {
    switch (req.tool_choice.type) {
      case 'auto':
        out.tool_choice = 'auto';
        break;
      case 'any':
        out.tool_choice = 'required';
        break;
      case 'none':
        out.tool_choice = 'none';
        break;
      case 'tool':
        out.tool_choice = { type: 'function', name: req.tool_choice.name };
        break;
      default:
        break;
    }
  }

  return out;
}
