const MAX_ENCODE_BYTES = 1024 * 1024;
const MAX_DECODE_BYTES = 4 * 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

export function encodeNativeMessage(msg: unknown): Uint8Array {
  const body = encoder.encode(JSON.stringify(msg));
  if (body.byteLength > MAX_ENCODE_BYTES) {
    throw new Error(`Native message exceeds 1 MiB limit (${body.byteLength} bytes)`);
  }
  const frame = new Uint8Array(4 + body.byteLength);
  new DataView(frame.buffer, frame.byteOffset, 4).setUint32(0, body.byteLength, true);
  frame.set(body, 4);
  return frame;
}

export class NativeFrameReader {
  private buffer: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): unknown[] {
    if (chunk.byteLength === 0) return [];

    if (this.buffer.byteLength === 0) {
      this.buffer = chunk;
    } else {
      const combined = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
      combined.set(this.buffer, 0);
      combined.set(chunk, this.buffer.byteLength);
      this.buffer = combined;
    }

    const messages: unknown[] = [];
    let offset = 0;

    while (this.buffer.byteLength - offset >= 4) {
      const view = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset + offset,
        4,
      );
      const length = view.getUint32(0, true);
      if (length > MAX_DECODE_BYTES) {
        this.buffer = new Uint8Array(0);
        throw new Error(`Invalid native message frame length: ${length}`);
      }
      if (this.buffer.byteLength - offset < 4 + length) {
        break;
      }
      const payload = this.buffer.subarray(offset + 4, offset + 4 + length);
      offset += 4 + length;
      messages.push(JSON.parse(decoder.decode(payload)));
    }

    if (offset > 0) {
      this.buffer =
        offset === this.buffer.byteLength
          ? new Uint8Array(0)
          : this.buffer.slice(offset);
    }

    return messages;
  }
}
