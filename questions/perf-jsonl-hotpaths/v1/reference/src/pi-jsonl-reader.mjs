/**
 * Reference solution from makecindy/cindy (Apache-2.0), PR #15565 (04b6fd217d88):
 * packages/maker-core/src/agents/pi/transport.ts
 */
import { StringDecoder } from 'node:string_decoder';

export const MAX_JSONL_BUFFER_CHARS = 16 * 1024 * 1024;

export function attachJsonlReader(
  stream,
  onLine,
  onOversizedFrame,
  maxBufferChars = MAX_JSONL_BUFFER_CHARS,
) {
  let decoder = new StringDecoder('utf8');
  let buffer = '';
  let pendingParts = [];
  let pendingChars = 0;
  let skippingOversizedLine = false;

  const takePending = (text) => {
    if (pendingParts.length === 0) return buffer + text;
    const joined = `${buffer}${pendingParts.join('')}${text}`;
    pendingParts = [];
    pendingChars = 0;
    return joined;
  };

  const resetDecoder = () => {
    decoder = new StringDecoder('utf8');
  };

  const dropThroughNewline = () => {
    const newlineIndex = buffer.indexOf('\n');
    if (newlineIndex === -1) {
      buffer = '';
      resetDecoder();
      return false;
    }
    buffer = buffer.slice(newlineIndex + 1);
    skippingOversizedLine = false;
    return true;
  };

  const emitCompleteLines = () => {
    while (true) {
      if (skippingOversizedLine) {
        if (!dropThroughNewline()) return;
        continue;
      }
      const newlineIndex = buffer.indexOf('\n');
      if (newlineIndex === -1) {
        if (buffer.length > maxBufferChars) {
          skippingOversizedLine = true;
          onOversizedFrame?.();
          dropThroughNewline();
        }
        return;
      }
      if (newlineIndex > maxBufferChars) {
        onOversizedFrame?.();
        buffer = buffer.slice(newlineIndex + 1);
        continue;
      }
      let line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      onLine(line);
    }
  };

  stream.on('data', (chunk) => {
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (
      !skippingOversizedLine &&
      !text.includes('\n') &&
      buffer.length + pendingChars + text.length <= maxBufferChars
    ) {
      if (text.length > 0) {
        pendingParts.push(text);
        pendingChars += text.length;
      }
      return;
    }
    buffer = takePending(text);
    emitCompleteLines();
  });

  stream.on('end', () => {
    buffer = takePending(decoder.end());
    emitCompleteLines();
    if (!skippingOversizedLine && buffer.length > 0 && buffer.length <= maxBufferChars) {
      onLine(buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer);
    }
  });

  stream.on('error', () => {
    /* Handled by upper transport layer. */
  });
}
