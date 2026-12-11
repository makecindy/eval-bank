/**
 * WHATWG-compliant incremental UTF-8 SSE byte-stream framer.
 */
export class SseFramer {
  constructor() {
    this._decoder = new TextDecoder('utf-8', { fatal: false });
    this._lineBuf = '';
    this._skipNextLf = false;
    this._eventName = null;
    this._dataLines = [];
    this._hasData = false;
  }

  feed(chunk) {
    let text;
    if (typeof chunk === 'string') {
      text = chunk;
    } else if (chunk instanceof Uint8Array) {
      text = this._decoder.decode(chunk, { stream: true });
    } else if (chunk) {
      text = this._decoder.decode(new Uint8Array(chunk), { stream: true });
    } else {
      return [];
    }
    return this._ingestText(text);
  }

  flush() {
    const out = [];
    const tail = this._decoder.decode();
    if (tail) out.push(...this._ingestText(tail));
    if (this._lineBuf.length > 0) {
      this._processLine(this._lineBuf, out);
      this._lineBuf = '';
    }
    this._dispatch(out);
    return out;
  }

  _ingestText(text) {
    const out = [];
    let i = 0;
    if (this._skipNextLf) {
      this._skipNextLf = false;
      if (text.length > 0 && text.charCodeAt(0) === 10) {
        i = 1;
      }
    }
    let start = i;
    for (; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code === 10 || code === 13) {
        const line = this._lineBuf + text.slice(start, i);
        this._lineBuf = '';
        this._processLine(line, out);
        if (code === 13) {
          if (i + 1 < text.length) {
            if (text.charCodeAt(i + 1) === 10) i += 1;
          } else {
            this._skipNextLf = true;
          }
        }
        start = i + 1;
      }
    }
    if (start < text.length) {
      this._lineBuf += text.slice(start);
    }
    return out;
  }

  _processLine(line, out) {
    if (line.length === 0) {
      this._dispatch(out);
      return;
    }
    if (line.charCodeAt(0) === 58) {
      // ':' comment / heartbeat line
      return;
    }
    const colon = line.indexOf(':');
    let field;
    let value;
    if (colon === -1) {
      field = line;
      value = '';
    } else {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.length > 0 && value.charCodeAt(0) === 32) {
        value = value.slice(1);
      }
    }
    if (field === 'event') {
      this._eventName = value;
    } else if (field === 'data') {
      this._dataLines.push(value);
      this._hasData = true;
    }
  }

  _dispatch(out) {
    const hadData = this._hasData;
    const event = this._eventName;
    const data = this._dataLines.join('\n');
    this._eventName = null;
    this._dataLines = [];
    this._hasData = false;

    if (!hadData) return;
    if (data === '[DONE]') return;

    let json = null;
    let parseError = false;
    try {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        json = parsed;
      } else {
        parseError = true;
      }
    } catch {
      parseError = true;
    }
    out.push({ event, data, json, parseError });
  }
}
