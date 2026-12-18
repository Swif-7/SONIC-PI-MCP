import { oscFloat, oscInt, oscString, sendOscUdp } from '../osc.js';

/**
 * Direct OSC 1.0 cue sender targeting Sonic Pi's incoming OSC Cues port (127.0.0.1:4560).
 * Works immediately against an already-running Sonic Pi GUI with zero extra setup.
 */
export class OscCueDriver {
  constructor({ host = '127.0.0.1', port = 4560 } = {}) {
    this.host = host;
    this.port = port;
  }

  async sendCue(address, args = [], { host = this.host, port = this.port } = {}) {
    const normalizedAddr = address.startsWith('/') ? address : `/${address}`;
    const info = await sendOscUdp(host, port, normalizedAddr, args);
    return {
      ok: true,
      ...info,
      sonicPiCuePattern: `/osc:${host}:*${normalizedAddr}`,
      args,
    };
  }
}

/**
 * Direct Spider Server OSC driver for users who explicitly provide
 * SONIC_PI_SPIDER_PORT and SONIC_PI_TOKEN.
 */
export class SpiderOscDriver {
  constructor({ host = '127.0.0.1', port = null, token = null } = {}) {
    this.host = host;
    this.port = port;
    this.token = token;
  }

  isConfigured() {
    return Number.isInteger(this.port) && this.port > 0 && Number.isInteger(this.token);
  }

  _ensureConfigured() {
    if (!this.isConfigured()) {
      throw new Error('Spider OSC driver requires both SONIC_PI_SPIDER_PORT and SONIC_PI_TOKEN');
    }
  }

  async send(address, extraArgs = []) {
    this._ensureConfigured();
    return sendOscUdp(this.host, this.port, address, [oscInt(this.token), ...extraArgs]);
  }

  async runCode(code) {
    await this.send('/run-code', [oscString(code)]);
    return { ok: true, mode: 'spider-osc' };
  }

  async stopAll() {
    await this.send('/stop-all-jobs');
    return { ok: true, mode: 'spider-osc' };
  }

  async saveBuffer(bufferId, code, { syncGui = true } = {}) {
    await this.send('/save-buffer', [oscString(bufferId), oscString(code)]);
    if (syncGui) {
      // Allow save queue a brief moment before asking Spider to reload buffer into GUI
      await new Promise((r) => setTimeout(r, 80));
      await this.send('/load-buffer', [oscString(bufferId)]);
    }
    return { ok: true, mode: 'spider-osc', buffer_id: bufferId, synced_gui: syncGui };
  }

  async runBuffer(bufferId, { code, syncGui = true } = {}) {
    if (code === undefined) {
      throw new Error('Code content must be supplied when running a buffer via spider-osc');
    }
    await this.send('/save-and-run-buffer', [oscString(bufferId), oscString(code), oscString(bufferId)]);
    if (syncGui) {
      await new Promise((r) => setTimeout(r, 80));
      await this.send('/load-buffer', [oscString(bufferId)]);
    }
    return { ok: true, mode: 'spider-osc', buffer_id: bufferId, synced_gui: syncGui };
  }

  async setVolume(volume, { silent = false } = {}) {
    const clamped = Math.max(0, Math.min(5, Number(volume)));
    await this.send('/mixer-amp', [oscFloat(clamped), oscInt(silent ? 1 : 0)]);
    return { ok: true, volume: clamped };
  }

  async setMixerControl(opts) {
    const pairs = Object.entries(opts)
      .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
      .map(([k, v]) => `${k}: ${v}`);
    pairs.push('now: true');
    return this.runCode(`set_mixer_control! ${pairs.join(', ')}`);
  }

  async resetMixer() {
    return this.runCode('reset_mixer!');
  }

  async setMixerMode({ mono, invertStereo } = {}) {
    if (mono !== undefined) {
      await this.send(mono ? '/mixer-mono-mode' : '/mixer-stereo-mode');
    }
    if (invertStereo !== undefined) {
      await this.send(invertStereo ? '/mixer-invert-stereo' : '/mixer-standard-stereo');
    }
    return { ok: true, mono, invert_stereo: invertStereo };
  }

  async setGlobalTimewarp(time) {
    await this.send('/set-global-timewarp', [oscFloat(Number(time))]);
    return { ok: true, time: Number(time) };
  }

  async startRecording() {
    await this.send('/start-recording');
    return { ok: true, recording: true };
  }

  async stopRecording() {
    await this.send('/stop-recording');
    return { ok: true, recording: false };
  }

  async saveRecording(filePath) {
    await this.send('/save-recording', [oscString(filePath)]);
    return { ok: true, path: filePath };
  }

  async deleteRecording() {
    await this.send('/delete-recording');
    return { ok: true };
  }

  async midiControl(action, { silent = false } = {}) {
    const map = { start: '/midi-start', stop: '/midi-stop', reset: '/midi-reset' };
    const addr = map[action];
    if (!addr) throw new Error(`Unknown midiControl action: ${action}`);
    await this.send(addr, [oscInt(silent ? 1 : 0)]);
    return { ok: true, action };
  }
}
