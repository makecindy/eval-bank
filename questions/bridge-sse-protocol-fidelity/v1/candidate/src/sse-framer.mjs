/**
 * Starter naive SSE framer: splits chunks directly on `\n\n` after toString('utf8').
 * Works for simple complete LF-delimited JSON SSE frames, but breaks on split multibyte
 * UTF-8 sequences, CRLF / bare-CR endings, multi-line data:, comments, [DONE], malformed
 * JSON frames, and EOF without trailing blank line.
 */
export class SseFramer {
  constructor() {
    this.buffer = '';
  }

  feed(chunk) {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    this.buffer += text;
    const out = [];
    const parts = this.buffer.split('\n\n');
    this.buffer = parts.pop() ?? '';

    for (const block of parts) {
      if (!block.trim()) continue;
      let event = null;
      let data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) {
          event = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          data = line.slice(5).trim();
        }
      }
      if (!data) continue;
      const json = JSON.parse(data);
      out.push({ event, data, json, parseError: false });
    }
    return out;
  }

  flush() {
    return [];
  }
}
