import net from 'node:net';

/**
 * Localhost TCP NDJSON client for scripts/mcp_gui_bridge.rb running inside Sonic Pi GUI.
 */
export class GuiBridgeClient {
  constructor({ host = '127.0.0.1', port = 4559, token = null, timeoutMs = 4000 } = {}) {
    this.host = host;
    this.port = port;
    this.token = token;
    this.timeoutMs = timeoutMs;
  }

  request(cmd, payload = {}, timeoutMs = this.timeoutMs) {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      let settled = false;
      let buffer = '';

      const finish = (err, data) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          sock.destroy();
        } catch {
          // ignore
        }
        if (err) reject(err);
        else resolve(data);
      };

      const timer = setTimeout(() => {
        finish(new Error(`GUI Bridge request '${cmd}' timed out after ${timeoutMs}ms (${this.host}:${this.port})`));
      }, timeoutMs);

      sock.once('error', (err) => {
        finish(err);
      });

      sock.once('connect', () => {
        const body = { cmd, ...payload };
        if (this.token) body.token = this.token;
        sock.write(`${JSON.stringify(body)}\n`, 'utf8');
      });

      sock.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const nl = buffer.indexOf('\n');
        if (nl !== -1) {
          const line = buffer.slice(0, nl).trim();
          try {
            const parsed = JSON.parse(line);
            finish(null, parsed);
          } catch (err) {
            finish(new Error(`Invalid JSON response from GUI Bridge: ${err.message}`));
          }
        }
      });

      sock.once('end', () => {
        if (!settled) {
          const trimmed = buffer.trim();
          if (trimmed) {
            try {
              finish(null, JSON.parse(trimmed));
            } catch (err) {
              finish(new Error(`Invalid JSON response from GUI Bridge: ${err.message}`));
            }
          } else {
            finish(new Error('GUI Bridge closed connection without a response'));
          }
        }
      });
    });
  }

  async isAvailable(timeoutMs = 500) {
    try {
      const res = await this.request('ping', {}, timeoutMs);
      return Boolean(res && res.ok);
    } catch {
      return false;
    }
  }

  ping() {
    return this.request('ping');
  }

  status() {
    return this.request('status');
  }

  runCode(code, { workspace = 'mcp', waitMs = 180 } = {}) {
    return this.request('run_code', { code, workspace, wait_ms: waitMs }, Math.max(this.timeoutMs, waitMs + 3000));
  }

  stopAll() {
    return this.request('stop_all');
  }

  saveBuffer(bufferId, code, { syncGui = true } = {}) {
    return this.request('save_buffer', { buffer_id: bufferId, code, sync_gui: syncGui });
  }

  runBuffer(bufferId, { code, syncGui = true, waitMs = 180 } = {}) {
    const payload = { buffer_id: bufferId, sync_gui: syncGui, wait_ms: waitMs };
    if (code !== undefined) payload.code = code;
    return this.request('run_buffer', payload, Math.max(this.timeoutMs, waitMs + 3000));
  }

  beautifyCode(code) {
    return this.request('beautify_code', { code });
  }

  setVolume(volume, { silent = false } = {}) {
    return this.request('set_volume', { volume, silent });
  }

  setMixerControl(opts) {
    return this.request('set_mixer_control', { opts });
  }

  resetMixer() {
    return this.request('reset_mixer');
  }

  setMixerMode({ mono, invertStereo } = {}) {
    const payload = {};
    if (mono !== undefined) payload.mono = Boolean(mono);
    if (invertStereo !== undefined) payload.invert_stereo = Boolean(invertStereo);
    return this.request('set_mixer_mode', payload);
  }

  setGlobalTimewarp(time) {
    return this.request('set_global_timewarp', { time });
  }

  startRecording() {
    return this.request('start_recording');
  }

  stopRecording() {
    return this.request('stop_recording');
  }

  saveRecording(filePath) {
    return this.request('save_recording', { path: filePath });
  }

  deleteRecording() {
    return this.request('delete_recording');
  }

  midiControl(action, { silent = false } = {}) {
    return this.request('midi_control', { action, silent });
  }

  getLogs({ limit = 40, errorsOnly = false, clear = false } = {}) {
    return this.request('get_logs', { limit, errors_only: errorsOnly, clear });
  }
}
