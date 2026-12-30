const crypto = require('crypto');

// Keep existing relay message types. New phones advertise payloadChunks: 1.
const CHUNK_CHARACTERS = 32 * 1024;
function payloadFrames(message) {
  const json = JSON.stringify(message.payload ?? null);
  if (Buffer.byteLength(json) <= 384 * 1024) return [message];
  const transferId = crypto.randomUUID();
  const count = Math.ceil(json.length / CHUNK_CHARACTERS);
  return Array.from({ length: count }, (_, index) => ({ ...message, payload: {
    chunked: 1, transferId, index, count, text: json.slice(index * CHUNK_CHARACTERS, (index + 1) * CHUNK_CHARACTERS),
  } }));
}

/** Serialize chunks and subsequent events; retry transport backpressure without dropping parts. */
class PayloadSender {
  constructor(send, authorize) { this.send = send; this.authorize = authorize; this.queues = new Map(); this.closed = false; this.generation = 0; }
  enqueue(device, message) {
    const previous = this.queues.get(device);
    const generation = this.generation;
    const frames = payloadFrames(message);
    if (!previous && frames.length === 1 && this.send(device, message)) return true;
    const pending = (previous || Promise.resolve()).then(async () => {
      for (const frame of frames) {
        const deadline = Date.now() + 20000;
        while (true) {
          if (this.closed || generation !== this.generation) return;
          this.authorize(device);
          if (this.send(device, frame)) break;
          if (Date.now() >= deadline) throw new Error('Message transport unavailable');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        // Let the socket drain between chunks, preserving logical event order.
        await new Promise(resolve => setImmediate(resolve));
      }
    });
    this.queues.set(device, pending);
    pending.catch(() => {}).finally(() => { if (this.queues.get(device) === pending) this.queues.delete(device); });
    return true;
  }
  async drain(device) { await this.queues.get(device); }
  cancel() { this.generation++; }
  close() { this.closed = true; }
}

module.exports = { payloadFrames, PayloadSender };
