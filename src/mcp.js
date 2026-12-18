import readline from 'node:readline';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

/**
 * Zero-dependency Model Context Protocol (MCP) JSON-RPC 2.0 server over stdio.
 * Strictly writes only newline-delimited JSON-RPC frames to output stream;
 * diagnostics go to stderr.
 */
export class McpStdioServer {
  constructor({ name, version, instructions = '' }) {
    this.serverInfo = { name, version };
    this.instructions = instructions;
    this.tools = new Map();
    this.resources = new Map();
    this.prompts = new Map();
    this.initialized = false;
    this._onShutdown = null;
  }

  registerTool(definition, handler) {
    if (!definition?.name) throw new Error('Tool definition requires a name');
    this.tools.set(definition.name, { definition, handler });
  }

  registerResource(definition, reader) {
    if (!definition?.uri) throw new Error('Resource definition requires a uri');
    this.resources.set(definition.uri, { definition, reader });
  }

  registerPrompt(definition, getter) {
    if (!definition?.name) throw new Error('Prompt definition requires a name');
    this.prompts.set(definition.name, { definition, getter });
  }

  onShutdown(callback) {
    this._onShutdown = callback;
  }

  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return this._errorResponse(msg?.id ?? null, -32600, 'Invalid Request: expected JSON-RPC 2.0 object');
    }

    const isNotification = msg.id === undefined;
    const method = msg.method;
    const params = msg.params || {};

    if (typeof method !== 'string') {
      if (isNotification) return null;
      return this._errorResponse(msg.id, -32600, 'Invalid Request: missing method');
    }

    // Notifications require no response
    if (isNotification) {
      if (method === 'notifications/initialized') {
        this.initialized = true;
      }
      return null;
    }

    try {
      switch (method) {
        case 'initialize': {
          const clientVer = typeof params.protocolVersion === 'string' ? params.protocolVersion : null;
          const negotiated = clientVer && SUPPORTED_PROTOCOL_VERSIONS.includes(clientVer)
            ? clientVer
            : SUPPORTED_PROTOCOL_VERSIONS[0];

          const result = {
            protocolVersion: negotiated,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: this.serverInfo,
          };
          if (this.instructions) {
            result.instructions = this.instructions;
          }
          return this._okResponse(msg.id, result);
        }

        case 'ping':
          return this._okResponse(msg.id, {});

        case 'logging/setLevel':
          return this._okResponse(msg.id, {});

        case 'tools/list': {
          const tools = Array.from(this.tools.values()).map((entry) => entry.definition);
          return this._okResponse(msg.id, { tools });
        }

        case 'tools/call': {
          const toolName = params.name;
          const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
          const entry = this.tools.get(toolName);
          if (!entry) {
            return this._errorResponse(msg.id, -32602, `Unknown tool: ${toolName}`);
          }
          try {
            const output = await entry.handler(args);
            const text = typeof output === 'string' ? output : JSON.stringify(output, null, 2);
            return this._okResponse(msg.id, {
              content: [{ type: 'text', text }],
              isError: false,
            });
          } catch (err) {
            return this._okResponse(msg.id, {
              content: [{ type: 'text', text: `Error: ${err.message || String(err)}` }],
              isError: true,
            });
          }
        }

        case 'resources/list': {
          const resources = Array.from(this.resources.values()).map((entry) => entry.definition);
          return this._okResponse(msg.id, { resources });
        }

        case 'resources/templates/list':
          return this._okResponse(msg.id, { resourceTemplates: [] });

        case 'resources/read': {
          const uri = params.uri;
          const entry = this.resources.get(uri);
          if (!entry) {
            return this._errorResponse(msg.id, -32002, `Resource not found: ${uri}`);
          }
          const data = await entry.reader(uri);
          const mimeType = entry.definition.mimeType || 'application/json';
          const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
          return this._okResponse(msg.id, {
            contents: [{ uri, mimeType, text }],
          });
        }

        case 'prompts/list': {
          const prompts = Array.from(this.prompts.values()).map((entry) => entry.definition);
          return this._okResponse(msg.id, { prompts });
        }

        case 'prompts/get': {
          const name = params.name;
          const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
          const entry = this.prompts.get(name);
          if (!entry) {
            return this._errorResponse(msg.id, -32602, `Unknown prompt: ${name}`);
          }
          const result = await entry.getter(args);
          return this._okResponse(msg.id, result);
        }

        default:
          return this._errorResponse(msg.id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      return this._errorResponse(msg.id, -32603, err.message || 'Internal error');
    }
  }

  _okResponse(id, result) {
    return { jsonrpc: '2.0', id, result };
  }

  _errorResponse(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    return { jsonrpc: '2.0', id, error };
  }

  /**
   * Connect the server to readable/writable streams (defaults to process.stdin / process.stdout).
   */
  listen(input = process.stdin, output = process.stdout) {
    const rl = readline.createInterface({
      input,
      crlfDelay: Infinity,
      terminal: false,
    });

    const writeFrame = (obj) => {
      if (obj) {
        output.write(`${JSON.stringify(obj)}\n`);
      }
    };

    const pending = new Set();

    rl.on('line', (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;

      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        writeFrame(this._errorResponse(null, -32700, `Parse error: ${err.message}`));
        return;
      }

      const task = (async () => {
        if (Array.isArray(parsed)) {
          const responses = [];
          for (const item of parsed) {
            const r = await this.handleMessage(item);
            if (r) responses.push(r);
          }
          if (responses.length > 0) writeFrame(responses);
        } else {
          const response = await this.handleMessage(parsed);
          if (response) writeFrame(response);
        }
      })().catch((err) => {
        console.error('[sonic-pi-mcp] Unhandled message error:', err);
      });

      pending.add(task);
      task.finally(() => pending.delete(task));
    });

    const shutdown = async () => {
      try {
        await Promise.allSettled(Array.from(pending));
        if (this._onShutdown) {
          await this._onShutdown();
        }
      } catch (err) {
        console.error('[sonic-pi-mcp] Shutdown error:', err);
      }
    };

    rl.once('close', () => {
      shutdown();
    });

    return { rl, shutdown };
  }
}
