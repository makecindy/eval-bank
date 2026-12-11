/**
 * Partial control translator: fixes model pinning, serviceTier usage propagation, and
 * premature EOF error termination (4/12 items pass overall), but intentionally omits
 * single-open-block deferral, lazy whitespace buffering, typeless error frames, duplicate
 * added + args tail backfill, reasoning signatures/redacted fallback, and pushJson parity.
 */
import { mapUsage } from './usage.mjs';

export class SseTranslator {
  constructor(model = '', serviceTier = undefined, reasoningNamespace = undefined) {
    this.model = typeof model === 'string' ? model : '';
    this.modelPinned = this.model.length > 0;
    this.serviceTier = serviceTier;
    this.reasoningNamespace = reasoningNamespace;
    this.messageStarted = false;
    this.finished = false;
    this.nextBlockIndex = 0;
    this.hasToolUse = false;
    this.blocks = new Map();
  }

  push(ev) {
    if (this.finished || !ev || typeof ev !== 'object') return [];
    const out = [];
    const type = typeof ev.type === 'string' ? ev.type : '';

    if (type === 'response.created' || type === 'response.in_progress') {
      this._ensureStart(ev, out);
    } else if (type === 'response.output_item.added') {
      this._ensureStart(ev, out);
      const outputIndex = typeof ev.output_index === 'number' ? ev.output_index : this.blocks.size;
      const item = ev.item || {};
      const blockIndex = this.nextBlockIndex++;
      if (item.type === 'message') {
        this.blocks.set(outputIndex, { blockIndex, kind: 'message', opened: true });
        out.push({
          event: 'content_block_start',
          data: { type: 'content_block_start', index: blockIndex, content_block: { type: 'text', text: '' } },
        });
      } else if (item.type === 'function_call') {
        this.hasToolUse = true;
        this.blocks.set(outputIndex, { blockIndex, kind: 'function_call', opened: true });
        out.push({
          event: 'content_block_start',
          data: {
            type: 'content_block_start',
            index: blockIndex,
            content_block: {
              type: 'tool_use',
              id: item.call_id ?? item.id ?? `call_${blockIndex}`,
              name: item.name ?? '',
              input: {},
            },
          },
        });
      } else if (item.type === 'reasoning') {
        this.blocks.set(outputIndex, { blockIndex, kind: 'thinking', opened: true });
        out.push({
          event: 'content_block_start',
          data: { type: 'content_block_start', index: blockIndex, content_block: { type: 'thinking', thinking: '' } },
        });
      }
    } else if (type === 'response.output_text.delta') {
      const st = this.blocks.get(ev.output_index);
      if (st && st.kind === 'message' && ev.delta) {
        out.push({
          event: 'content_block_delta',
          data: { type: 'content_block_delta', index: st.blockIndex, delta: { type: 'text_delta', text: ev.delta } },
        });
      }
    } else if (type === 'response.reasoning_summary_text.delta') {
      const st = this.blocks.get(ev.output_index);
      if (st && st.kind === 'thinking' && ev.delta) {
        out.push({
          event: 'content_block_delta',
          data: { type: 'content_block_delta', index: st.blockIndex, delta: { type: 'thinking_delta', thinking: ev.delta } },
        });
      }
    } else if (type === 'response.function_call_arguments.delta') {
      const st = this.blocks.get(ev.output_index);
      if (st && st.kind === 'function_call' && ev.delta) {
        out.push({
          event: 'content_block_delta',
          data: { type: 'content_block_delta', index: st.blockIndex, delta: { type: 'input_json_delta', partial_json: ev.delta } },
        });
      }
    } else if (type === 'response.output_item.done') {
      const st = this.blocks.get(ev.output_index);
      if (st && st.opened) {
        out.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: st.blockIndex } });
        st.opened = false;
      }
    } else if (type === 'response.completed' || type === 'response.incomplete') {
      this._ensureStart(ev, out);
      this._closeAll(out);
      const usage = mapUsage(ev.response?.usage);
      out.push({
        event: 'message_delta',
        data: {
          type: 'message_delta',
          delta: { stop_reason: this.hasToolUse ? 'tool_use' : 'end_turn', stop_sequence: null },
          usage: {
            ...usage,
            ...(this.serviceTier !== undefined ? { service_tier: this.serviceTier } : {}),
          },
        },
      });
      out.push({ event: 'message_stop', data: { type: 'message_stop' } });
      this.finished = true;
    } else if (type === 'response.failed' || type === 'error') {
      this._closeAll(out);
      const err = ev.response?.error ?? ev.error ?? {};
      const base = err.message || 'upstream response failed';
      const code = err.code || err.type || '';
      const message = code && !base.includes(code) ? `[${code}] ${base}` : base;
      out.push({ event: 'error', data: { type: 'error', error: { type: 'api_error', message } } });
      this.finished = true;
    }

    return out;
  }

  pushJson(raw) {
    if (!raw || typeof raw !== 'object') return this.fail('invalid response');
    const out = [];
    out.push(...this.push({ type: 'response.created', response: raw }));
    for (let i = 0; i < (raw.output ?? []).length; i += 1) {
      const item = raw.output[i];
      out.push(...this.push({ type: 'response.output_item.added', output_index: i, item }));
      if (item.type === 'message') {
        for (const p of item.content ?? []) {
          if (p.type === 'output_text') out.push(...this.push({ type: 'response.output_text.delta', output_index: i, delta: p.text }));
        }
      }
      out.push(...this.push({ type: 'response.output_item.done', output_index: i, item }));
    }
    out.push(...this.push({ type: 'response.completed', response: raw }));
    return out;
  }

  fail(message) {
    if (this.finished) return [];
    const out = [];
    this._closeAll(out);
    out.push({ event: 'error', data: { type: 'error', error: { type: 'api_error', message } } });
    this.finished = true;
    return out;
  }

  finish() {
    if (this.finished) return [];
    return this.fail('upstream stream ended before response.completed (stream_truncated)');
  }

  _closeAll(out) {
    for (const st of this.blocks.values()) {
      if (st.opened) {
        out.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: st.blockIndex } });
        st.opened = false;
      }
    }
  }

  _ensureStart(ev, out) {
    if (this.messageStarted) return;
    const resp = ev.response || {};
    if (!this.modelPinned && resp.model) this.model = resp.model;
    this.messageStarted = true;
    out.push({
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: resp.id ?? 'msg_inc',
          type: 'message',
          role: 'assistant',
          model: this.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            ...(this.serviceTier !== undefined ? { service_tier: this.serviceTier } : {}),
          },
        },
      },
    });
  }
}
