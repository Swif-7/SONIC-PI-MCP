# Sonic Pi MCP GUI Bridge (Localhost Only)
# ------------------------------------------------------------------
# Opt-in bridge that allows sonic-pi-mcp to drive your ALREADY-RUNNING
# Sonic Pi GUI session directly (live editor buffer sync, run_code,
# stop_all, mixer, recording, and mirrored logs/errors).
#
# Quick start (no Sonic Pi restart required):
#   Paste this single line into an empty Sonic Pi buffer (e.g. Buffer 9)
#   and press Run:
#     run_file "/path/to/SONIC-PI-MCP/scripts/mcp_gui_bridge.rb"
#
# Optional auto-start on GUI launch:
#   Add the same run_file line to ~/.sonic-pi/config/init.rb
#
# Configuration via environment variables or Ruby globals:
#   SONIC_PI_BRIDGE_PORT  (default: 4559)
#   SONIC_PI_BRIDGE_TOKEN (optional shared secret; nil disables token check)
# ------------------------------------------------------------------

require 'socket'
require 'json'

bridge_port = (defined?($__sonic_pi_mcp_port) && $__sonic_pi_mcp_port) ? $__sonic_pi_mcp_port.to_i : (ENV['SONIC_PI_BRIDGE_PORT'] || '4559').to_i
bridge_token = (defined?($__sonic_pi_mcp_token) && $__sonic_pi_mcp_token) ? $__sonic_pi_mcp_token.to_s : ENV['SONIC_PI_BRIDGE_TOKEN']
bridge_token = nil if bridge_token && bridge_token.empty?

# Cleanly stop any previous bridge instance (idempotent reload)
if defined?($__sonic_pi_mcp_bridge) && $__sonic_pi_mcp_bridge.is_a?(Hash)
  begin
    $__sonic_pi_mcp_bridge[:running] = false
    old_srv = $__sonic_pi_mcp_bridge[:server]
    old_srv.close if old_srv && !old_srv.closed?
  rescue StandardError
    # ignore cleanup errors
  end
  begin
    old_thr = $__sonic_pi_mcp_bridge[:thread]
    old_thr.kill if old_thr && old_thr.alive?
  rescue StandardError
    # ignore cleanup errors
  end
end

runtime_ref = self
msg_queue_ref = runtime_ref.__msg_queue

# Attach a single non-destructive mirror hook on @msg_queue so both
# the Sonic Pi GUI and MCP receive logs, syntax errors, and runtime errors.
unless defined?($__sonic_pi_mcp_log_mutex) && $__sonic_pi_mcp_log_mutex
  $__sonic_pi_mcp_log_mutex = Mutex.new
  $__sonic_pi_mcp_logs = []
  $__sonic_pi_mcp_errors = []
  $__sonic_pi_mcp_seq = 0
end

unless msg_queue_ref.instance_variable_defined?(:@__sonic_pi_mcp_hooked)
  msg_queue_ref.instance_variable_set(:@__sonic_pi_mcp_hooked, true)
  msg_queue_ref.define_singleton_method(:push) do |payload|
    begin
      if payload.is_a?(Hash)
        m_type = payload[:type]
        if m_type == :info || m_type == :multi_message || m_type == :error || m_type == :syntax_error || m_type == :incoming
          $__sonic_pi_mcp_log_mutex.synchronize do
            $__sonic_pi_mcp_seq += 1
            entry = {
              seq: $__sonic_pi_mcp_seq,
              ts: Time.now.utc.iso8601,
              type: m_type.to_s,
              job_id: payload[:jobid],
              thread_name: payload[:thread_name],
              runtime: payload[:runtime],
              line_num: payload[:linenum],
              error_line: payload[:error_line],
              val: payload[:val].is_a?(Array) ? payload[:val].map { |pair| pair.is_a?(Array) ? pair[1].to_s : pair.to_s } : payload[:val].to_s,
              address: payload[:address],
              args: payload[:args]
            }
            $__sonic_pi_mcp_logs << entry
            $__sonic_pi_mcp_logs.shift while $__sonic_pi_mcp_logs.size > 200
            if m_type == :error || m_type == :syntax_error
              $__sonic_pi_mcp_errors << entry
              $__sonic_pi_mcp_errors.shift while $__sonic_pi_mcp_errors.size > 50
            end
          end
        end
      end
    rescue StandardError
      # never interfere with Sonic Pi GUI message delivery
    end
    super(payload)
  end
end

bridge_state = {
  running: true,
  started_at: Time.now.to_f,
  port: bridge_port,
  server: nil,
  thread: nil
}

tcp_server = TCPServer.new('127.0.0.1', bridge_port)
bridge_state[:server] = tcp_server

handle_bridge_command = lambda do |req|
  if bridge_token && req['token'].to_s != bridge_token
    return { ok: false, error: 'Unauthorized: invalid SONIC_PI_BRIDGE_TOKEN' }
  end

  cmd = req['cmd'].to_s
  case cmd
  when 'ping'
    {
      ok: true,
      mode: 'gui-bridge',
      version: runtime_ref.__current_version.to_s,
      pid: Process.pid,
      port: bridge_port,
      uptime_s: (Time.now.to_f - bridge_state[:started_at]).round(2)
    }

  when 'status'
    jobs_obj = runtime_ref.instance_variable_get(:@user_jobs)
    running_ids = []
    if jobs_obj && jobs_obj.respond_to?(:each_id)
      jobs_obj.each_id { |jid| running_ids << jid }
    end
    named_map = runtime_ref.instance_variable_get(:@named_subthreads)
    named_list = named_map ? named_map.keys.map(&:to_s) : []
    studio_ref = runtime_ref.instance_variable_get(:@mod_sound_studio)
    is_rec = studio_ref && studio_ref.respond_to?(:recording?) ? studio_ref.recording? : false
    sc_info = (studio_ref && studio_ref.respond_to?(:scsynth_info)) ? studio_ref.scsynth_info : nil
    log_counts = $__sonic_pi_mcp_log_mutex.synchronize do
      { logs: $__sonic_pi_mcp_logs.size, errors: $__sonic_pi_mcp_errors.size }
    end
    {
      ok: true,
      mode: 'gui-bridge',
      version: runtime_ref.__current_version.to_s,
      ruby_version: RUBY_VERSION,
      pid: Process.pid,
      port: bridge_port,
      uptime_s: (Time.now.to_f - bridge_state[:started_at]).round(2),
      running_jobs: running_ids,
      named_threads: named_list,
      recording: is_rec,
      scsynth_info: sc_info,
      log_counts: log_counts
    }

  when 'run_code'
    code_str = req['code'].to_s.dup.force_encoding('utf-8')
    ws_name = (req['workspace'] || 'mcp').to_s
    wait_ms = (req['wait_ms'] || 180).to_i
    wait_ms = 0 if wait_ms < 0
    wait_ms = 2000 if wait_ms > 2000

    seq_before = $__sonic_pi_mcp_log_mutex.synchronize { $__sonic_pi_mcp_seq }
    runtime_ref.__spider_eval(code_str, { workspace: ws_name })
    Kernel.sleep(wait_ms / 1000.0) if wait_ms > 0

    recent_events = $__sonic_pi_mcp_log_mutex.synchronize do
      $__sonic_pi_mcp_logs.select { |ev| ev[:seq] > seq_before }
    end
    recent_errs = recent_events.select { |ev| ev[:type] == 'error' || ev[:type] == 'syntax_error' }
    {
      ok: recent_errs.empty?,
      workspace: ws_name,
      errors: recent_errs,
      events: recent_events.last(20)
    }

  when 'stop_all'
    runtime_ref.__stop_jobs
    { ok: true, message: 'Stopped all Sonic Pi runs' }

  when 'save_buffer'
    buf_id = req['buffer_id'].to_s
    code_str = req['code'].to_s.dup.force_encoding('utf-8')
    sync_gui = req.key?('sync_gui') ? !!req['sync_gui'] : true
    runtime_ref.__save_buffer(buf_id, code_str)
    runtime_ref.__replace_buffer(buf_id, code_str) if sync_gui
    { ok: true, buffer_id: buf_id, synced_gui: sync_gui }

  when 'run_buffer'
    buf_id = req['buffer_id'].to_s
    sync_gui = req.key?('sync_gui') ? !!req['sync_gui'] : true
    wait_ms = (req['wait_ms'] || 180).to_i
    wait_ms = 0 if wait_ms < 0
    wait_ms = 2000 if wait_ms > 2000

    if req.key?('code') && !req['code'].nil?
      code_str = req['code'].to_s.dup.force_encoding('utf-8')
      runtime_ref.__save_buffer(buf_id, code_str)
      runtime_ref.__replace_buffer(buf_id, code_str) if sync_gui
    else
      buf_path = File.expand_path("#{SonicPi::Paths.project_path}/#{buf_id}.spi")
      unless File.exist?(buf_path)
        return { ok: false, error: "Buffer file not found: #{buf_path}" }
      end
      code_str = File.read(buf_path, encoding: 'utf-8')
    end

    seq_before = $__sonic_pi_mcp_log_mutex.synchronize { $__sonic_pi_mcp_seq }
    runtime_ref.__spider_eval(code_str, { workspace: buf_id })
    Kernel.sleep(wait_ms / 1000.0) if wait_ms > 0

    recent_events = $__sonic_pi_mcp_log_mutex.synchronize do
      $__sonic_pi_mcp_logs.select { |ev| ev[:seq] > seq_before }
    end
    recent_errs = recent_events.select { |ev| ev[:type] == 'error' || ev[:type] == 'syntax_error' }
    {
      ok: recent_errs.empty?,
      buffer_id: buf_id,
      synced_gui: sync_gui,
      errors: recent_errs,
      events: recent_events.last(20)
    }

  when 'beautify_code'
    code_str = req['code'].to_s.dup.force_encoding('utf-8')
    formatted = runtime_ref.send(:beautify_ruby_source, code_str)
    { ok: true, code: formatted }

  when 'set_volume'
    vol = req['volume'].to_f
    silent = !!req['silent']
    runtime_ref.set_volume!(vol, true, silent)
    { ok: true, volume: [[vol, 0.0].max, 5.0].min }

  when 'set_mixer_control'
    raw_opts = req['opts'].is_a?(Hash) ? req['opts'] : {}
    sym_opts = { now: true }
    raw_opts.each do |k, v|
      sym_opts[k.to_sym] = v.is_a?(Numeric) ? v.to_f : v
    end
    runtime_ref.set_mixer_control!(sym_opts)
    { ok: true, opts: sym_opts }

  when 'reset_mixer'
    runtime_ref.reset_mixer!
    { ok: true, message: 'Main mixer reset to defaults' }

  when 'set_mixer_mode'
    if req.key?('mono')
      if req['mono']
        runtime_ref.set_mixer_mono_mode!
      else
        runtime_ref.set_mixer_stereo_mode!
      end
    end
    if req.key?('invert_stereo')
      if req['invert_stereo']
        runtime_ref.set_mixer_invert_stereo!
      else
        runtime_ref.set_mixer_standard_stereo!
      end
    end
    { ok: true, mono: req['mono'], invert_stereo: req['invert_stereo'] }

  when 'set_global_timewarp'
    tw = req['time'].to_f
    runtime_ref.__set_global_timewarp!(tw)
    { ok: true, time: tw }

  when 'start_recording'
    runtime_ref.recording_start
    { ok: true, recording: true }

  when 'stop_recording'
    runtime_ref.recording_stop
    { ok: true, recording: false }

  when 'save_recording'
    out_path = req['path'].to_s
    return { ok: false, error: 'Missing path parameter' } if out_path.empty?
    runtime_ref.recording_save(out_path)
    { ok: true, path: out_path }

  when 'delete_recording'
    runtime_ref.recording_delete
    { ok: true, message: 'Recording deleted' }

  when 'midi_control'
    act = req['action'].to_s
    silent = !!req['silent']
    case act
    when 'start'
      runtime_ref.__midi_system_start(silent)
    when 'stop'
      runtime_ref.__midi_system_stop(silent)
    when 'reset'
      runtime_ref.__midi_system_reset(silent)
    else
      return { ok: false, error: "Unknown midi_control action: #{act}" }
    end
    { ok: true, action: act }

  when 'get_logs'
    lim = (req['limit'] || 40).to_i
    lim = 1 if lim < 1
    lim = 200 if lim > 200
    errs_only = !!req['errors_only']
    should_clear = !!req['clear']
    items = $__sonic_pi_mcp_log_mutex.synchronize do
      src = errs_only ? $__sonic_pi_mcp_errors : $__sonic_pi_mcp_logs
      snapshot = src.last(lim).dup
      if should_clear
        $__sonic_pi_mcp_logs.clear unless errs_only
        $__sonic_pi_mcp_errors.clear
      end
      snapshot
    end
    { ok: true, count: items.size, items: items }

  when 'shutdown_bridge'
    bridge_state[:running] = false
    Thread.new do
      Kernel.sleep 0.05
      begin
        tcp_server.close unless tcp_server.closed?
      rescue StandardError
      end
    end
    { ok: true, message: 'MCP GUI bridge shutting down' }

  else
    { ok: false, error: "Unknown bridge command: #{cmd}" }
  end
rescue StandardError => err
  { ok: false, error: "#{err.class}: #{err.message}" }
end

bridge_state[:thread] = Thread.new do
  while bridge_state[:running]
    begin
      client_sock = tcp_server.accept
      Thread.new(client_sock) do |sock|
        begin
          raw_msg = sock.gets
          if raw_msg
            parsed_req = JSON.parse(raw_msg)
            resp = handle_bridge_command.call(parsed_req)
            sock.write("#{JSON.generate(resp)}\n")
            sock.flush
          end
        rescue StandardError => err
          begin
            sock.write("#{JSON.generate({ ok: false, error: "#{err.class}: #{err.message}" })}\n")
            sock.flush
          rescue StandardError
          end
        ensure
          begin
            sock.close unless sock.closed?
          rescue StandardError
          end
        end
      end
    rescue IOError, Errno::EBADF
      break
    rescue StandardError
      Kernel.sleep 0.05
    end
  end
end

$__sonic_pi_mcp_bridge = bridge_state
puts "[sonic-pi-mcp] GUI Bridge listening on 127.0.0.1:#{bridge_port} (Survives Stop button)"
