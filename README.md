# Sonic Pi MCP Server (`sonic-pi-mcp`)

Zero-dependency Model Context Protocol (MCP) server built on native Node.js (`>=20`, ESM) for driving a locally installed **Sonic Pi (v4.x)** live-coding music synthesizer ([sonic-pi-net/sonic-pi](https://github.com/sonic-pi-net/sonic-pi)).

- **0 external network dependencies** (pure Node.js built-ins + local Sonic Pi installation assets)
- **Full MCP stdio JSON-RPC 2.0** (`tools`, `resources`, `prompts`, `ping`, protocol versions `2024-11-05`, `2025-03-26`, `2025-06-18`)
- **Multiple sanctioned Sonic Pi v4.6 connection modes**:
  1. **GUI Bridge (`gui-bridge`)** — Drive your **already-running Sonic Pi GUI** window directly (live editor buffer sync for Buffers 0–9, oscilloscope & log pane updates, Stop button safe, mirrored syntax/runtime errors)
  2. **Official Headless Daemon (`daemon`)** — Launches Sonic Pi's official `daemon.rb` protocol (same as `repl.rb`) with automatic `/daemon/keep-alive` heartbeat and full bidirectional OSC feedback
  3. **Direct OSC Cues (`osc-cue`, UDP `127.0.0.1:4560`)** — Works immediately against an open Sonic Pi GUI with zero setup
  4. **Explicit Spider OSC (`spider-osc`)** — Connects directly when `SONIC_PI_SPIDER_PORT` and `SONIC_PI_TOKEN` are supplied

---

## Quick Start

### 1. Drive Your Already-Running Sonic Pi GUI (Recommended)

In Sonic Pi v4.6, internal Spider OSC ports and session tokens are dynamically randomized per GUI launch and redacted from logs for security. To link this MCP server to your **currently open Sonic Pi GUI** (with live Buffer 0–9 editor sync and error feedback):

1. Open an empty buffer (for example **Buffer 9**) in Sonic Pi GUI, paste this single line, and press **Run** (`Alt+R`):
   ```ruby
   run_file "/path/to/SONIC-PI-MCP/scripts/mcp_gui_bridge.rb"
   ```
   - Listens strictly on `127.0.0.1:4559`.
   - **Survives Sonic Pi's Stop button (`Alt+S`)** and safely reloads if re-run.
   - *(Optional)* To start it automatically whenever you open Sonic Pi GUI, add that same line to `%USERPROFILE%\.sonic-pi\config\init.rb`.

2. Or use **Headless Daemon Mode** without touching the GUI: call the MCP tool `start_daemon` (or set `SONIC_PI_MODE=daemon`).

3. Even without starting either bridge or daemon, `send_osc_cue` works immediately against your running Sonic Pi GUI on UDP `127.0.0.1:4560`!

---

## MCP Client Configuration

Add `sonic-pi-mcp` to your MCP client configuration (Antigravity, Claude Desktop, Cursor, Windsurf, etc.):

```json
{
  "mcpServers": {
    "sonic-pi": {
      "command": "node",
      "args": ["/path/to/SONIC-PI-MCP/src/index.js"],
      "env": {
        "SONIC_PI_MODE": "auto",
        "SONIC_PI_BRIDGE_PORT": "4559",
        "SONIC_PI_OSC_CUES_PORT": "4560"
      }
    }
  }
}
```

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `SONIC_PI_MODE` | `auto` | `auto`, `gui-bridge`, `daemon`, `spider-osc`, or `osc-cue` |
| `SONIC_PI_PATH` | Auto-detected (`C:\Program Files\Sonic Pi`) | Path to local Sonic Pi installation |
| `SONIC_PI_HOME` | `%USERPROFILE%` / `$HOME` | Base dir containing `.sonic-pi` |
| `SONIC_PI_BRIDGE_HOST` | `127.0.0.1` | Host for GUI Bridge TCP server |
| `SONIC_PI_BRIDGE_PORT` | `4559` | Port for GUI Bridge TCP server |
| `SONIC_PI_BRIDGE_TOKEN` | *(unset)* | Optional shared token required by GUI Bridge |
| `SONIC_PI_OSC_HOST` | `127.0.0.1` | Host for OSC Cues UDP packets |
| `SONIC_PI_OSC_CUES_PORT` | `4560` | Sonic Pi incoming OSC Cues UDP port |
| `SONIC_PI_SPIDER_PORT` | *(unset)* | Explicit Spider UDP port (`spider-osc` mode) |
| `SONIC_PI_TOKEN` | *(unset)* | Explicit 32-bit Spider token (`spider-osc` mode) |
| `SONIC_PI_NO_SCSYNTH_INPUTS` | `true` | Pass `--no-scsynth-inputs` in headless `daemon` mode |

---

## Available MCP Tools (25 Tools)

- **Connection & Engine**: `get_status`, `start_daemon`, `stop_daemon`
- **Live Coding & Playback**: `run_code`, `stop_all`, `play_note`, `play_sample`, `beautify_code`
- **Workspace Buffers (0–9)**: `list_buffers`, `read_buffer`, `write_buffer`, `run_buffer`
- **Real-time OSC Cues**: `send_osc_cue`
- **Master Mixer & Timing**: `set_volume`, `set_mixer_control`, `reset_mixer`, `set_mixer_mode`, `set_global_timewarp`
- **Audio Recording**: `start_recording`, `stop_recording`, `save_recording`, `delete_recording`
- **MIDI, Diagnostics & Catalog**: `midi_control`, `get_logs`, `search_catalog`

## Available MCP Resources

- `sonicpi://status`
- `sonicpi://catalog/synths`
- `sonicpi://catalog/fx`
- `sonicpi://catalog/samples`
- `sonicpi://catalog/scales`
- `sonicpi://catalog/chords`
- `sonicpi://bridge/script`

## Available MCP Prompts

- `compose_track`, `create_beat`, `design_synth_sound`, `live_coding_session`

---

## Testing

Run all offline unit and integration tests using Node's built-in test runner:

```bash
npm test
```

---

## License

MIT License — see [LICENSE](./LICENSE).
