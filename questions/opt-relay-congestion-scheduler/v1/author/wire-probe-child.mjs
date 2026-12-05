import crypto from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const [subDir] = process.argv.slice(2);
const transportMod = await import(pathToFileURL(path.join(subDir, 'transport.mjs')).href);
const { createPeerReceiver } = transportMod;

const receivers = new Map();

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function toHex(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
}

function fromHex(hex) {
  const buf = Buffer.from(hex, 'hex');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  try {
    const req = JSON.parse(line);
    if (req.op === 'init') {
      receivers.clear();
      for (const peerId of req.peers) {
        receivers.set(peerId, createPeerReceiver(peerId, { maxPacketBytes: req.maxPacketBytes }));
      }
      process.stdout.write(JSON.stringify({ ok: true }) + '\n');
    } else if (req.op === 'data') {
      const recv = receivers.get(req.peerId);
      const res = recv.onDataPacket(req.nowMs, fromHex(req.hex));
      const delivered = (res?.delivered ?? []).map((item) => ({
        streamId: item.streamId,
        msgId: item.msgId,
        byteLength: item.payload instanceof Uint8Array ? item.payload.byteLength : -1,
        sha256: item.payload instanceof Uint8Array ? sha256Hex(item.payload) : null,
      }));
      const ackPackets = (res?.ackPackets ?? []).map((p) =>
        p instanceof Uint8Array ? toHex(p) : null,
      );
      process.stdout.write(JSON.stringify({ ok: true, delivered, ackPackets }) + '\n');
    } else if (req.op === 'poll') {
      const recv = receivers.get(req.peerId);
      const res = recv.pollControl(req.nowMs);
      const ackPackets = (res?.ackPackets ?? []).map((p) =>
        p instanceof Uint8Array ? toHex(p) : null,
      );
      const nw = res?.nextWakeMs;
      const nextWakeMs = typeof nw === 'number' && Number.isFinite(nw) ? nw : null;
      process.stdout.write(JSON.stringify({ ok: true, ackPackets, nextWakeMs }) + '\n');
    } else if (req.op === 'quit') {
      process.stdout.write(JSON.stringify({ ok: true }) + '\n');
      process.exit(0);
    } else {
      process.stdout.write(JSON.stringify({ ok: false, error: `unknown op ${req.op}` }) + '\n');
    }
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: err?.message ?? String(err) }) + '\n');
  }
});
