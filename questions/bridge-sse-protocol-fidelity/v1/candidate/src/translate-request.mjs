/**
 * Starter naive Anthropic Messages -> OpenAI Responses request translator.
 * Handles simple text / tool_use / tool_result messages, but lacks developer-role mapping,
 * strict block-order flushing around tool/reasoning blocks, multimodal tool results, and
 * provider-scoped reasoning provenance filtering / `#id=...#` decoding.
 */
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

  if (typeof req.system === 'string' && req.system) {
    out.instructions = req.system;
  } else if (Array.isArray(req.system)) {
    const joined = req.system.map((b) => (b && typeof b.text === 'string' ? b.text : '')).filter(Boolean).join('\n\n');
    if (joined) out.instructions = joined;
  }

  for (const msg of req.messages ?? []) {
    const role = msg.role;
    const isAssistant = role === 'assistant';
    if (typeof msg.content === 'string') {
      if (msg.content.length > 0) {
        out.input.push({
          type: 'message',
          role,
          content: [{ type: isAssistant ? 'output_text' : 'input_text', text: msg.content }],
        });
      }
      continue;
    }

    const textParts = [];
    for (const block of msg.content ?? []) {
      if (block.type === 'text') {
        textParts.push({ type: isAssistant ? 'output_text' : 'input_text', text: block.text ?? '' });
      } else if (block.type === 'tool_use') {
        out.input.push({
          type: 'function_call',
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
          call_id: block.id,
        });
      } else if (block.type === 'tool_result') {
        out.input.push({
          type: 'function_call_output',
          call_id: block.tool_use_id,
          output: typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''),
        });
      } else if (block.type === 'thinking') {
        // Bug: replays foreign/unsigned thinking without checking providerPrefix or decoding #id=...#
        out.input.push({
          type: 'reasoning',
          summary: block.thinking ? [{ type: 'summary_text', text: block.thinking }] : [],
          encrypted_content: block.signature ?? '',
        });
      }
    }
    if (textParts.length > 0) {
      out.input.push({ type: 'message', role, content: textParts });
    }
  }

  if (Array.isArray(req.tools) && req.tools.length > 0) {
    out.tools = req.tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    }));
  }

  if (req.tool_choice) {
    if (req.tool_choice.type === 'auto') out.tool_choice = 'auto';
    else if (req.tool_choice.type === 'any') out.tool_choice = 'required';
    else if (req.tool_choice.type === 'none') out.tool_choice = 'none';
    else if (req.tool_choice.type === 'tool') out.tool_choice = { type: 'function', name: req.tool_choice.name };
  }

  return out;
}
