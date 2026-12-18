import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import test from 'node:test';
import {
  decodeOscMessage,
  decodeOscPacket,
  encodeOscMessage,
  encodeOscString,
  oscBlob,
  oscBool,
  oscDouble,
  oscFloat,
  oscInt,
  oscInt64,
  sendOscUdp,
} from '../src/osc.js';

test('encodeOscString pads strings of length 1..8 to 4-byte boundaries with at least one NUL', () => {
  // "/run" has length 4 -> must add 4 NUL bytes (total 8)
  const exact4 = encodeOscString('/run');
  assert.equal(exact4.length, 8);
  assert.deepEqual(exact4.subarray(4), Buffer.from([0, 0, 0, 0]));

  // "/a" has length 2 -> must add 2 NUL bytes (total 4)
  const len2 = encodeOscString('/a');
  assert.equal(len2.length, 4);
  assert.deepEqual(len2.subarray(2), Buffer.from([0, 0]));

  // UTF-8 multibyte string
  const utf8 = encodeOscString('音乐');
  assert.equal(utf8.length % 4, 0);
  assert.equal(utf8[utf8.length - 1], 0);
});

test('encodeOscMessage and decodeOscMessage roundtrip Sonic Pi /run-code with negative int32 token', () => {
  const token = -1847293012;
  const code = 'use_bpm 120\nplay :c4, amp: 0.4 # 旋律';
  const buf = encodeOscMessage('/run-code', [oscInt(token), code]);
  assert.equal(buf.length % 4, 0);

  const decoded = decodeOscMessage(buf);
  assert.equal(decoded.address, '/run-code');
  assert.equal(decoded.types, 'is');
  assert.deepEqual(decoded.args, [token, code]);
});

test('encodeOscMessage and decodeOscMessage support all OSC 1.0 argument types', () => {
  const payload = Buffer.from([1, 2, 3, 4, 5]);
  const buf = encodeOscMessage('/test/types', [
    oscInt(42),
    oscFloat(0.5),
    oscDouble(3.141592653589793),
    oscInt64(9007199254740993n),
    'hello',
    oscBlob(payload),
    oscBool(true),
    oscBool(false),
    null,
  ]);

  const decoded = decodeOscMessage(buf);
  assert.equal(decoded.address, '/test/types');
  assert.equal(decoded.types, 'ifdhsbTFN');
  assert.equal(decoded.args[0], 42);
  assert.ok(Math.abs(decoded.args[1] - 0.5) < 1e-6);
  assert.equal(decoded.args[2], 3.141592653589793);
  assert.equal(decoded.args[3], 9007199254740993n);
  assert.equal(decoded.args[4], 'hello');
  assert.deepEqual(decoded.args[5], payload);
  assert.equal(decoded.args[6], true);
  assert.equal(decoded.args[7], false);
  assert.equal(decoded.args[8], null);
});

test('decodeOscPacket decodes OSC #bundle containing multiple messages', () => {
  const m1 = encodeOscMessage('/log/info', [0, 'first']);
  const m2 = encodeOscMessage('/ack', ['ok']);
  const header = Buffer.concat([encodeOscString('#bundle'), Buffer.alloc(8)]);
  const len1 = Buffer.alloc(4);
  len1.writeInt32BE(m1.length, 0);
  const len2 = Buffer.alloc(4);
  len2.writeInt32BE(m2.length, 0);

  const bundle = Buffer.concat([header, len1, m1, len2, m2]);
  const messages = decodeOscPacket(bundle);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].address, '/log/info');
  assert.deepEqual(messages[0].args, [0, 'first']);
  assert.equal(messages[1].address, '/ack');
  assert.deepEqual(messages[1].args, ['ok']);
});

test('sendOscUdp delivers a real UDP OSC packet over loopback', async () => {
  const server = dgram.createSocket('udp4');
  const received = new Promise((resolve) => {
    server.once('message', (msg) => resolve(decodeOscMessage(msg)));
  });

  await new Promise((resolve) => server.bind(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const info = await sendOscUdp('127.0.0.1', port, '/mcp/cue', [120, 0.75, 'kick']);
    assert.equal(info.port, port);
    const decoded = await received;
    assert.equal(decoded.address, '/mcp/cue');
    assert.equal(decoded.args[0], 120);
    assert.ok(Math.abs(decoded.args[1] - 0.75) < 1e-6);
    assert.equal(decoded.args[2], 'kick');
  } finally {
    server.close();
  }
});
