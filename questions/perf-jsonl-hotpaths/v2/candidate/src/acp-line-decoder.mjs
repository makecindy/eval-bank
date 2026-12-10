/**
 * Extracted verbatim from makecindy/cindy (Apache-2.0), baseline before PR #15565:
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
  #decoder = new TextDecoder('utf-8');
  #onLine;
  #maxLineChars;

  constructor(onLine, maxLineChars = ACP_DEFAULT_MAX_LINE_CHARS) {
    this.#onLine = onLine;
    this.#maxLineChars = maxLineChars;
  }

  push(chunk) {
    this.#buffer += typeof chunk === 'string' ? chunk : this.#decoder.decode(chunk, { stream: true });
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
    this.#buffer += this.#decoder.decode();
    const rest = this.#buffer;
    this.#buffer = '';
    this.#emit(rest);
  }

  #emit(raw) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim().length > 0) this.#onLine(line);
  }
}
