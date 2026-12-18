import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const BRIDGE_SCRIPT_PATH = path.join(PROJECT_ROOT, 'scripts', 'mcp_gui_bridge.rb');

export const WORKSPACE_NAMES = [
  'workspace_zero',
  'workspace_one',
  'workspace_two',
  'workspace_three',
  'workspace_four',
  'workspace_five',
  'workspace_six',
  'workspace_seven',
  'workspace_eight',
  'workspace_nine',
];

/**
 * Normalize a buffer identifier such as 0, "0", "workspace_zero", or "workspace_zero.spi"
 * into Sonic Pi's canonical workspace name (e.g. "workspace_zero") and numeric index.
 */
export function normalizeBufferId(input) {
  if (typeof input === 'number' && Number.isInteger(input)) {
    if (input < 0 || input > 9) {
      throw new Error(`Buffer index out of range (0-9): ${input}`);
    }
    return { index: input, id: WORKSPACE_NAMES[input] };
  }
  if (typeof input === 'string') {
    const trimmed = input.trim().replace(/\.spi$/i, '');
    if (/^[0-9]$/.test(trimmed)) {
      const idx = Number.parseInt(trimmed, 10);
      return { index: idx, id: WORKSPACE_NAMES[idx] };
    }
    const idx = WORKSPACE_NAMES.indexOf(trimmed);
    if (idx !== -1) {
      return { index: idx, id: trimmed };
    }
  }
  throw new Error(
    `Invalid buffer identifier "${input}". Expected integer 0-9 or one of: ${WORKSPACE_NAMES.join(', ')}`
  );
}

/**
 * Detect the local Sonic Pi installation root directory.
 */
export function detectSonicPiRoot(env = process.env) {
  const candidates = [];
  if (env.SONIC_PI_PATH) {
    candidates.push(env.SONIC_PI_PATH);
  }
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\Sonic Pi',
      'C:\\Program Files (x86)\\Sonic Pi',
      path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Sonic Pi')
    );
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Sonic Pi.app/Contents/Resources');
  } else {
    candidates.push(
      '/usr/lib/sonic-pi',
      '/opt/sonic-pi',
      '/usr/share/sonic-pi'
    );
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return path.resolve(candidate);
    }
  }
  return candidates[0] ? path.resolve(candidates[0]) : null;
}

/**
 * Resolve the embedded or system Ruby binary used by Sonic Pi's daemon.rb.
 */
export function detectRubyPath(sonicPiRoot, env = process.env) {
  if (env.SONIC_PI_RUBY_PATH) {
    return env.SONIC_PI_RUBY_PATH;
  }
  if (sonicPiRoot) {
    const embeddedWin = path.join(sonicPiRoot, 'app', 'server', 'native', 'ruby', 'bin', 'ruby.exe');
    if (fs.existsSync(embeddedWin)) return embeddedWin;
    const embeddedUnix = path.join(sonicPiRoot, 'app', 'server', 'native', 'ruby', 'bin', 'ruby');
    if (fs.existsSync(embeddedUnix)) return embeddedUnix;
  }
  return 'ruby';
}

/**
 * Resolve Sonic Pi's user home directory (~/.sonic-pi).
 */
export function detectSonicPiHome(env = process.env) {
  if (env.SONIC_PI_HOME) {
    return path.resolve(env.SONIC_PI_HOME, '.sonic-pi');
  }
  const userBase = process.platform === 'win32'
    ? (env.USERPROFILE || os.homedir())
    : (env.HOME || os.homedir());
  return path.join(userBase, '.sonic-pi');
}

function parseOptionalInt(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Load all Sonic Pi MCP configuration from environment variables with safe defaults.
 */
export function loadConfig(env = process.env) {
  const sonicPiRoot = detectSonicPiRoot(env);
  const sonicPiHome = detectSonicPiHome(env);
  const rubyPath = detectRubyPath(sonicPiRoot, env);
  const daemonScriptPath = sonicPiRoot
    ? path.join(sonicPiRoot, 'app', 'server', 'ruby', 'bin', 'daemon.rb')
    : null;

  const mode = (env.SONIC_PI_MODE || 'auto').toLowerCase();
  const validModes = new Set(['auto', 'gui-bridge', 'daemon', 'spider-osc', 'osc-cue']);
  const normalizedMode = validModes.has(mode) ? mode : 'auto';

  return {
    mode: normalizedMode,
    sonicPiRoot,
    sonicPiHome,
    rubyPath,
    daemonScriptPath,
    bridgeScriptPath: BRIDGE_SCRIPT_PATH,
    storeProjectPath: path.join(sonicPiHome, 'store', 'default'),
    logDirPath: path.join(sonicPiHome, 'log'),
    configDirPath: path.join(sonicPiHome, 'config'),
    bridgeHost: env.SONIC_PI_BRIDGE_HOST || '127.0.0.1',
    bridgePort: parseOptionalInt(env.SONIC_PI_BRIDGE_PORT, 4559),
    bridgeToken: env.SONIC_PI_BRIDGE_TOKEN || null,
    oscHost: env.SONIC_PI_OSC_HOST || '127.0.0.1',
    oscCuesPort: parseOptionalInt(env.SONIC_PI_OSC_CUES_PORT, 4560),
    spiderHost: env.SONIC_PI_SPIDER_HOST || '127.0.0.1',
    spiderPort: parseOptionalInt(env.SONIC_PI_SPIDER_PORT, null),
    spiderToken: parseOptionalInt(env.SONIC_PI_TOKEN, null),
    noScsynthInputs: env.SONIC_PI_NO_SCSYNTH_INPUTS !== 'false',
    defaultVolume: env.SONIC_PI_DEFAULT_VOLUME
      ? Number.parseFloat(env.SONIC_PI_DEFAULT_VOLUME)
      : null,
  };
}
