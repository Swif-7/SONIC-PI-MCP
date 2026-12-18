import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import {
  decodeOscPacket,
  encodeOscMessage,
  oscFloat,
  oscInt,
  oscString,
} from '../osc.js';

/**
 * Official Sonic Pi v4.x headless daemon driver.
 * Implements the exact documented daemon.rb handshake & Zombie Kill Switch keep-alive
 * protocol used by Sonic Pi's own app/server/ruby/bin/repl.rb.
 *
 * Stdout handshake format from daemon.rb:
 *   <daemon> <gui-listen-to-spider> <gui-send-to-spider> <scsynth> <osc-cues> <tau> <phx> <token>
 */
export class SonicPiDaemonDriver {
  constructor(config) {
    this.config = config;
    this.child = null;
    this.ports = null;
    this.token = null;
    this.udpListener = null;
    this.udpSender = null;
    this.keepAliveTimer = null;
    this.ready = false;
    this.starting = null;
    this.logs = [];
    this.errors = [];
    this.seq = 0;
    this.scsynthInfo = null;
    this.versionInfo = null;
    this.startedAt = null;
    this._ackResolvers = [];
    this._versionResolvers = [];
  }

  isRunning() {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null && this.ready);
  }

  _recordEvent(type, details) {
    this.seq += 1;
    const entry = {
      seq: this.seq,
      ts: new Date().toISOString(),
      type,
      ...details,
    };
    this.logs.push(entry);
    if (this.logs.length > 200) this.logs.shift();
    if (type === 'error' || type === 'syntax_error') {
      this.errors.push(entry);
      if (this.errors.length > 50) this.errors.shift();
    }
  }

  async start({ noScsynthInputs = this.config.noScsynthInputs, initialVolume = this.config.defaultVolume, bootTimeoutMs = 30000 } = {}) {
    if (this.isRunning()) {
      return this.getStatus();
    }
    if (this.starting) {
      return this.starting;
    }

    this.starting = this._doStart({ noScsynthInputs, initialVolume, bootTimeoutMs });
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  async _doStart({ noScsynthInputs, initialVolume, bootTimeoutMs }) {
    const { rubyPath, daemonScriptPath } = this.config;
    if (!daemonScriptPath || !fs.existsSync(daemonScriptPath)) {
      throw new Error(
        `Sonic Pi daemon.rb not found at "${daemonScriptPath}". Set SONIC_PI_PATH to your Sonic Pi installation folder.`
      );
    }

    const args = [daemonScriptPath];
    if (noScsynthInputs) {
      args.push('--no-scsynth-inputs');
    }

    const child = spawn(rubyPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.startedAt = Date.now();

    let stderrBuf = '';
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.once('exit', (code, signal) => {
      this._recordEvent('daemon_exit', { code, signal });
      this._cleanupResources();
    });

    // Step 1: Wait for the single 8-integer handshake line from daemon.rb stdout
    const handshakeLine = await new Promise((resolve, reject) => {
      let stdoutBuf = '';
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for Sonic Pi daemon handshake after ${bootTimeoutMs}ms`));
      }, bootTimeoutMs);

      const onData = (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        const nl = stdoutBuf.indexOf('\n');
        if (nl !== -1) {
          clearTimeout(timer);
          child.stdout.off('data', onData);
          resolve(stdoutBuf.slice(0, nl).trim());
        }
      };

      child.stdout.on('data', onData);
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(
          new Error(
            `Sonic Pi daemon exited prematurely (code=${code}). stdout="${stdoutBuf.trim()}" stderr="${stderrBuf.trim()}"`
          )
        );
      });
    });

    const parts = handshakeLine.split(/\s+/).map((v) => Number.parseInt(v, 10));
    if (parts.length < 8 || parts.some((n) => !Number.isFinite(n))) {
      await this.stop();
      throw new Error(`Unexpected daemon.rb boot output: "${handshakeLine}"`);
    }

    this.ports = {
      daemon: parts[0],
      guiListenToSpider: parts[1],
      guiSendToSpider: parts[2],
      scsynth: parts[3],
      oscCues: parts[4],
      tau: parts[5],
      tauPhx: parts[6],
    };
    this.token = parts[7];

    // Step 2: Open UDP sender & listener on gui-listen-to-spider
    this.udpSender = dgram.createSocket('udp4');
    this.udpListener = dgram.createSocket('udp4');

    this.udpListener.on('message', (msg) => {
      try {
        const packets = decodeOscPacket(msg);
        for (const pkt of packets) {
          this._handleIncomingOsc(pkt.address, pkt.args);
        }
      } catch {
        // ignore malformed packets
      }
    });

    await new Promise((resolve, reject) => {
      this.udpListener.once('error', reject);
      this.udpListener.bind(this.ports.guiListenToSpider, '127.0.0.1', () => {
        this.udpListener.off('error', reject);
        resolve();
      });
    });

    // Step 3: Start Zombie Kill Switch heartbeat every 3s (daemon.rb timeout > 40s)
    const sendKeepAlive = () => {
      this._sendToDaemon('/daemon/keep-alive', [oscInt(this.token)]).catch(() => {});
    };
    sendKeepAlive();
    this.keepAliveTimer = setInterval(sendKeepAlive, 3000);
    if (this.keepAliveTimer.unref) this.keepAliveTimer.unref();

    // Step 4: Ping Spider until /ack arrives
    await this._waitForSpiderAck(bootTimeoutMs);
    this.ready = true;

    // Optionally set safe initial volume
    if (typeof initialVolume === 'number' && Number.isFinite(initialVolume)) {
      await this.setVolume(initialVolume, { silent: true });
    }

    // Request version metadata asynchronously
    this._sendToSpider('/version', [oscInt(this.token)]).catch(() => {});

    return this.getStatus();
  }

  _waitForSpiderAck(timeoutMs) {
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          clearInterval(pingInterval);
          reject(new Error(`Timed out waiting for Sonic Pi Spider /ack after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      const onAck = () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          clearInterval(pingInterval);
          resolve();
        }
      };
      this._ackResolvers.push(onAck);

      const sendPing = () => {
        this._sendToSpider('/ping', [oscInt(this.token), oscString('sonic-pi-mcp')]).catch(() => {});
      };
      sendPing();
      const pingInterval = setInterval(sendPing, 400);
    });
  }

  _handleIncomingOsc(address, args) {
    switch (address) {
      case '/ack': {
        const resolvers = this._ackResolvers.splice(0);
        for (const fn of resolvers) fn(args);
        break;
      }
      case '/scsynth/info':
        this.scsynthInfo = String(args[0] || '');
        this._recordEvent('scsynth_info', { val: this.scsynthInfo });
        break;
      case '/version':
        this.versionInfo = {
          version: String(args[0] || ''),
          versionNum: args[1],
          platform: String(args[7] || ''),
        };
        for (const fn of this._versionResolvers.splice(0)) fn(this.versionInfo);
        break;
      case '/log/info':
        this._recordEvent('info', { style: args[0], val: String(args[1] || '') });
        break;
      case '/log/multi_message': {
        const jobId = args[0];
        const threadName = args[1];
        const runtime = args[2];
        const pairs = args.slice(4);
        const lines = [];
        for (let i = 0; i < pairs.length; i += 2) {
          lines.push(String(pairs[i + 1] ?? pairs[i] ?? ''));
        }
        this._recordEvent('multi_message', { job_id: jobId, thread_name: threadName, runtime, val: lines });
        break;
      }
      case '/syntax_error':
        this._recordEvent('syntax_error', {
          job_id: args[0],
          val: String(args[1] || ''),
          error_line: String(args[2] || ''),
          line_num: args[3],
        });
        break;
      case '/error':
        this._recordEvent('error', {
          job_id: args[0],
          val: String(args[1] || ''),
          backtrace: String(args[2] || ''),
          line_num: args[3],
        });
        break;
      case '/incoming/osc':
        this._recordEvent('incoming', {
          time: args[0],
          id: args[1],
          address: args[2],
          args: args[3],
        });
        break;
      case '/runs/all-completed':
        this._recordEvent('all_completed', { val: 'All runs completed' });
        break;
      default:
        break;
    }
  }

  _sendUdp(port, address, args) {
    if (!this.udpSender) {
      return Promise.reject(new Error('Sonic Pi daemon UDP sender is not initialized'));
    }
    const buf = encodeOscMessage(address, args);
    return new Promise((resolve, reject) => {
      this.udpSender.send(buf, port, '127.0.0.1', (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  _sendToDaemon(address, args) {
    if (!this.ports) return Promise.reject(new Error('Daemon not started'));
    return this._sendUdp(this.ports.daemon, address, args);
  }

  _sendToSpider(address, args) {
    if (!this.ports) return Promise.reject(new Error('Daemon not started'));
    return this._sendUdp(this.ports.guiSendToSpider, address, args);
  }

  _ensureRunning() {
    if (!this.isRunning()) {
      throw new Error('Sonic Pi headless daemon is not running. Call start_daemon first.');
    }
  }

  async runCode(code, { waitMs = 180 } = {}) {
    this._ensureRunning();
    const seqBefore = this.seq;
    await this._sendToSpider('/run-code', [oscInt(this.token), oscString(code)]);
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(2000, waitMs)));
    }
    const events = this.logs.filter((ev) => ev.seq > seqBefore);
    const errors = events.filter((ev) => ev.type === 'error' || ev.type === 'syntax_error');
    return { ok: errors.length === 0, errors, events: events.slice(-20) };
  }

  async stopAll() {
    this._ensureRunning();
    await this._sendToSpider('/stop-all-jobs', [oscInt(this.token)]);
    return { ok: true, message: 'Sent /stop-all-jobs to Sonic Pi daemon' };
  }

  async saveBuffer(bufferId, code) {
    this._ensureRunning();
    await this._sendToSpider('/save-buffer', [oscInt(this.token), oscString(bufferId), oscString(code)]);
    return { ok: true, buffer_id: bufferId, synced_gui: false };
  }

  async runBuffer(bufferId, { code, waitMs = 180 } = {}) {
    this._ensureRunning();
    const seqBefore = this.seq;
    if (code !== undefined) {
      await this._sendToSpider('/save-and-run-buffer', [
        oscInt(this.token),
        oscString(bufferId),
        oscString(code),
        oscString(bufferId),
      ]);
    } else {
      throw new Error('Code content must be supplied when running a buffer in daemon mode');
    }
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(2000, waitMs)));
    }
    const events = this.logs.filter((ev) => ev.seq > seqBefore);
    const errors = events.filter((ev) => ev.type === 'error' || ev.type === 'syntax_error');
    return { ok: errors.length === 0, buffer_id: bufferId, errors, events: events.slice(-20) };
  }

  async setVolume(volume, { silent = false } = {}) {
    this._ensureRunning();
    const clamped = Math.max(0, Math.min(5, Number(volume)));
    await this._sendToSpider('/mixer-amp', [
      oscInt(this.token),
      oscFloat(clamped),
      oscInt(silent ? 1 : 0),
    ]);
    return { ok: true, volume: clamped };
  }

  async setMixerControl(opts) {
    this._ensureRunning();
    const pairs = Object.entries(opts)
      .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
      .map(([k, v]) => `${k}: ${v}`);
    pairs.push('now: true');
    return this.runCode(`set_mixer_control! ${pairs.join(', ')}`, { waitMs: 120 });
  }

  async resetMixer() {
    this._ensureRunning();
    return this.runCode('reset_mixer!', { waitMs: 120 });
  }

  async setMixerMode({ mono, invertStereo } = {}) {
    this._ensureRunning();
    if (mono !== undefined) {
      await this._sendToSpider(mono ? '/mixer-mono-mode' : '/mixer-stereo-mode', [oscInt(this.token)]);
    }
    if (invertStereo !== undefined) {
      await this._sendToSpider(invertStereo ? '/mixer-invert-stereo' : '/mixer-standard-stereo', [oscInt(this.token)]);
    }
    return { ok: true, mono, invert_stereo: invertStereo };
  }

  async setGlobalTimewarp(time) {
    this._ensureRunning();
    await this._sendToSpider('/set-global-timewarp', [oscInt(this.token), oscFloat(Number(time))]);
    return { ok: true, time: Number(time) };
  }

  async startRecording() {
    this._ensureRunning();
    await this._sendToSpider('/start-recording', [oscInt(this.token)]);
    return { ok: true, recording: true };
  }

  async stopRecording() {
    this._ensureRunning();
    await this._sendToSpider('/stop-recording', [oscInt(this.token)]);
    return { ok: true, recording: false };
  }

  async saveRecording(filePath) {
    this._ensureRunning();
    await this._sendToSpider('/save-recording', [oscInt(this.token), oscString(filePath)]);
    return { ok: true, path: filePath };
  }

  async deleteRecording() {
    this._ensureRunning();
    await this._sendToSpider('/delete-recording', [oscInt(this.token)]);
    return { ok: true, message: 'Recording deleted' };
  }

  async midiControl(action, { silent = false } = {}) {
    this._ensureRunning();
    const map = { start: '/midi-start', stop: '/midi-stop', reset: '/midi-reset' };
    const addr = map[action];
    if (!addr) throw new Error(`Unknown midiControl action: ${action}`);
    await this._sendToSpider(addr, [oscInt(this.token), oscInt(silent ? 1 : 0)]);
    return { ok: true, action };
  }

  getLogs({ limit = 40, errorsOnly = false, clear = false } = {}) {
    const src = errorsOnly ? this.errors : this.logs;
    const items = src.slice(-Math.max(1, Math.min(200, limit)));
    if (clear) {
      if (!errorsOnly) this.logs = [];
      this.errors = [];
    }
    return { ok: true, count: items.length, items };
  }

  getStatus() {
    return {
      ok: this.isRunning(),
      mode: 'daemon',
      running: this.isRunning(),
      pid: this.child ? this.child.pid : null,
      uptime_s: this.startedAt ? Number(((Date.now() - this.startedAt) / 1000).toFixed(2)) : 0,
      ports: this.ports,
      version: this.versionInfo?.version || null,
      scsynth_info: this.scsynthInfo,
      log_counts: { logs: this.logs.length, errors: this.errors.length },
    };
  }

  async stop() {
    if (this.ports && this.token !== null && this.udpSender) {
      try {
        await this._sendToDaemon('/daemon/exit', [oscInt(this.token)]);
      } catch {
        // ignore send errors during exit
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      try {
        this.child.kill();
      } catch {
        // ignore
      }
    }
    this._cleanupResources();
    return { ok: true, message: 'Sonic Pi headless daemon stopped' };
  }

  _cleanupResources() {
    this.ready = false;
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (this.udpListener) {
      try {
        this.udpListener.close();
      } catch {
        // ignore
      }
      this.udpListener = null;
    }
    if (this.udpSender) {
      try {
        this.udpSender.close();
      } catch {
        // ignore
      }
      this.udpSender = null;
    }
    this.child = null;
    this.ports = null;
    this.token = null;
  }
}
