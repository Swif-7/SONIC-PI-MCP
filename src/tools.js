import fs from 'node:fs';

function formatRubySymbolOrLiteral(value) {
  if (typeof value === 'number') return String(value);
  const str = String(value).trim();
  if (/^-?[0-9]+(\.[0-9]+)?$/.test(str)) return str;
  const clean = str.replace(/^:/, '');
  if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(clean)) return `:${clean}`;
  return JSON.stringify(str);
}

function buildOptsString(optsObj) {
  const parts = [];
  for (const [k, v] of Object.entries(optsObj)) {
    if (v === undefined || v === null) continue;
    if (!/^[a-z_][a-z0-9_]*$/i.test(k)) {
      throw new Error(`Invalid Sonic Pi opt key: ${k}`);
    }
    if (typeof v === 'number' && Number.isFinite(v)) {
      parts.push(`${k}: ${v}`);
    } else if (typeof v === 'boolean') {
      parts.push(`${k}: ${v ? 'true' : 'false'}`);
    } else if (typeof v === 'string') {
      parts.push(`${k}: ${formatRubySymbolOrLiteral(v)}`);
    }
  }
  return parts.join(', ');
}

/**
 * Register all Sonic Pi tools, resources, and prompts onto an McpStdioServer instance.
 */
export function registerSonicPiCapabilities(server, controller) {
  // ---------------------------------------------------------------------------
  // 1. Connection & Lifecycle Tools
  // ---------------------------------------------------------------------------
  server.registerTool(
    {
      name: 'get_status',
      description:
        'Check Sonic Pi installation, active MCP backend mode (gui-bridge, headless daemon, spider-osc, or osc-cue-only), audio output info from daemon.log, running jobs, and GUI Bridge setup instructions.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    async () => controller.getStatus()
  );

  server.registerTool(
    {
      name: 'start_daemon',
      description:
        'Boot Sonic Pi using its official headless daemon.rb protocol (same as Sonic Pi REPL). Provides full bidirectional code execution, logs, syntax/runtime error feedback, mixer, and recording without requiring the GUI.',
      inputSchema: {
        type: 'object',
        properties: {
          no_scsynth_inputs: {
            type: 'boolean',
            description: 'Disable SuperCollider audio inputs (recommended true on Windows unless recording live mic). Default: true.',
          },
          initial_volume: {
            type: 'number',
            minimum: 0,
            maximum: 5,
            description: 'Optional safe initial master volume (0.0 to 5.0, e.g. 0.5).',
          },
        },
        additionalProperties: false,
      },
    },
    async (args) =>
      controller.startDaemon({
        noScsynthInputs: args.no_scsynth_inputs,
        initialVolume: args.initial_volume,
      })
  );

  server.registerTool(
    {
      name: 'stop_daemon',
      description: 'Gracefully stop the MCP-managed headless Sonic Pi daemon via /daemon/exit.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    async () => controller.stopDaemon()
  );

  // ---------------------------------------------------------------------------
  // 2. Code Execution & Live Coding Tools
  // ---------------------------------------------------------------------------
  server.registerTool(
    {
      name: 'run_code',
      description:
        'Evaluate Sonic Pi Ruby code immediately (e.g. play, sample, live_loop, with_fx, use_bpm). Captures immediate syntax/runtime errors and recent log output when connected via gui-bridge or daemon.',
      inputSchema: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description: 'Sonic Pi Ruby code to execute.',
          },
          workspace: {
            type: 'string',
            description: 'Optional label for this evaluation workspace (default: "mcp").',
          },
          wait_ms: {
            type: 'integer',
            minimum: 0,
            maximum: 2000,
            description: 'Milliseconds to wait after evaluation to capture immediate errors/logs (default: 180).',
          },
        },
        required: ['code'],
        additionalProperties: false,
      },
    },
    async (args) => {
      if (typeof args.code !== 'string' || args.code.trim().length === 0) {
        throw new Error('code must be a non-empty string');
      }
      return controller.runCode(args.code, {
        workspace: args.workspace || 'mcp',
        waitMs: args.wait_ms ?? 180,
      });
    }
  );

  server.registerTool(
    {
      name: 'stop_all',
      description: 'Stop all currently running Sonic Pi jobs, live_loops, and synths, and flush OSC/MIDI queues.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    async () => controller.stopAll()
  );

  server.registerTool(
    {
      name: 'play_note',
      description:
        'Convenience helper to play a single note, chord, or sequence of notes with a chosen synth, ADSR envelope, and optional FX wrapper.',
      inputSchema: {
        type: 'object',
        properties: {
          note: {
            oneOf: [
              { type: 'number', description: 'MIDI note number (e.g. 60 for C4)' },
              { type: 'string', description: 'Note symbol such as :c4, :e4, :fs3, :bb2' },
              {
                type: 'array',
                items: { oneOf: [{ type: 'number' }, { type: 'string' }] },
                description: 'Array of notes played together (if chord=true) or sequentially (if chord=false).',
              },
            ],
            description: 'Note, note symbol, or array of notes to play.',
          },
          chord: {
            type: 'boolean',
            description: 'When note is an array, play notes simultaneously as a chord (true) or as a sequence (false). Default: false.',
          },
          step_sleep: {
            type: 'number',
            minimum: 0.05,
            description: 'Beats between notes when playing an array sequentially (default: 0.5).',
          },
          bpm: {
            type: 'number',
            minimum: 20,
            maximum: 300,
            description: 'Optional tempo in BPM (default: 60).',
          },
          synth: {
            type: 'string',
            description: 'Sonic Pi synth key (e.g. :piano, :prophet, :tb303, :blade, :kalimba, :beep).',
          },
          amp: { type: 'number', minimum: 0, maximum: 2, description: 'Amplitude (default: 0.5).' },
          pan: { type: 'number', minimum: -1, maximum: 1, description: 'Stereo pan (-1 left to 1 right).' },
          attack: { type: 'number', minimum: 0 },
          decay: { type: 'number', minimum: 0 },
          sustain: { type: 'number', minimum: 0 },
          release: { type: 'number', minimum: 0 },
          cutoff: { type: 'number', minimum: 0, maximum: 130 },
          fx: { type: 'string', description: 'Optional FX key to wrap the sound (e.g. :reverb, :echo, :lpf).' },
          fx_mix: { type: 'number', minimum: 0, maximum: 1, description: 'FX wet/dry mix (0..1).' },
        },
        required: ['note'],
        additionalProperties: false,
      },
    },
    async (args) => {
      const lines = [];
      if (args.bpm) lines.push(`use_bpm ${Number(args.bpm)}`);
      if (args.synth) lines.push(`use_synth ${formatRubySymbolOrLiteral(args.synth)}`);

      const playOpts = buildOptsString({
        amp: args.amp ?? 0.5,
        pan: args.pan,
        attack: args.attack,
        decay: args.decay,
        sustain: args.sustain,
        release: args.release,
        cutoff: args.cutoff,
      });
      const optSuffix = playOpts ? `, ${playOpts}` : '';

      let body;
      if (Array.isArray(args.note)) {
        const list = args.note.map(formatRubySymbolOrLiteral).join(', ');
        if (args.chord) {
          body = `play_chord [${list}]${optSuffix}`;
        } else {
          const step = Number(args.step_sleep ?? 0.5);
          body = `[${list}].each do |n|\n  play n${optSuffix}\n  sleep ${step}\nend`;
        }
      } else {
        body = `play ${formatRubySymbolOrLiteral(args.note)}${optSuffix}`;
      }

      if (args.fx) {
        const fxOpts = args.fx_mix !== undefined ? `, mix: ${Number(args.fx_mix)}` : '';
        lines.push(`with_fx ${formatRubySymbolOrLiteral(args.fx)}${fxOpts} do`);
        lines.push(body.split('\n').map((l) => `  ${l}`).join('\n'));
        lines.push('end');
      } else {
        lines.push(body);
      }

      const code = lines.join('\n');
      const res = await controller.runCode(code);
      return { generatedCode: code, ...res };
    }
  );

  server.registerTool(
    {
      name: 'play_sample',
      description:
        'Trigger a built-in Sonic Pi sample (e.g. :bd_haus, :loop_amen, :ambi_choir) or a local audio file path with optional playback parameters.',
      inputSchema: {
        type: 'object',
        properties: {
          sample: {
            type: 'string',
            description: 'Built-in sample symbol (e.g. :bd_haus or bd_haus) or full path to a local WAV/FLAC/OGG file.',
          },
          amp: { type: 'number', minimum: 0, maximum: 2, description: 'Amplitude (default: 0.6).' },
          rate: { type: 'number', description: 'Playback rate (1 normal, 2 double speed, -1 reversed).' },
          pan: { type: 'number', minimum: -1, maximum: 1 },
          start: { type: 'number', minimum: 0, maximum: 1 },
          finish: { type: 'number', minimum: 0, maximum: 1 },
          beat_stretch: { type: 'number', minimum: 0.05 },
          lpf: { type: 'number', minimum: 0, maximum: 130 },
          hpf: { type: 'number', minimum: 0, maximum: 130 },
          fx: { type: 'string', description: 'Optional FX key (e.g. :reverb, :echo, :bitcrusher).' },
        },
        required: ['sample'],
        additionalProperties: false,
      },
    },
    async (args) => {
      const isFilePath = /[\\/]/.test(args.sample) || /\.(wav|flac|aif|aiff|ogg)$/i.test(args.sample);
      const sampleExpr = isFilePath ? JSON.stringify(args.sample) : formatRubySymbolOrLiteral(args.sample);
      const optsStr = buildOptsString({
        amp: args.amp ?? 0.6,
        rate: args.rate,
        pan: args.pan,
        start: args.start,
        finish: args.finish,
        beat_stretch: args.beat_stretch,
        lpf: args.lpf,
        hpf: args.hpf,
      });
      const stmt = optsStr ? `sample ${sampleExpr}, ${optsStr}` : `sample ${sampleExpr}`;
      const code = args.fx
        ? `with_fx ${formatRubySymbolOrLiteral(args.fx)} do\n  ${stmt}\nend`
        : stmt;
      const res = await controller.runCode(code);
      return { generatedCode: code, ...res };
    }
  );

  server.registerTool(
    {
      name: 'beautify_code',
      description: 'Auto-indent and format Sonic Pi Ruby code.',
      inputSchema: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'Sonic Pi Ruby code to format.' },
        },
        required: ['code'],
        additionalProperties: false,
      },
    },
    async (args) => controller.beautifyCode(args.code)
  );

  // ---------------------------------------------------------------------------
  // 3. Workspace Buffer Tools (Buffers 0-9)
  // ---------------------------------------------------------------------------
  server.registerTool(
    {
      name: 'list_buffers',
      description: 'List all 10 Sonic Pi workspace buffers (0-9 / workspace_zero..workspace_nine) with line counts and previews.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    async () => ({ buffers: controller.listBuffers() })
  );

  server.registerTool(
    {
      name: 'read_buffer',
      description: 'Read the Sonic Pi code stored in workspace buffer 0-9 (e.g. 0 or "workspace_zero").',
      inputSchema: {
        type: 'object',
        properties: {
          buffer: {
            oneOf: [{ type: 'integer', minimum: 0, maximum: 9 }, { type: 'string' }],
            description: 'Buffer index (0-9) or name (workspace_zero..workspace_nine).',
          },
        },
        required: ['buffer'],
        additionalProperties: false,
      },
    },
    async (args) => controller.readBuffer(args.buffer)
  );

  server.registerTool(
    {
      name: 'write_buffer',
      description:
        'Save code to Sonic Pi workspace buffer 0-9. When connected via gui-bridge, also live-updates the visible editor tab inside the running Sonic Pi GUI window.',
      inputSchema: {
        type: 'object',
        properties: {
          buffer: {
            oneOf: [{ type: 'integer', minimum: 0, maximum: 9 }, { type: 'string' }],
            description: 'Buffer index (0-9) or name (workspace_zero..workspace_nine).',
          },
          code: { type: 'string', description: 'New code content for the buffer.' },
          sync_gui: {
            type: 'boolean',
            description: 'Push updated buffer content live to Sonic Pi GUI editor (default: true).',
          },
        },
        required: ['buffer', 'code'],
        additionalProperties: false,
      },
    },
    async (args) => controller.writeBuffer(args.buffer, args.code, { syncGui: args.sync_gui ?? true })
  );

  server.registerTool(
    {
      name: 'run_buffer',
      description:
        'Execute workspace buffer 0-9. Optionally replaces and saves its content (and syncs to Sonic Pi GUI editor) before running.',
      inputSchema: {
        type: 'object',
        properties: {
          buffer: {
            oneOf: [{ type: 'integer', minimum: 0, maximum: 9 }, { type: 'string' }],
            description: 'Buffer index (0-9) or name (workspace_zero..workspace_nine).',
          },
          code: {
            type: 'string',
            description: 'Optional code to write into the buffer before running; omit to run existing buffer content.',
          },
          sync_gui: {
            type: 'boolean',
            description: 'Sync code into the Sonic Pi GUI editor tab (default: true).',
          },
          wait_ms: { type: 'integer', minimum: 0, maximum: 2000 },
        },
        required: ['buffer'],
        additionalProperties: false,
      },
    },
    async (args) =>
      controller.runBuffer(args.buffer, {
        code: args.code,
        syncGui: args.sync_gui ?? true,
        waitMs: args.wait_ms ?? 180,
      })
  );

  // ---------------------------------------------------------------------------
  // 4. Direct OSC Cues (Works immediately with already-running Sonic Pi GUI)
  // ---------------------------------------------------------------------------
  server.registerTool(
    {
      name: 'send_osc_cue',
      description:
        'Send an OSC 1.0 UDP message directly to Sonic Pi\'s incoming OSC Cues port (default 127.0.0.1:4560). Works immediately against an already-running Sonic Pi GUI with zero setup; Sonic Pi code receives it via sync/get "/osc:127.0.0.1:*<address>".',
      inputSchema: {
        type: 'object',
        properties: {
          address: {
            type: 'string',
            description: 'OSC path starting with "/" (e.g. "/trigger/prophet", "/mcp/tempo").',
          },
          args: {
            type: 'array',
            items: {
              oneOf: [
                { type: 'number' },
                { type: 'string' },
                { type: 'boolean' },
              ],
            },
            description: 'Optional list of numbers, strings, or booleans to send as OSC arguments.',
          },
          host: { type: 'string', description: 'Target host (default: 127.0.0.1).' },
          port: { type: 'integer', minimum: 1, maximum: 65535, description: 'Target UDP port (default: 4560).' },
        },
        required: ['address'],
        additionalProperties: false,
      },
    },
    async (args) =>
      controller.sendOscCue(args.address, args.args || [], {
        host: args.host,
        port: args.port,
      })
  );

  // ---------------------------------------------------------------------------
  // 5. Master Mixer & Timing Tools
  // ---------------------------------------------------------------------------
  server.registerTool(
    {
      name: 'set_volume',
      description: 'Set Sonic Pi master output volume (0.0 to 5.0; 0.3-1.0 is normal listening level).',
      inputSchema: {
        type: 'object',
        properties: {
          volume: { type: 'number', minimum: 0, maximum: 5, description: 'Master volume amplitude.' },
          silent: { type: 'boolean', description: 'Suppress log message in Sonic Pi (default: false).' },
        },
        required: ['volume'],
        additionalProperties: false,
      },
    },
    async (args) => controller.setVolume(args.volume, { silent: Boolean(args.silent) })
  );

  server.registerTool(
    {
      name: 'set_mixer_control',
      description:
        'Control Sonic Pi\'s main master mixer FX (global low-pass filter, high-pass filter, pre_amp, amp, slides, bypasses).',
      inputSchema: {
        type: 'object',
        properties: {
          pre_amp: { type: 'number', minimum: 0 },
          amp: { type: 'number', minimum: 0 },
          lpf: { type: 'number', minimum: 0, maximum: 135.5, description: 'Global LPF MIDI cutoff (default 135.5).' },
          hpf: { type: 'number', minimum: 0, maximum: 135.5, description: 'Global HPF MIDI cutoff (default 0).' },
          lpf_slide: { type: 'number', minimum: 0, description: 'Slide duration in beats for lpf changes.' },
          hpf_slide: { type: 'number', minimum: 0, description: 'Slide duration in beats for hpf changes.' },
          lpf_bypass: { type: 'integer', enum: [0, 1] },
          hpf_bypass: { type: 'integer', enum: [0, 1] },
          limiter_bypass: { type: 'integer', enum: [0, 1] },
          leak_dc_bypass: { type: 'integer', enum: [0, 1] },
        },
        additionalProperties: false,
      },
    },
    async (args) => {
      if (Object.keys(args).length === 0) {
        throw new Error('Provide at least one mixer parameter (e.g. lpf, hpf, pre_amp, amp)');
      }
      return controller.setMixerControl(args);
    }
  );

  server.registerTool(
    {
      name: 'reset_mixer',
      description: 'Reset Sonic Pi\'s main master mixer controls back to default values.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    async () => controller.resetMixer()
  );

  server.registerTool(
    {
      name: 'set_mixer_mode',
      description: 'Switch Sonic Pi master output between stereo/mono or toggle left/right stereo channel inversion.',
      inputSchema: {
        type: 'object',
        properties: {
          mono: { type: 'boolean', description: 'true for mono mode, false for stereo mode.' },
          invert_stereo: { type: 'boolean', description: 'true to swap L/R channels, false for standard stereo.' },
        },
        additionalProperties: false,
      },
    },
    async (args) => {
      if (args.mono === undefined && args.invert_stereo === undefined) {
        throw new Error('Provide at least one of mono or invert_stereo');
      }
      return controller.setMixerMode({ mono: args.mono, invertStereo: args.invert_stereo });
    }
  );

  server.registerTool(
    {
      name: 'set_global_timewarp',
      description: 'Set Sonic Pi\'s global timewarp offset in seconds (for synchronizing with external gear).',
      inputSchema: {
        type: 'object',
        properties: {
          time: { type: 'number', description: 'Timewarp offset in seconds.' },
        },
        required: ['time'],
        additionalProperties: false,
      },
    },
    async (args) => controller.setGlobalTimewarp(args.time)
  );

  // ---------------------------------------------------------------------------
  // 6. Audio Recording Tools
  // ---------------------------------------------------------------------------
  server.registerTool(
    {
      name: 'start_recording',
      description: 'Start recording Sonic Pi\'s master audio output into a temporary WAV stream.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    async () => controller.startRecording()
  );

  server.registerTool(
    {
      name: 'stop_recording',
      description: 'Stop active audio recording (call save_recording next to export as WAV, or delete_recording to discard).',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    async () => controller.stopRecording()
  );

  server.registerTool(
    {
      name: 'save_recording',
      description: 'Stop (if still recording) and save the captured Sonic Pi audio to a .wav file path.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Output .wav file path (e.g. /path/to/SONIC-PI-MCP/output.wav).' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
    async (args) => {
      if (!args.path || typeof args.path !== 'string') {
        throw new Error('path must be a valid file path');
      }
      return controller.saveRecording(args.path);
    }
  );

  server.registerTool(
    {
      name: 'delete_recording',
      description: 'Delete the temporary unsaved audio recording.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    async () => controller.deleteRecording()
  );

  // ---------------------------------------------------------------------------
  // 7. MIDI System Control, Logs & Music Catalog Tools
  // ---------------------------------------------------------------------------
  server.registerTool(
    {
      name: 'midi_control',
      description: 'Control Sonic Pi\'s MIDI subsystem (start, stop, or reset incoming MIDI cues).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'stop', 'reset'] },
          silent: { type: 'boolean' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    async (args) => controller.midiControl(args.action, { silent: Boolean(args.silent) })
  );

  server.registerTool(
    {
      name: 'get_logs',
      description:
        'Retrieve recent Sonic Pi runtime logs, synth messages, syntax errors, and runtime errors, plus optionally tail a disk log (daemon.log, tau.log, scsynth.log, spider.log).',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max entries to return (default: 40).' },
          errors_only: { type: 'boolean', description: 'Return only syntax/runtime errors (default: false).' },
          clear: { type: 'boolean', description: 'Clear in-memory log buffer after reading (default: false).' },
          disk_log: {
            type: 'string',
            enum: ['daemon.log', 'spider.log', 'scsynth.log', 'tau.log', 'gui.log', 'debug.log'],
            description: 'Optional Sonic Pi log file from ~/.sonic-pi/log/ to tail.',
          },
        },
        additionalProperties: false,
      },
    },
    async (args) =>
      controller.getLogs({
        limit: args.limit ?? 40,
        errorsOnly: Boolean(args.errors_only),
        clear: Boolean(args.clear),
        includeDiskLog: args.disk_log || null,
      })
  );

  server.registerTool(
    {
      name: 'search_catalog',
      description:
        'Search locally installed Sonic Pi v4.6 synths, FX, built-in samples (206+), scales, and chords. Set include_opts=true to inspect detailed parameters, defaults, and constraints for synths/FX.',
      inputSchema: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: ['all', 'synths', 'fx', 'samples', 'scales', 'chords'],
            description: 'Catalog section to search (default: "all").',
          },
          query: {
            type: 'string',
            description: 'Keyword filter (e.g. "bass", "reverb", "bd", "minor", "808", "piano"). Empty returns top entries.',
          },
          include_opts: {
            type: 'boolean',
            description: 'Include full parameter documentation & defaults for synths/FX (default: false).',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 200,
            description: 'Maximum items per category (default: 30).',
          },
        },
        additionalProperties: false,
      },
    },
    async (args) =>
      controller.catalog.search({
        category: args.category || 'all',
        query: args.query || '',
        includeOpts: Boolean(args.include_opts),
        limit: args.limit ?? 30,
      })
  );

  // ---------------------------------------------------------------------------
  // MCP Resources
  // ---------------------------------------------------------------------------
  server.registerResource(
    {
      uri: 'sonicpi://status',
      name: 'Sonic Pi Status',
      description: 'Current Sonic Pi installation, active backend status, and audio device summary.',
      mimeType: 'application/json',
    },
    async () => controller.getStatus()
  );

  server.registerResource(
    {
      uri: 'sonicpi://catalog/synths',
      name: 'Installed Sonic Pi Synths',
      description: 'Complete list of synthesizers available in the local Sonic Pi installation.',
      mimeType: 'application/json',
    },
    async () => ({
      total: controller.catalog.getSynths().length,
      synths: controller.catalog.getSynths().map(({ key, symbol, name, doc, opts }) => ({
        key,
        symbol,
        name,
        doc,
        optNames: Object.keys(opts),
      })),
    })
  );

  server.registerResource(
    {
      uri: 'sonicpi://catalog/fx',
      name: 'Installed Sonic Pi FX',
      description: 'Complete list of audio FX available in the local Sonic Pi installation.',
      mimeType: 'application/json',
    },
    async () => ({
      total: controller.catalog.getFx().length,
      fx: controller.catalog.getFx().map(({ key, symbol, name, doc, opts }) => ({
        key,
        symbol,
        name,
        doc,
        optNames: Object.keys(opts),
      })),
    })
  );

  server.registerResource(
    {
      uri: 'sonicpi://catalog/samples',
      name: 'Installed Sonic Pi Samples',
      description: 'All built-in Sonic Pi samples grouped by category.',
      mimeType: 'application/json',
    },
    async () => controller.catalog.getSamples()
  );

  server.registerResource(
    {
      uri: 'sonicpi://catalog/scales',
      name: 'Sonic Pi Musical Scales',
      description: 'All musical scales supported by Sonic Pi\'s scale() function.',
      mimeType: 'application/json',
    },
    async () => ({ total: controller.catalog.getScales().length, scales: controller.catalog.getScales() })
  );

  server.registerResource(
    {
      uri: 'sonicpi://catalog/chords',
      name: 'Sonic Pi Musical Chords',
      description: 'All chord qualities and semitone intervals supported by Sonic Pi\'s chord() function.',
      mimeType: 'application/json',
    },
    async () => ({ total: controller.catalog.getChords().length, chords: controller.catalog.getChords() })
  );

  server.registerResource(
    {
      uri: 'sonicpi://bridge/script',
      name: 'Sonic Pi GUI Bridge Script',
      description: 'Opt-in Ruby bridge script for connecting this MCP server to an already-running Sonic Pi GUI.',
      mimeType: 'text/x-ruby',
    },
    async () => fs.readFileSync(controller.config.bridgeScriptPath, 'utf8')
  );

  // ---------------------------------------------------------------------------
  // MCP Prompts
  // ---------------------------------------------------------------------------
  server.registerPrompt(
    {
      name: 'compose_track',
      description: 'Compose a multi-layered Sonic Pi live_loop arrangement and run it.',
      arguments: [
        { name: 'genre', description: 'Musical genre or vibe (e.g. lo-fi hip-hop, synthwave, ambient techno)', required: true },
        { name: 'bpm', description: 'Target BPM (e.g. 90, 120, 128)', required: false },
        { name: 'key', description: 'Musical key & scale (e.g. :c4 minor_pentatonic, :d3 dorian)', required: false },
      ],
    },
    async (args) => ({
      description: `Compose a ${args.genre || 'electronic'} track in Sonic Pi`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Compose a rich, musical Sonic Pi v4.6 arrangement in the style of "${args.genre || 'ambient electronic'}"` +
              `${args.bpm ? ` at ${args.bpm} BPM` : ''}${args.key ? ` in ${args.key}` : ''}.\n` +
              `1. First call search_catalog if needed to verify exact synth, FX, and sample names.\n` +
              `2. Structure the piece with cleanly synchronized named live_loops (drums/rhythm, bassline, chords/pad, lead/arpeggio) using safe amplitudes (0.2-0.6) and tasteful FX.\n` +
              `3. Write the arrangement to Buffer 0 via run_buffer (or run_code) and verify there are no syntax or runtime errors.`,
          },
        },
      ],
    })
  );

  server.registerPrompt(
    {
      name: 'create_beat',
      description: 'Design a drum groove using Sonic Pi built-in percussion samples or sc808 drum synths.',
      arguments: [
        { name: 'style', description: 'Beat style (e.g. breakbeat, 808 trap, four-on-the-floor house, polyrhythmic)', required: true },
        { name: 'bpm', description: 'Tempo in BPM', required: false },
      ],
    },
    async (args) => ({
      description: `Create a ${args.style || 'groove'} drum pattern in Sonic Pi`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Build a groovy "${args.style || 'house'}" drum pattern in Sonic Pi${args.bpm ? ` at ${args.bpm} BPM` : ''}.\n` +
              `Use search_catalog (samples/synths) to pick authentic kick, snare, hat, and percussion sounds (including :sc808_* synths or :bd_*, :sn_*, :hat_* samples). ` +
              `Add subtle swing/velocity variation and execute it via run_code.`,
          },
        },
      ],
    })
  );

  server.registerPrompt(
    {
      name: 'design_synth_sound',
      description: 'Sculpt a custom synth patch with envelopes, filters, and FX chains in Sonic Pi.',
      arguments: [
        { name: 'description', description: 'Target timbre (e.g. warm Blade Runner pad, acid 303 bass, glassy bell pluck)', required: true },
      ],
    },
    async (args) => ({
      description: `Design a Sonic Pi synth patch: ${args.description || 'custom timbre'}`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Design a Sonic Pi synth + FX chain matching "${args.description || 'warm analog pad'}".\n` +
              `Use search_catalog with include_opts=true to inspect exact parameter names and valid ranges for candidate synths and FX, ` +
              `then audition a short musical phrase using run_code.`,
          },
        },
      ],
    })
  );

  server.registerPrompt(
    {
      name: 'live_coding_session',
      description: 'Start an interactive Sonic Pi live-coding session with hot-swappable live_loops and OSC cue hooks.',
      arguments: [
        { name: 'mood', description: 'Starting atmosphere (e.g. nocturnal cyber, chill study, upbeat chiptune)', required: false },
      ],
    },
    async (args) => ({
      description: 'Interactive Sonic Pi live-coding session',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Start an interactive Sonic Pi live-coding session with mood "${args.mood || 'chill atmospheric'}".\n` +
              `First check get_status to see whether GUI Bridge or Headless Daemon is active. ` +
              `Create modular live_loops that can be updated independently without stopping playback, and wire at least one OSC cue parameter (sync/get "/osc:...") so send_osc_cue can modulate the performance live.`,
          },
        },
      ],
    })
  );
}
