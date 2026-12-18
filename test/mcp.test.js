import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSonicPiMcpServer } from '../src/index.js';
import { decodeOscMessage } from '../src/osc.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ENTRY_PATH = path.resolve(__dirname, '..', 'src', 'index.js');

/**
 * Start a mock TCP NDJSON GUI Bridge server to verify full controller + MCP tool dispatch.
 */
async function startMockGuiBridge({ requiredToken = null } = {}) {
  const receivedCommands = [];
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl));
      receivedCommands.push(req);

      if (requiredToken && req.token !== requiredToken) {
        sock.end(`${JSON.stringify({ ok: false, error: 'Unauthorized' })}\n`);
        return;
      }

      let resp;
      switch (req.cmd) {
        case 'ping':
          resp = { ok: true, mode: 'gui-bridge', version: 'v4.6', pid: 12345, uptime_s: 12.3 };
          break;
        case 'status':
          resp = { ok: true, mode: 'gui-bridge', version: 'v4.6', running_jobs: [1], named_threads: ['bass'], recording: false };
          break;
        case 'run_code':
          resp = { ok: true, workspace: req.workspace, errors: [], events: [{ seq: 1, type: 'info', val: 'Starting run 1' }] };
          break;
        case 'stop_all':
          resp = { ok: true, message: 'Stopped all Sonic Pi runs' };
          break;
        case 'save_buffer':
          resp = { ok: true, buffer_id: req.buffer_id, synced_gui: req.sync_gui };
          break;
        case 'run_buffer':
          resp = { ok: true, buffer_id: req.buffer_id, synced_gui: req.sync_gui, errors: [], events: [] };
          break;
        case 'beautify_code':
          resp = { ok: true, code: `  ${req.code.trim()}` };
          break;
        case 'set_volume':
          resp = { ok: true, volume: req.volume };
          break;
        case 'set_mixer_control':
          resp = { ok: true, opts: req.opts };
          break;
        case 'reset_mixer':
          resp = { ok: true, message: 'Main mixer reset to defaults' };
          break;
        case 'set_mixer_mode':
          resp = { ok: true, mono: req.mono, invert_stereo: req.invert_stereo };
          break;
        case 'set_global_timewarp':
          resp = { ok: true, time: req.time };
          break;
        case 'start_recording':
          resp = { ok: true, recording: true };
          break;
        case 'stop_recording':
          resp = { ok: true, recording: false };
          break;
        case 'save_recording':
          resp = { ok: true, path: req.path };
          break;
        case 'delete_recording':
          resp = { ok: true, message: 'Recording deleted' };
          break;
        case 'midi_control':
          resp = { ok: true, action: req.action };
          break;
        case 'get_logs':
          resp = { ok: true, count: 1, items: [{ seq: 1, type: 'info', val: 'Welcome to Sonic Pi' }] };
          break;
        default:
          resp = { ok: false, error: `Unknown cmd ${req.cmd}` };
      }
      sock.end(`${JSON.stringify(resp)}\n`);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    receivedCommands,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('MCP server handles initialize, ping, tools, resources, prompts, GUI bridge, and OSC cues', async () => {
  const mockBridge = await startMockGuiBridge({ requiredToken: 'secret-token' });
  const oscSocket = dgram.createSocket('udp4');
  await new Promise((resolve) => oscSocket.bind(0, '127.0.0.1', resolve));
  const oscPort = oscSocket.address().port;

  try {
    const { server } = createSonicPiMcpServer({
      ...process.env,
      SONIC_PI_MODE: 'auto',
      SONIC_PI_BRIDGE_HOST: '127.0.0.1',
      SONIC_PI_BRIDGE_PORT: String(mockBridge.port),
      SONIC_PI_BRIDGE_TOKEN: 'secret-token',
      SONIC_PI_OSC_HOST: '127.0.0.1',
      SONIC_PI_OSC_CUES_PORT: String(oscPort),
    });

    // 1. Initialize & protocol negotiation
    const initResp = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '0.1' } },
    });
    assert.equal(initResp.result.protocolVersion, '2025-03-26');
    assert.equal(initResp.result.serverInfo.name, 'sonic-pi-mcp');

    // Notification must produce null (no response)
    const notifResp = await server.handleMessage({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    assert.equal(notifResp, null);

    // 2. Ping
    const pingResp = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.deepEqual(pingResp.result, {});

    // 3. Tools list
    const toolsResp = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    assert.equal(toolsResp.result.tools.length, 25);

    // 4. Resources list & read
    const resList = await server.handleMessage({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
    assert.equal(resList.result.resources.length, 7);
    const bridgeScriptRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/read',
      params: { uri: 'sonicpi://bridge/script' },
    });
    assert.ok(bridgeScriptRes.result.contents[0].text.includes('TCPServer.new'));

    // 5. Prompts list & get
    const promptsList = await server.handleMessage({ jsonrpc: '2.0', id: 6, method: 'prompts/list' });
    assert.equal(promptsList.result.prompts.length, 4);
    const promptGet = await server.handleMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'prompts/get',
      params: { name: 'compose_track', arguments: { genre: 'synthwave', bpm: '110' } },
    });
    assert.ok(promptGet.result.messages[0].content.text.includes('synthwave'));

    // 6. get_status detects active mock GUI bridge
    const statusCall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'get_status', arguments: {} },
    });
    assert.equal(statusCall.result.isError, false);
    const statusJson = JSON.parse(statusCall.result.content[0].text);
    assert.equal(statusJson.activeBackend, 'gui-bridge');
    assert.equal(statusJson.guiBridge.available, true);

    // 7. run_code, play_note, play_sample, write_buffer, run_buffer, mixer, recording, stop_all
    const runCall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: 'play :c4, amp: 0.3' } },
    });
    assert.equal(runCall.result.isError, false);
    assert.equal(JSON.parse(runCall.result.content[0].text).backend, 'gui-bridge');

    const playNoteCall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'play_note',
        arguments: { note: [':c4', ':e4', ':g4'], chord: true, synth: ':prophet', fx: ':reverb', amp: 0.4 },
      },
    });
    assert.equal(playNoteCall.result.isError, false);
    const playNoteData = JSON.parse(playNoteCall.result.content[0].text);
    assert.ok(playNoteData.generatedCode.includes('play_chord [:c4, :e4, :g4]'));
    assert.ok(playNoteData.generatedCode.includes('with_fx :reverb'));

    const playSampleCall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'play_sample', arguments: { sample: ':bd_haus', amp: 0.5, lpf: 90 } },
    });
    assert.equal(playSampleCall.result.isError, false);
    assert.ok(JSON.parse(playSampleCall.result.content[0].text).generatedCode.includes('sample :bd_haus'));

    const writeBufCall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'write_buffer', arguments: { buffer: 0, code: 'play 60' } },
    });
    assert.equal(JSON.parse(writeBufCall.result.content[0].text).id, 'workspace_zero');

    const mixerCall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'set_mixer_control', arguments: { lpf: 80, lpf_slide: 4 } },
    });
    assert.equal(mixerCall.result.isError, false);

    const volCall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'set_volume', arguments: { volume: 0.5 } },
    });
    assert.equal(JSON.parse(volCall.result.content[0].text).volume, 0.5);

    const stopCall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'stop_all', arguments: {} },
    });
    assert.equal(stopCall.result.isError, false);

    // 8. send_osc_cue delivers real UDP OSC packet
    const oscReceived = new Promise((resolve) => {
      oscSocket.once('message', (msg) => resolve(decodeOscMessage(msg)));
    });
    const oscCall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: { name: 'send_osc_cue', arguments: { address: '/mcp/filter', args: [85, 0.4, 'warm'] } },
    });
    assert.equal(oscCall.result.isError, false);
    const decodedOsc = await oscReceived;
    assert.equal(decodedOsc.address, '/mcp/filter');
    assert.equal(decodedOsc.args[0], 85);
    assert.equal(decodedOsc.args[2], 'warm');

    // 9. Unknown tool returns JSON-RPC -32602 error
    const unknownTool = await server.handleMessage({
      jsonrpc: '2.0',
      id: 17,
      method: 'tools/call',
      params: { name: 'does_not_exist', arguments: {} },
    });
    assert.equal(unknownTool.error.code, -32602);
  } finally {
    await mockBridge.close();
    oscSocket.close();
  }
});

test('MCP server runs cleanly as a child stdio process with strict JSON-RPC stdout framing', async () => {
  const child = spawn(process.execPath, [ENTRY_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      SONIC_PI_MODE: 'osc-cue',
    },
  });

  const rl = readline.createInterface({ input: child.stdout });
  const responses = [];
  let waitResolver = null;

  rl.on('line', (line) => {
    const parsed = JSON.parse(line); // Must strictly be valid JSON (no stdout pollution!)
    if (waitResolver) {
      const fn = waitResolver;
      waitResolver = null;
      fn(parsed);
    } else {
      responses.push(parsed);
    }
  });

  const nextResponse = () =>
    responses.length > 0
      ? Promise.resolve(responses.shift())
      : new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('Timeout waiting for MCP stdio response')), 5000);
          waitResolver = (val) => {
            clearTimeout(t);
            resolve(val);
          };
        });

  try {
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`
    );
    const r1 = await nextResponse();
    assert.equal(r1.id, 1);
    assert.equal(r1.result.protocolVersion, '2025-06-18');

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    const r2 = await nextResponse();
    assert.equal(r2.id, 2);
    assert.equal(r2.result.tools.length, 25);

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_catalog', arguments: { category: 'chords', query: 'maj7', limit: 5 } } })}\n`);
    const r3 = await nextResponse();
    assert.equal(r3.id, 3);
    assert.equal(r3.result.isError, false);
  } finally {
    child.stdin.end();
    rl.close();
    await new Promise((resolve) => child.once('exit', resolve));
  }
});
