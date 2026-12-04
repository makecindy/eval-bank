/**
 * Reference solution from makecindy/cindy (Apache-2.0), PR #15565 (04b6fd217d88):
 * packages/maker-core/src/agents/acp/line-transport.ts
 */

export const ACP_DEFAULT_MAX_LINE_CHARS = 32 * 1024 * 1024;

export class AcpLineTooLongError extends Error {
  constructor(limit) {
    super(`ACP message exceeded ${limit} characters`);
    this.name = 'AcpLineTooLongError';
    this.limit = limit;
  }
}

export class AcpLineDecoder {
  #buffer = '';
  #pendingParts = [];
  #pendingChars = 0;
  #decoder = new TextDecoder('utf-8');
  #onLine;
  #maxLineChars;

  constructor(onLine, maxLineChars = ACP_DEFAULT_MAX_LINE_CHARS) {
    this.#onLine = onLine;
    this.#maxLineChars = maxLineChars;
  }

  push(chunk) {
    const text = typeof chunk === 'string' ? chunk : this.#decoder.decode(chunk, { stream: true });
    if (!text.includes('\n') && this.#buffer.length + this.#pendingChars + text.length <= this.#maxLineChars) {
      if (text.length > 0) {
        this.#pendingParts.push(text);
        this.#pendingChars += text.length;
      }
      return;
    }
    this.#buffer = this.#takePending(text);
    let newline = this.#buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      this.#emit(line);
      newline = this.#buffer.indexOf('\n');
    }
    if (this.#buffer.length > this.#maxLineChars) {
      this.#buffer = '';
      throw new AcpLineTooLongError(this.#maxLineChars);
    }
  }

  flush() {
    const rest = this.#takePending(this.#decoder.decode());
    this.#buffer = '';
    this.#emit(rest);
  }

  #takePending(text) {
    if (this.#pendingParts.length === 0) return this.#buffer + text;
    const joined = `${this.#buffer}${this.#pendingParts.join('')}${text}`;
    this.#pendingParts = [];
    this.#pendingChars = 0;
    return joined;
  }

  #emit(raw) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim().length > 0) this.#onLine(line);
  }
}
