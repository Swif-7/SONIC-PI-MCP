import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACE_NAMES, normalizeBufferId } from './config.js';

const INTERNAL_SYNTH_KEYS = new Set([
  'mono_player',
  'stereo_player',
  'basic_mono_player',
  'basic_stereo_player',
  'basic_mixer',
  'main_mixer',
]);

function safeReadText(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, 'utf8');
    }
  } catch {
    // ignore read errors
  }
  return null;
}

/**
 * Parse Sonic Pi's cheatsheets markdown (synths.md / fx.md) into a map keyed by symbol name.
 */
function parseCheatsheetMarkdown(markdown) {
  const result = new Map();
  if (!markdown) return result;

  const sections = markdown.split(/\r?\n(?=## )/);
  for (const section of sections) {
    if (!section.startsWith('## ')) continue;
    const titleMatch = section.match(/^## (.+)/);
    const keyMatch = section.match(/### Key:\s*\r?\n\s*:([a-z0-9_]+)/i);
    if (!keyMatch) continue;

    const key = keyMatch[1].trim();
    const name = titleMatch ? titleMatch[1].trim() : key;

    const docMatch = section.match(/### Doc:\s*\r?\n([\s\S]*?)(?=\r?\n### Opts:|$)/);
    const doc = docMatch
      ? docMatch[1].trim().replace(/\r?\n\s+/g, ' ')
      : '';

    const opts = {};
    const optsSectionMatch = section.match(/### Opts:\s*\r?\n([\s\S]*)$/);
    if (optsSectionMatch) {
      const optBlocks = optsSectionMatch[1].split(/\r?\n(?=\s*\* [a-z0-9_]+:)/i);
      for (const block of optBlocks) {
        const optNameMatch = block.match(/^\s*\* ([a-z0-9_]+):/i);
        if (!optNameMatch) continue;
        const optName = optNameMatch[1];
        const optDocMatch = block.match(/- doc:\s*(.+)/);
        const optDefaultMatch = block.match(/- default:\s*(.+)/);
        const optConstraintsMatch = block.match(/- constraints:\s*(.+)/);
        opts[optName] = {
          default: optDefaultMatch ? optDefaultMatch[1].trim() : undefined,
          doc: optDocMatch ? optDocMatch[1].trim() : undefined,
          constraints: optConstraintsMatch ? optConstraintsMatch[1].trim() : undefined,
        };
      }
    }

    if (!result.has(key)) {
      result.set(key, { key, name, doc, opts });
    }
  }
  return result;
}

/**
 * Parse @@synth_infos from synthinfo.rb to capture all v4.6 synths & FX (including newer ones
 * not yet listed in the older cheatsheet markdown files).
 */
function parseSynthInfoRuby(rubySource) {
  const synths = [];
  const fx = [];
  const sampleGroups = {};
  if (!rubySource) return { synths, fx, sampleGroups };

  // Extract class name -> doc / arg_defaults from synthinfo.rb for synths missing from cheatsheets
  const classDocs = new Map();
  const classRegex = /class\s+(\w+)\s*<\s*(?:SynthInfo|FXInfo|SonicPiSynth|BaseInfo)([\s\S]*?)(?=\r?\n\s*class\s+\w+\s*<|\r?\n\s*@@grouped_samples)/g;
  let clsMatch;
  while ((clsMatch = classRegex.exec(rubySource)) !== null) {
    const className = clsMatch[1];
    const body = clsMatch[2];
    const nameMatch = body.match(/def name\s*\r?\n\s*"([^"]+)"/);
    const docMatch = body.match(/def doc\s*\r?\n\s*"([^"]+)"/);
    const argDefaultsMatch = body.match(/def arg_defaults\s*\r?\n([\s\S]*?)\r?\n\s*end/);
    const defaults = {};
    if (argDefaultsMatch) {
      const pairRegex = /:([a-z0-9_]+)\s*=>\s*([^,\r\n}]+)/gi;
      let pair;
      while ((pair = pairRegex.exec(argDefaultsMatch[1])) !== null) {
        defaults[pair[1]] = pair[2].trim();
      }
    }
    classDocs.set(className, {
      name: nameMatch ? nameMatch[1] : className,
      doc: docMatch ? docMatch[1] : '',
      defaults,
    });
  }

  // Extract @@synth_infos mapping
  const synthMapMatch = rubySource.match(/@@synth_infos\s*=\s*\{([\s\S]*?)\r?\n\s*\}/);
  if (synthMapMatch) {
    const lineRegex = /^\s*:([a-z0-9_]+)\s*=>\s*(\w+)\.new/gim;
    let match;
    while ((match = lineRegex.exec(synthMapMatch[1])) !== null) {
      const rawKey = match[1];
      const className = match[2];
      const meta = classDocs.get(className) || { name: className, doc: '', defaults: {} };

      if (rawKey.startsWith('fx_')) {
        if (rawKey.startsWith('fx_replace_')) continue;
        const key = rawKey.slice(3);
        fx.push({ key, scsynthKey: rawKey, className, ...meta });
      } else {
        if (INTERNAL_SYNTH_KEYS.has(rawKey)) continue;
        synths.push({ key: rawKey, className, ...meta });
      }
    }
  }

  // Extract @@grouped_samples mapping
  const sampleMapMatch = rubySource.match(/@@grouped_samples\s*=\s*\{([\s\S]*?)\r?\n\s*\}\s*\r?\n\s*@@all_samples/);
  if (sampleMapMatch) {
    const groupRegex = /:([a-z0-9_]+)\s*=>\s*\{\s*:desc\s*=>\s*"([^"]+)"[\s\S]*?:prefix\s*=>\s*"([^"]*)"[\s\S]*?:samples\s*=>\s*\[([\s\S]*?)\]\s*\}/gi;
    let gMatch;
    while ((gMatch = groupRegex.exec(sampleMapMatch[1])) !== null) {
      const groupKey = gMatch[1];
      const desc = gMatch[2];
      const prefix = gMatch[3];
      const items = [];
      const symRegex = /:([a-z0-9_]+)/gi;
      let sMatch;
      while ((sMatch = symRegex.exec(gMatch[4])) !== null) {
        items.push(sMatch[1]);
      }
      sampleGroups[groupKey] = { group: groupKey, description: desc, prefix, samples: items };
    }
  }

  return { synths, fx, sampleGroups };
}

/**
 * Parse Sonic Pi's scale.rb to retrieve all scale names.
 */
function parseScalesRuby(rubySource) {
  const scales = [];
  if (!rubySource) return scales;
  const blockMatch = rubySource.match(/SCALE\s*=\s*lambda\s*\{([\s\S]*?)\}\.call/);
  if (!blockMatch) return scales;

  // Locate the main hash starting at "diatonic:"
  const hashStart = blockMatch[1].indexOf('diatonic:');
  if (hashStart === -1) return scales;
  const hashBody = blockMatch[1].slice(hashStart);
  const entryRegex = /^\s*([a-z0-9_]+):\s*(.+?),?\s*$/gim;
  let match;
  while ((match = entryRegex.exec(hashBody)) !== null) {
    scales.push({
      name: match[1],
      definition: match[2].replace(/,\s*$/, '').trim(),
    });
  }
  return scales;
}

/**
 * Parse Sonic Pi's chord.rb to retrieve all chord names & semitone intervals.
 */
function parseChordsRuby(rubySource) {
  const chords = [];
  if (!rubySource) return chords;
  const mapMatch = rubySource.match(/all_chords\s*=\s*\{([\s\S]*?)\r?\n\s*\}/);
  if (!mapMatch) return chords;

  const aliases = {
    major: [0, 4, 7],
    minor: [0, 3, 7],
    major7: [0, 4, 7, 11],
    dom7: [0, 4, 7, 10],
    minor7: [0, 3, 7, 10],
    aug: [0, 4, 8],
    dim: [0, 3, 6],
    dim7: [0, 3, 6, 9],
    halfdim: [0, 3, 6, 10],
  };

  const lineRegex = /^\s*(?:"([^"]+)"|:([a-z0-9_]+))\s*=>\s*(.+?),?\s*$/gim;
  let match;
  while ((match = lineRegex.exec(mapMatch[1])) !== null) {
    const name = match[1] || match[2];
    const rhs = match[3].replace(/,\s*$/, '').trim();
    let intervals = aliases[rhs] || null;
    if (!intervals && rhs.startsWith('[') && rhs.endsWith(']')) {
      intervals = rhs
        .slice(1, -1)
        .split(',')
        .map((n) => Number.parseInt(n.trim(), 10))
        .filter((n) => Number.isFinite(n));
    }
    chords.push({ name, intervals });
  }
  return chords;
}

export class SonicPiCatalog {
  constructor(config) {
    this.config = config;
    this._cache = null;
  }

  _load() {
    if (this._cache) return this._cache;

    const root = this.config.sonicPiRoot;
    const synthInfoPath = root
      ? path.join(root, 'app', 'server', 'ruby', 'lib', 'sonicpi', 'synths', 'synthinfo.rb')
      : null;
    const scalePath = root
      ? path.join(root, 'app', 'server', 'ruby', 'lib', 'sonicpi', 'scale.rb')
      : null;
    const chordPath = root
      ? path.join(root, 'app', 'server', 'ruby', 'lib', 'sonicpi', 'chord.rb')
      : null;
    const synthsMdPath = root
      ? path.join(root, 'etc', 'doc', 'cheatsheets', 'synths.md')
      : null;
    const fxMdPath = root
      ? path.join(root, 'etc', 'doc', 'cheatsheets', 'fx.md')
      : null;
    const samplesDir = root ? path.join(root, 'etc', 'samples') : null;

    const synthInfoRuby = safeReadText(synthInfoPath);
    const synthsMd = parseCheatsheetMarkdown(safeReadText(synthsMdPath));
    const fxMd = parseCheatsheetMarkdown(safeReadText(fxMdPath));
    const parsedRuby = parseSynthInfoRuby(synthInfoRuby);

    const synths = parsedRuby.synths.map((entry) => {
      const md = synthsMd.get(entry.key);
      return {
        key: entry.key,
        symbol: `:${entry.key}`,
        name: md?.name || entry.name,
        doc: md?.doc || entry.doc || '',
        opts: md?.opts && Object.keys(md.opts).length > 0
          ? md.opts
          : Object.fromEntries(
              Object.entries(entry.defaults || {}).map(([k, v]) => [k, { default: v }])
            ),
      };
    });

    const fx = parsedRuby.fx.map((entry) => {
      const md = fxMd.get(entry.key);
      return {
        key: entry.key,
        symbol: `:${entry.key}`,
        name: md?.name || entry.name,
        doc: md?.doc || entry.doc || '',
        opts: md?.opts && Object.keys(md.opts).length > 0
          ? md.opts
          : Object.fromEntries(
              Object.entries(entry.defaults || {}).map(([k, v]) => [k, { default: v }])
            ),
      };
    });

    // Scan etc/samples/*.flac and merge with @@grouped_samples
    const diskSamples = [];
    if (samplesDir && fs.existsSync(samplesDir)) {
      for (const file of fs.readdirSync(samplesDir)) {
        if (/\.(flac|wav|aif|aiff|ogg)$/i.test(file)) {
          diskSamples.push(file.replace(/\.[^.]+$/, ''));
        }
      }
      diskSamples.sort();
    }

    const sampleGroups = { ...parsedRuby.sampleGroups };
    const groupedSet = new Set();
    for (const g of Object.values(sampleGroups)) {
      for (const s of g.samples) groupedSet.add(s);
    }
    const ungrouped = diskSamples.filter((s) => !groupedSet.has(s));
    if (ungrouped.length > 0) {
      sampleGroups.other = {
        group: 'other',
        description: 'Additional Installed Samples',
        prefix: '',
        samples: ungrouped,
      };
    }

    const allSamples = Array.from(new Set([...groupedSet, ...diskSamples])).sort();
    const scales = parseScalesRuby(safeReadText(scalePath));
    const chords = parseChordsRuby(safeReadText(chordPath));

    this._cache = {
      sonicPiRoot: root,
      synths,
      fx,
      sampleGroups,
      samples: allSamples,
      scales,
      chords,
    };
    return this._cache;
  }

  getSynths() {
    return this._load().synths;
  }

  getFx() {
    return this._load().fx;
  }

  getSamples() {
    const data = this._load();
    return {
      total: data.samples.length,
      groups: data.sampleGroups,
      all: data.samples,
    };
  }

  getScales() {
    return this._load().scales;
  }

  getChords() {
    return this._load().chords;
  }

  search({ category = 'all', query = '', includeOpts = false, limit = 30 } = {}) {
    const q = String(query || '').trim().toLowerCase().replace(/^:/, '');
    const cat = String(category || 'all').toLowerCase();
    const maxItems = Math.max(1, Math.min(200, Number(limit) || 30));
    const data = this._load();
    const result = {};

    const matchText = (...fields) => {
      if (!q) return true;
      return fields.some((f) => String(f || '').toLowerCase().includes(q));
    };

    if (cat === 'all' || cat === 'synths' || cat === 'synth') {
      const hits = data.synths
        .filter((s) => matchText(s.key, s.name, s.doc))
        .slice(0, maxItems)
        .map((s) =>
          includeOpts
            ? s
            : { key: s.key, symbol: s.symbol, name: s.name, doc: s.doc, optNames: Object.keys(s.opts) }
        );
      result.synths = { count: hits.length, totalInstalled: data.synths.length, items: hits };
    }

    if (cat === 'all' || cat === 'fx' || cat === 'effects') {
      const hits = data.fx
        .filter((f) => matchText(f.key, f.name, f.doc))
        .slice(0, maxItems)
        .map((f) =>
          includeOpts
            ? f
            : { key: f.key, symbol: f.symbol, name: f.name, doc: f.doc, optNames: Object.keys(f.opts) }
        );
      result.fx = { count: hits.length, totalInstalled: data.fx.length, items: hits };
    }

    if (cat === 'all' || cat === 'samples' || cat === 'sample') {
      const hits = [];
      for (const grp of Object.values(data.sampleGroups)) {
        for (const s of grp.samples) {
          if (matchText(s, grp.group, grp.description)) {
            hits.push({ key: s, symbol: `:${s}`, group: grp.group, groupDescription: grp.description });
          }
        }
      }
      result.samples = {
        count: Math.min(hits.length, maxItems),
        totalMatches: hits.length,
        totalInstalled: data.samples.length,
        items: hits.slice(0, maxItems),
      };
    }

    if (cat === 'all' || cat === 'scales' || cat === 'scale') {
      const hits = data.scales
        .filter((sc) => matchText(sc.name, sc.definition))
        .slice(0, maxItems);
      result.scales = { count: hits.length, totalInstalled: data.scales.length, items: hits };
    }

    if (cat === 'all' || cat === 'chords' || cat === 'chord') {
      const hits = data.chords
        .filter((c) => matchText(c.name))
        .slice(0, maxItems);
      result.chords = { count: hits.length, totalInstalled: data.chords.length, items: hits };
    }

    return result;
  }

  listBuffers() {
    const dir = this.config.storeProjectPath;
    return WORKSPACE_NAMES.map((id, index) => {
      const filePath = path.join(dir, `${id}.spi`);
      const content = safeReadText(filePath);
      const exists = content !== null;
      const text = content || '';
      const lines = text ? text.split(/\r?\n/) : [];
      const firstNonEmpty = lines.find((l) => l.trim().length > 0) || '';
      return {
        index,
        id,
        filePath,
        exists,
        bytes: Buffer.byteLength(text, 'utf8'),
        lineCount: lines.length,
        preview: firstNonEmpty.slice(0, 120),
      };
    });
  }

  readBuffer(bufferInput) {
    const { index, id } = normalizeBufferId(bufferInput);
    const filePath = path.join(this.config.storeProjectPath, `${id}.spi`);
    const content = safeReadText(filePath);
    return { index, id, filePath, exists: content !== null, code: content || '' };
  }

  readLogTail(logName = 'daemon.log', maxLines = 40) {
    const allowed = new Set(['daemon.log', 'spider.log', 'scsynth.log', 'tau.log', 'gui.log', 'debug.log']);
    if (!allowed.has(logName)) {
      throw new Error(`Unsupported log file "${logName}". Allowed: ${Array.from(allowed).join(', ')}`);
    }
    const filePath = path.join(this.config.logDirPath, logName);
    const content = safeReadText(filePath);
    if (content === null) {
      return { filePath, exists: false, lines: [] };
    }
    const allLines = content.split(/\r?\n/).filter((l) => l.length > 0);
    const tail = allLines.slice(-Math.max(1, Math.min(200, maxLines)));
    return { filePath, exists: true, totalLines: allLines.length, lines: tail };
  }

  /**
   * Parse the latest audio/version info from daemon.log (read-only diagnostic helper).
   */
  parseDaemonLogSummary() {
    const filePath = path.join(this.config.logDirPath, 'daemon.log');
    const content = safeReadText(filePath);
    if (content === null) {
      return { exists: false };
    }
    const stat = fs.statSync(filePath);
    const versionMatch = content.match(/Spider - (v[0-9.]+), OS ([^,]+), on Ruby\s+([^\r\n]+)/);
    const outMatch = content.match(/(?:^|\] )Out: ([^\r\n]+)/m);
    const sampleRateMatch = content.match(/(?:^|\] )Sample Rate: ([0-9]+)/m);
    const latencyMatch = content.match(/(?:^|\] )Latency Out: ([0-9.]+)/m);
    const lastBootMatch = content.match(/\[([^\]]+)\] Welcome to the Daemon Booter/);
    const exitMatch = content.match(/\[([^\]]+)\] Daemon Booter - Over and Out\./);

    return {
      exists: true,
      logPath: filePath,
      lastModified: stat.mtime.toISOString(),
      lastBootTimestamp: lastBootMatch ? lastBootMatch[1] : null,
      exitedCleanly: Boolean(exitMatch),
      version: versionMatch ? versionMatch[1] : null,
      os: versionMatch ? versionMatch[2] : null,
      ruby: versionMatch ? versionMatch[3].trim() : null,
      audioOutput: outMatch ? outMatch[1].trim() : null,
      sampleRate: sampleRateMatch ? Number(sampleRateMatch[1]) : null,
      latencyOutSec: latencyMatch ? Number(latencyMatch[1]) : null,
    };
  }
}
