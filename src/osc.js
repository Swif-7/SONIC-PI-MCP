import dgram from 'node:dgram';

/**
 * Explicit OSC typed-argument constructors for disambiguating JS numbers (int32 vs float32),
 * int64, double, binary blobs, and booleans.
 */
export const oscInt = (value) => ({ type: 'i', value: Math.trunc(Number(value)) });
export const oscFloat = (value) => ({ type: 'f', value: Number(value) });
export const oscDouble = (value) => ({ type: 'd', value: Number(value) });
export const oscInt64 = (value) => ({ type: 'h', value: BigInt(value) });
export const oscString = (value) => ({ type: 's', value: String(value) });
export const oscBlob = (value) => ({
  type: 'b',
  value: Buffer.isBuffer(value) ? value : Buffer.from(value),
});
export const oscBool = (value) => ({ type: value ? 'T' : 'F', value: Boolean(value) });

/**
 * Encode a UTF-8 string as an OSC-string: null-terminated and padded with 1-4 zero bytes
 * to a 4-byte boundary (matching Sonic Pi's OscEncode#get_from_or_add_to_string_cache).
 */
export function encodeOscString(str) {
  const bytes = Buffer.from(String(str), 'utf8');
  if (bytes.includes(0)) {
    throw new Error('OSC strings cannot contain embedded NUL bytes');
  }
  const paddedLen = bytes.length + 4 - (bytes.length % 4);
  const out = Buffer.alloc(paddedLen);
  bytes.copy(out, 0);
  return out;
}

/**
 * Read a null-terminated, 4-byte-padded OSC string starting at `offset`.
 */
export function decodeOscString(buf, offset) {
  const nulIndex = buf.indexOf(0, offset);
  if (nulIndex === -1) {
    throw new Error(`Unterminated OSC string at offset ${offset}`);
  }
  const value = buf.toString('utf8', offset, nulIndex);
  const lenWithNul = nulIndex - offset + 1;
  const padding = (4 - (lenWithNul % 4)) % 4;
  const nextOffset = nulIndex + 1 + padding;
  return { value, nextOffset };
}

function normalizeArg(arg) {
  if (arg && typeof arg === 'object' && !Buffer.isBuffer(arg) && !(arg instanceof Uint8Array) && typeof arg.type === 'string') {
    return arg;
  }
  if (typeof arg === 'string') {
    return { type: 's', value: arg };
  }
  if (typeof arg === 'number') {
    if (!Number.isFinite(arg)) {
      throw new Error(`OSC numeric argument must be finite, got: ${arg}`);
    }
    if (Number.isInteger(arg) && arg >= -2147483648 && arg <= 2147483647) {
      return { type: 'i', value: arg };
    }
    return { type: 'f', value: arg };
  }
  if (typeof arg === 'bigint') {
    return { type: 'h', value: arg };
  }
  if (typeof arg === 'boolean') {
    return { type: arg ? 'T' : 'F', value: arg };
  }
  if (arg === null) {
    return { type: 'N', value: null };
  }
  if (Buffer.isBuffer(arg) || arg instanceof Uint8Array) {
    return { type: 'b', value: Buffer.from(arg) };
  }
  throw new Error(`Unsupported OSC argument type: ${typeof arg}`);
}

/**
 * Encode a single OSC 1.0 message into a binary Buffer.
 */
export function encodeOscMessage(address, args = []) {
  if (typeof address !== 'string' || !address.startsWith('/')) {
    throw new Error(`OSC address must be a string starting with '/', got: ${JSON.stringify(address)}`);
  }
  const addressBuf = encodeOscString(address);
  let typeTags = ',';
  const encodedArgs = [];

  for (const rawArg of args) {
    const arg = normalizeArg(rawArg);
    typeTags += arg.type;

    switch (arg.type) {
      case 'i': {
        const b = Buffer.allocUnsafe(4);
        b.writeInt32BE(arg.value, 0);
        encodedArgs.push(b);
        break;
      }
      case 'f': {
        const b = Buffer.allocUnsafe(4);
        b.writeFloatBE(arg.value, 0);
        encodedArgs.push(b);
        break;
      }
      case 'd': {
        const b = Buffer.allocUnsafe(8);
        b.writeDoubleBE(arg.value, 0);
        encodedArgs.push(b);
        break;
      }
      case 'h': {
        const b = Buffer.allocUnsafe(8);
        b.writeBigInt64BE(BigInt(arg.value), 0);
        encodedArgs.push(b);
        break;
      }
      case 's': {
        encodedArgs.push(encodeOscString(arg.value));
        break;
      }
      case 'b': {
        const payload = Buffer.isBuffer(arg.value) ? arg.value : Buffer.from(arg.value);
        const pad = (4 - (payload.length % 4)) % 4;
        const header = Buffer.allocUnsafe(4);
        header.writeInt32BE(payload.length, 0);
        encodedArgs.push(header, payload);
        if (pad > 0) {
          encodedArgs.push(Buffer.alloc(pad));
        }
        break;
      }
      case 'T':
      case 'F':
      case 'N':
      case 'I':
        // Zero-byte payload tags
        break;
      default:
        throw new Error(`Unsupported OSC type tag '${arg.type}'`);
    }
  }

  const tagsBuf = encodeOscString(typeTags);
  return Buffer.concat([addressBuf, tagsBuf, ...encodedArgs]);
}

/**
 * Decode a single OSC 1.0 message Buffer into { address, args, types }.
 */
export function decodeOscMessage(buf) {
  if (!Buffer.isBuffer(buf)) {
    buf = Buffer.from(buf);
  }
  if (buf.length < 4) {
    throw new Error('OSC packet too short');
  }
  const { value: address, nextOffset: afterAddress } = decodeOscString(buf, 0);
  if (afterAddress >= buf.length) {
    return { address, args: [], types: '' };
  }

  // Type tag string starts with ',' (0x2C)
  if (buf[afterAddress] !== 0x2c) {
    return { address, args: [], types: '' };
  }

  const { value: tagStr, nextOffset: afterTags } = decodeOscString(buf, afterAddress);
  const types = tagStr.slice(1);
  const args = [];
  let offset = afterTags;

  for (const tag of types) {
    switch (tag) {
      case 'i': {
        if (offset + 4 > buf.length) throw new Error('Truncated OSC int32');
        args.push(buf.readInt32BE(offset));
        offset += 4;
        break;
      }
      case 'f': {
        if (offset + 4 > buf.length) throw new Error('Truncated OSC float32');
        args.push(buf.readFloatBE(offset));
        offset += 4;
        break;
      }
      case 'd': {
        if (offset + 8 > buf.length) throw new Error('Truncated OSC float64');
        args.push(buf.readDoubleBE(offset));
        offset += 8;
        break;
      }
      case 'h': {
        if (offset + 8 > buf.length) throw new Error('Truncated OSC int64');
        args.push(buf.readBigInt64BE(offset));
        offset += 8;
        break;
      }
      case 's': {
        const decoded = decodeOscString(buf, offset);
        args.push(decoded.value);
        offset = decoded.nextOffset;
        break;
      }
      case 'b': {
        if (offset + 4 > buf.length) throw new Error('Truncated OSC blob length');
        const len = buf.readInt32BE(offset);
        offset += 4;
        if (len < 0 || offset + len > buf.length) throw new Error('Truncated OSC blob payload');
        args.push(Buffer.from(buf.subarray(offset, offset + len)));
        offset += len;
        offset += (4 - (len % 4)) % 4;
        break;
      }
      case 'T':
        args.push(true);
        break;
      case 'F':
        args.push(false);
        break;
      case 'N':
        args.push(null);
        break;
      case 'I':
        args.push(Infinity);
        break;
      default:
        throw new Error(`Unknown OSC type tag '${tag}'`);
    }
  }

  return { address, args, types };
}

/**
 * Decode an OSC packet which may be either a single message or a #bundle containing
 * one or more nested messages/bundles. Returns an array of decoded messages.
 */
export function decodeOscPacket(buf) {
  if (!Buffer.isBuffer(buf)) {
    buf = Buffer.from(buf);
  }
  if (buf.length >= 16 && buf.toString('utf8', 0, 8) === '#bundle\0') {
    const messages = [];
    let offset = 16; // 8 bytes "#bundle\0" + 8 bytes NTP timetag
    while (offset + 4 <= buf.length) {
      const size = buf.readInt32BE(offset);
      offset += 4;
      if (size <= 0 || offset + size > buf.length) {
        break;
      }
      const element = buf.subarray(offset, offset + size);
      messages.push(...decodeOscPacket(element));
      offset += size;
    }
    return messages;
  }
  return [decodeOscMessage(buf)];
}

/**
 * Send a single OSC message over UDP using an ephemeral socket, closing it after send.
 */
export function sendOscUdp(host, port, address, args = []) {
  const packet = encodeOscMessage(address, args);
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', (err) => {
      try {
        socket.close();
      } catch {
        // ignore close errors
      }
      reject(err);
    });
    socket.send(packet, port, host, (err) => {
      const localPort = (() => {
        try {
          return socket.address().port;
        } catch {
          return null;
        }
      })();
      try {
        socket.close();
      } catch {
        // ignore close errors
      }
      if (err) {
        reject(err);
      } else {
        resolve({ bytes: packet.length, localPort, host, port, address });
      }
    });
  });
}
