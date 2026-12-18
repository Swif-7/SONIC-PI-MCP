import fs from 'node:fs';
import path from 'node:path';
import { SonicPiCatalog } from './catalog.js';
import { normalizeBufferId } from './config.js';
import { SonicPiDaemonDriver } from './drivers/daemon.js';
import { GuiBridgeClient } from './drivers/gui-bridge.js';
import { OscCueDriver, SpiderOscDriver } from './drivers/osc-cue.js';

/**
 * Unified Sonic Pi controller supporting:
 *   1. gui-bridge  — Drive an ALREADY-RUNNING Sonic Pi GUI session (live editor sync + audio + logs)
 *   2. daemon      — Official Sonic Pi v4.x headless daemon.rb engine (full bidirectional feedback)
 *   3. spider-osc  — Direct Spider OSC with explicit SONIC_PI_SPIDER_PORT + SONIC_PI_TOKEN
 *   4. osc-cue     — Zero-setup OSC 1.0 cue messages to port 4560 (always available)
 */
export class SonicPiController {
  constructor(config, { bridgeClient, daemonDriver, oscCueDriver, spiderOscDriver, catalog } = {}) {
    this.config = config;
    this.catalog = catalog || new SonicPiCatalog(config);
    this.bridge = bridgeClient || new GuiBridgeClient({
      host: config.bridgeHost,
      port: config.bridgePort,
      token: config.bridgeToken,
    });
    this.daemon = daemonDriver || new SonicPiDaemonDriver(config);
    this.oscCue = oscCueDriver || new OscCueDriver({
      host: config.oscHost,
      port: config.oscCuesPort,
    });
    this.spiderOsc = spiderOscDriver || new SpiderOscDriver({
      host: config.spiderHost,
      port: config.spiderPort,
      token: config.spiderToken,
    });
  }

  getBridgeSetupSnippet() {
    const normalizedPath = this.config.bridgeScriptPath.replace(/\\/g, '/');
    return `run_file "${normalizedPath}"`;
  }

  /**
   * Resolve the active code-execution backend based on SONIC_PI_MODE.
   */
  async resolveExecutionBackend() {
    const mode = this.config.mode;

    if (mode === 'gui-bridge') {
      if (await this.bridge.isAvailable()) {
        return { kind: 'gui-bridge', driver: this.bridge };
      }
      throw this._notConnectedError('gui-bridge');
    }

    if (mode === 'daemon') {
      if (!this.daemon.isRunning()) {
        await this.daemon.start();
      }
      return { kind: 'daemon', driver: this.daemon };
    }

    if (mode === 'spider-osc') {
      if (this.spiderOsc.isConfigured()) {
        return { kind: 'spider-osc', driver: this.spiderOsc };
      }
      throw new Error('SONIC_PI_MODE=spider-osc requires SONIC_PI_SPIDER_PORT and SONIC_PI_TOKEN.');
    }

    if (mode === 'osc-cue') {
      throw new Error(
        'SONIC_PI_MODE=osc-cue only supports send_osc_cue (port 4560). Switch to gui-bridge or daemon mode to run code.'
      );
    }

    // mode === 'auto':
    // 1. Prefer live GUI Bridge if active in the user's open Sonic Pi GUI
    if (await this.bridge.isAvailable(450)) {
      return { kind: 'gui-bridge', driver: this.bridge };
    }
    // 2. Use MCP-managed headless daemon if already started
    if (this.daemon.isRunning()) {
      return { kind: 'daemon', driver: this.daemon };
    }
    // 3. Use explicit Spider OSC credentials if configured
    if (this.spiderOsc.isConfigured()) {
      return { kind: 'spider-osc', driver: this.spiderOsc };
    }

    throw this._notConnectedError('auto');
  }

  _notConnectedError(mode) {
    const snippet = this.getBridgeSetupSnippet();
    return new Error(
      `No active Sonic Pi execution backend detected (mode=${mode}).\n` +
      `Choose one of the following to connect:\n` +
      `  Option 1 (Drive your ALREADY-RUNNING Sonic Pi GUI window):\n` +
      `    Run this single line once in an empty buffer in Sonic Pi GUI:\n` +
      `      ${snippet}\n` +
      `  Option 2 (Start official headless Sonic Pi daemon via MCP):\n` +
      `    Call the start_daemon tool (or set SONIC_PI_MODE=daemon).\n` +
      `  Note: send_osc_cue (UDP 127.0.0.1:${this.config.oscCuesPort}) works immediately with your running Sonic Pi GUI without setup.`
    );
  }

  async getStatus() {
    const bridgeUp = await this.bridge.isAvailable(450);
    const bridgeStatus = bridgeUp ? await this.bridge.status().catch(() => null) : null;
    const daemonRunning = this.daemon.isRunning();
    const daemonStatus = daemonRunning ? this.daemon.getStatus() : null;
    const daemonLogSummary = this.catalog.parseDaemonLogSummary();

    let activeBackend = 'none';
    if (this.config.mode === 'daemon' && daemonRunning) activeBackend = 'daemon';
    else if (bridgeUp) activeBackend = 'gui-bridge';
    else if (daemonRunning) activeBackend = 'daemon';
    else if (this.spiderOsc.isConfigured()) activeBackend = 'spider-osc';
    else activeBackend = 'osc-cue-only';

    return {
      configuredMode: this.config.mode,
      activeBackend,
      installation: {
        sonicPiRoot: this.config.sonicPiRoot,
        installed: Boolean(this.config.sonicPiRoot && fs.existsSync(this.config.sonicPiRoot)),
        rubyPath: this.config.rubyPath,
        daemonScriptExists: Boolean(this.config.daemonScriptPath && fs.existsSync(this.config.daemonScriptPath)),
        sonicPiHome: this.config.sonicPiHome,
      },
      guiBridge: {
        available: bridgeUp,
        endpoint: `${this.config.bridgeHost}:${this.config.bridgePort}`,
        setupCommand: this.getBridgeSetupSnippet(),
        details: bridgeStatus,
      },
      headlessDaemon: {
        running: daemonRunning,
        details: daemonStatus,
      },
      oscCues: {
        endpoint: `${this.config.oscHost}:${this.config.oscCuesPort}`,
        alwaysAvailable: true,
      },
      spiderOsc: {
        configured: this.spiderOsc.isConfigured(),
        endpoint: this.config.spiderPort ? `${this.config.spiderHost}:${this.config.spiderPort}` : null,
      },
      localSessionLog: daemonLogSummary,
    };
  }

  async startDaemon(opts = {}) {
    return this.daemon.start(opts);
  }

  async stopDaemon() {
    return this.daemon.stop();
  }

  async runCode(code, opts = {}) {
    const { kind, driver } = await this.resolveExecutionBackend();
    const res = await driver.runCode(code, opts);
    return { backend: kind, ...res };
  }

  async stopAll() {
    const { kind, driver } = await this.resolveExecutionBackend();
    const res = await driver.stopAll();
    return { backend: kind, ...res };
  }

  listBuffers() {
    return this.catalog.listBuffers();
  }

  readBuffer(bufferInput) {
    return this.catalog.readBuffer(bufferInput);
  }

  async writeBuffer(bufferInput, code, { syncGui = true } = {}) {
    const { index, id } = normalizeBufferId(bufferInput);
    try {
      const { kind, driver } = await this.resolveExecutionBackend();
      const res = await driver.saveBuffer(id, code, { syncGui });
      return { backend: kind, index, id, ...res };
    } catch (err) {
      // Fallback: write workspace file directly if store directory exists
      const filePath = path.join(this.config.storeProjectPath, `${id}.spi`);
      if (fs.existsSync(this.config.storeProjectPath)) {
        fs.writeFileSync(filePath, code, 'utf8');
        return {
          backend: 'filesystem',
          ok: true,
          index,
          id,
          filePath,
          synced_gui: false,
          note: `Saved directly to ${filePath}. (${err.message.split('\n')[0]})`,
        };
      }
      throw err;
    }
  }

  async runBuffer(bufferInput, { code, syncGui = true, waitMs = 180 } = {}) {
    const { index, id } = normalizeBufferId(bufferInput);
    const { kind, driver } = await this.resolveExecutionBackend();

    let resolvedCode = code;
    if (resolvedCode === undefined && kind !== 'gui-bridge') {
      const buf = this.catalog.readBuffer(id);
      if (!buf.exists) {
        throw new Error(`Buffer ${id} (${buf.filePath}) does not exist`);
      }
      resolvedCode = buf.code;
    }

    const res = await driver.runBuffer(id, { code: resolvedCode, syncGui, waitMs });
    return { backend: kind, index, id, ...res };
  }

  async beautifyCode(code) {
    if (await this.bridge.isAvailable(450)) {
      const res = await this.bridge.beautifyCode(code);
      return { backend: 'gui-bridge', ...res };
    }
    return {
      backend: 'builtin-fallback',
      ok: true,
      code: basicRubyIndent(code),
    };
  }

  async sendOscCue(address, args = [], opts = {}) {
    const port = opts.port || (this.daemon.isRunning() && this.daemon.ports?.oscCues) || this.config.oscCuesPort;
    return this.oscCue.sendCue(address, args, { host: opts.host || this.config.oscHost, port });
  }

  async setVolume(volume, opts = {}) {
    const { kind, driver } = await this.resolveExecutionBackend();
    const res = await driver.setVolume(volume, opts);
    return { backend: kind, ...res };
  }

  async setMixerControl(opts) {
    const { kind, driver } = await this.resolveExecutionBackend();
    const res = await driver.setMixerControl(opts);
    return { backend: kind, ...res };
  }

  async resetMixer() {
    const { kind, driver } = await this.resolveExecutionBackend();
    const res = await driver.resetMixer();
    return { backend: kind, ...res };
  }

  async setMixerMode(opts) {
    const { kind, driver } = await this.resolveExecutionBackend();
    const res = await driver.setMixerMode(opts);
    return { backend: kind, ...res };
  }

  async setGlobalTimewarp(time) {
    const { kind, driver } = await this.resolveExecutionBackend();
    const res = await driver.setGlobalTimewarp(time);
    return { backend: kind, ...res };
  }

  async startRecording() {
    const { kind, driver } = await this.resolveExecutionBackend();
    const res = await driver.startRecording();
    return { backend: kind, ...res };
  }

  async stopRecording() {
    const { kind, driver } = await this.resolveExecutionBackend();
    const res = await driver.stopRecording();
    return { backend: kind, ...res };
  }

  async saveRecording(filePath) {
    const { kind, driver } = await this.resolveExecutionBackend();
    const res = await driver.saveRecording(path.resolve(filePath));
    return { backend: kind, ...res };
  }

  async deleteRecording() {
    const { kind, driver } = await this.resolveExecutionBackend();
    const res = await driver.deleteRecording();
    return { backend: kind, ...res };
  }

  async midiControl(action, opts = {}) {
    const { kind, driver } = await this.resolveExecutionBackend();
    const res = await driver.midiControl(action, opts);
    return { backend: kind, ...res };
  }

  async getLogs({ limit = 40, errorsOnly = false, clear = false, includeDiskLog = null } = {}) {
    const result = {};
    if (await this.bridge.isAvailable(450)) {
      result.runtime = { backend: 'gui-bridge', ...(await this.bridge.getLogs({ limit, errorsOnly, clear })) };
    } else if (this.daemon.isRunning()) {
      result.runtime = { backend: 'daemon', ...this.daemon.getLogs({ limit, errorsOnly, clear }) };
    } else {
      result.runtime = { backend: 'none', count: 0, items: [] };
    }

    if (includeDiskLog) {
      result.diskLog = this.catalog.readLogTail(includeDiskLog, limit);
    }
    return result;
  }

  async shutdown() {
    if (this.daemon.isRunning()) {
      await this.daemon.stop();
    }
  }
}

/**
 * Lightweight fallback Ruby block indenter when GUI Bridge is not connected.
 */
export function basicRubyIndent(source) {
  const lines = String(source || '').replace(/\r\n/g, '\n').split('\n');
  let depth = 0;
  const out = [];
  const opener = /\b(do|def|if|unless|case|while|until|begin|class|module)\b(?:\s*\|[^|]*\|)?\s*(#.*)?$/;
  const closer = /^\s*(end|else|elsif|when|rescue|ensure)\b/;
  const reopen = /^\s*(else|elsif|when|rescue|ensure)\b/;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      out.push('');
      continue;
    }
    if (closer.test(trimmed)) {
      depth = Math.max(0, depth - 1);
    }
    out.push(`${'  '.repeat(depth)}${trimmed}`);
    if (reopen.test(trimmed) || (opener.test(trimmed) && !/\bend\s*(#.*)?$/.test(trimmed))) {
      depth += 1;
    }
  }
  return out.join('\n');
}
