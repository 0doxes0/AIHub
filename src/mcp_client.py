# src/mcp_client.py
# MCP (Model Context Protocol) client for Hub.
# Manages MCP server subprocesses and communicates via stdio JSON-RPC.
#
# User-facing config (settings.json) uses the ecosystem-standard format:
#   {"command": "npx", "args": ["-y", "chrome-devtools-mcp@latest", "--headless"]}
#
# Platform/protocol quirks handled transparently:
#   1. Windows .CMD pipe forwarding: npx.CMD doesn't forward stdin to child processes.
#      _resolve_command() detects .CMD wrappers and resolves the npm package's JS entry
#      point, spawning node directly.
#   2. Framing auto-detection: tries Content-Length (MCP spec) first, falls back to
#      NDJSON if no response. No user configuration needed.
#
# Architecture (verified by tests/test_mcp_pipe_probe.py):
#   - subprocess.Popen (gevent-patched) spawns the MCP server process
#   - A reader greenlet continuously reads framed responses from stdout
#   - Requests are written directly to stdin (cooperative write)
#   - gevent.event.AsyncResult correlates request IDs to responses
#   - No real OS threads, no cross-world queues — all greenlets within gevent's event loop
#
# Lifecycle:
#   - MCPManager is instantiated by Conductor at startup
#   - Individual servers are lazy-started on first tool call
#   - Servers persist for the Hub session lifetime (no auto-shutdown on idle)
#   - If a server process dies, the next call_tool() will detect EOF and report error

import json
import subprocess
import sys
import gevent
from gevent.event import AsyncResult
from gevent.lock import Semaphore


class MCPServerConnection:
    """Manages a single MCP server subprocess and its JSON-RPC communication.

    Handles two platform/protocol quirks transparently:
      1. Windows .CMD pipe forwarding: npx/npm resolve to .CMD batch files that
         don't forward stdin pipes to child processes. We detect this and resolve
         the actual JS entry point, spawning node directly.
      2. Framing auto-detection: MCP spec uses Content-Length framing, but some
         servers (e.g. chrome-devtools-mcp) use NDJSON. We try Content-Length
         first; if no response, restart the process and try NDJSON.
    """

    def __init__(self, name: str, command: str, args: list = None, env: dict = None):
        """
        Args:
            name: Human-readable server identifier (e.g. "chrome-devtools")
            command: Executable as the user would type it (e.g. "npx", "node", "python")
            args: Command-line arguments (e.g. ["-y", "chrome-devtools-mcp@latest", "--headless"])
            env: Optional environment variable overrides for the subprocess
        """
        self.name = name
        self.command = command
        self.args = args or []
        self.env = env
        self.framing = None  # auto-detected during start(): "content-length" | "ndjson"

        self._proc = None
        self._reader_greenlet = None
        self._request_id = 0
        self._pending = {}  # {request_id: AsyncResult}
        self._write_lock = Semaphore()  # serialize stdin writes
        self._tools_cache = None  # cached tools/list result
        self._server_info = None  # initialize response
        self._started = False
        self._error = None  # set if the connection has fatally errored
        self._resolved_cmd = None  # cached resolved command list

    @property
    def is_alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    # ─── Command Resolution ───

    def _resolve_command(self) -> list:
        """Resolve the user-provided command into a spawnable argv list.

        On Windows, if the command resolves to a .CMD/.BAT file (e.g. npx.CMD),
        we cannot use it directly because cmd.exe doesn't forward stdin pipes to
        child processes. Instead, we locate the target npm package's JS entry
        point in the global node_modules and spawn node directly.

        On non-Windows platforms (or for non-.CMD commands), the command is
        resolved via shutil.which and used as-is.
        """
        import os
        import shutil
        import sys

        resolved = shutil.which(self.command)

        # Non-Windows or not a .CMD/.BAT — use directly
        if not resolved or sys.platform != "win32":
            if resolved:
                return [resolved] + self.args
            return [self.command] + self.args

        # Windows: check if it's a .CMD/.BAT wrapper
        if not resolved.lower().endswith(('.cmd', '.bat')):
            return [resolved] + self.args

        # It's a .CMD wrapper — resolve the actual package entry point
        print(f"[MCP:{self.name}] Detected .CMD wrapper ({resolved}), resolving package entry...")

        # Extract package name from args: first non-flag arg that isn't "-y"
        package_spec = None
        flags = []
        for arg in self.args:
            if arg == '-y' or arg == '--yes':
                continue
            if arg.startswith('-'):
                flags.append(arg)
            elif package_spec is None:
                package_spec = arg
            else:
                flags.append(arg)

        if not package_spec:
            print(f"[MCP:{self.name}] WARN: Cannot extract package name from args, falling back to cmd /c")
            return ["cmd", "/c", self.command] + self.args

        # Strip version specifier: "chrome-devtools-mcp@latest" → "chrome-devtools-mcp"
        package_name = package_spec.split('@')[0] if '@' in package_spec else package_spec

        # Locate npm global node_modules
        appdata = os.environ.get('APPDATA', '')
        if not appdata:
            print(f"[MCP:{self.name}] WARN: APPDATA not set, cannot resolve npm global path")
            return ["cmd", "/c", self.command] + self.args

        package_dir = os.path.join(appdata, 'npm', 'node_modules', package_name)
        package_json_path = os.path.join(package_dir, 'package.json')

        if not os.path.exists(package_json_path):
            print(f"[MCP:{self.name}] WARN: Package '{package_name}' not found globally at {package_dir}")
            print(f"[MCP:{self.name}] Run: npm install -g {package_name}@latest")
            return ["cmd", "/c", self.command] + self.args

        # Read package.json to find the bin entry
        try:
            with open(package_json_path, 'r', encoding='utf-8') as f:
                pkg = json.load(f)
        except (json.JSONDecodeError, IOError) as e:
            print(f"[MCP:{self.name}] WARN: Failed to read {package_json_path}: {e}")
            return ["cmd", "/c", self.command] + self.args

        bin_field = pkg.get('bin', {})
        if isinstance(bin_field, str):
            entry_rel = bin_field
        elif isinstance(bin_field, dict):
            # Prefer the entry matching the package name, else take first
            entry_rel = bin_field.get(package_name) or next(iter(bin_field.values()), None)
        else:
            entry_rel = None

        if not entry_rel:
            print(f"[MCP:{self.name}] WARN: No bin entry in {package_name}/package.json")
            return ["cmd", "/c", self.command] + self.args

        entry_abs = os.path.join(package_dir, entry_rel).replace('\\', '/')
        if not os.path.exists(entry_abs):
            print(f"[MCP:{self.name}] WARN: Entry point not found: {entry_abs}")
            return ["cmd", "/c", self.command] + self.args

        # Resolve node executable
        node_path = shutil.which('node')
        if not node_path:
            print(f"[MCP:{self.name}] WARN: node not found in PATH")
            return ["cmd", "/c", self.command] + self.args

        print(f"[MCP:{self.name}] Resolved: {node_path} {entry_abs}")
        return [node_path, entry_abs] + flags

    # ─── Process Lifecycle ───

    def _spawn(self, cmd: list):
        """Spawn the server subprocess and start reader/drainer greenlets."""
        import os

        print(f"[MCP:{self.name}] Starting: {' '.join(cmd)}")

        proc_env = os.environ.copy()
        if self.env:
            proc_env.update(self.env)

        self._proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=proc_env,
        )
        print(f"[MCP:{self.name}] Process started (PID: {self._proc.pid})")

        self._reader_greenlet = gevent.spawn(self._reader_loop)
        gevent.spawn(self._stderr_drain)

        # Allow server to bind its stdin transport and reader greenlet to start
        gevent.sleep(1)

    def _kill_process(self):
        """Kill the current subprocess and clean up greenlets."""
        if self._reader_greenlet and not self._reader_greenlet.dead:
            self._reader_greenlet.kill()
            self._reader_greenlet = None

        if self._proc:
            try:
                self._proc.stdin.close()
            except Exception:
                pass
            try:
                self._proc.terminate()
                self._proc.wait(timeout=3)
            except Exception:
                try:
                    self._proc.kill()
                except Exception:
                    pass
            self._proc = None

        # Clear any pending futures
        for req_id, future in list(self._pending.items()):
            if not future.ready():
                future.set(None)
        self._pending.clear()

    # ─── Startup with Framing Auto-Detection ───

    def start(self):
        """Spawn the MCP server and perform initialize handshake.

        Framing is auto-detected: tries Content-Length (MCP spec) first.
        If no response within 5s, kills the process, restarts, and tries NDJSON.
        This only happens on first connection — the server persists afterwards.
        """
        if self._started and self.is_alive:
            return

        # Resolve command (handles Windows .CMD → node direct path)
        if self._resolved_cmd is None:
            self._resolved_cmd = self._resolve_command()

        init_params = {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {"name": "KokoroAIHub", "version": "6.3"}
        }

        # Attempt 1: Content-Length framing (MCP spec standard)
        self.framing = "content-length"
        self._spawn(self._resolved_cmd)

        if not self.is_alive:
            self._error = f"Server process died during startup (exit code: {self._proc.returncode})"
            print(f"[MCP:{self.name}] ERROR: {self._error}")
            return

        self._started = True
        print(f"[MCP:{self.name}] Trying initialize (Content-Length framing)...")
        init_result = self._send_request("initialize", init_params, timeout=5)

        if init_result is not None:
            self._on_initialize_success(init_result)
            return

        # Attempt 2: NDJSON framing (used by some servers, e.g. chrome-devtools-mcp)
        print(f"[MCP:{self.name}] Content-Length got no response, retrying with NDJSON...")
        self._kill_process()
        self._request_id = 0  # reset ID counter for clean retry

        self.framing = "ndjson"
        self._spawn(self._resolved_cmd)

        if not self.is_alive:
            self._error = f"Server process died on restart (exit code: {self._proc.returncode})"
            print(f"[MCP:{self.name}] ERROR: {self._error}")
            return

        print(f"[MCP:{self.name}] Trying initialize (NDJSON framing)...")
        init_result = self._send_request("initialize", init_params, timeout=10)

        if init_result is not None:
            self._on_initialize_success(init_result)
            return

        # Both framings failed
        self._error = "Initialize handshake failed (no response with either framing)"
        print(f"[MCP:{self.name}] ERROR: {self._error}")

    def _on_initialize_success(self, init_result: dict):
        """Common post-initialize logic."""
        self._server_info = init_result
        server_name = init_result.get("serverInfo", {}).get("name", "unknown")
        server_version = init_result.get("serverInfo", {}).get("version", "?")
        print(f"[MCP:{self.name}] Connected: {server_name} v{server_version} (framing={self.framing})")
        self._send_notification("notifications/initialized", {})

    def list_tools(self) -> list:
        """Get the list of available tools from the server. Cached after first call."""
        if self._tools_cache is not None:
            return self._tools_cache

        if not self._started:
            self.start()

        if self._error:
            print(f"[MCP:{self.name}] Cannot list tools: {self._error}")
            return []

        result = self._send_request("tools/list", {})
        if result is None:
            print(f"[MCP:{self.name}] tools/list returned no response")
            return []

        tools = result.get("tools", [])
        self._tools_cache = tools
        print(f"[MCP:{self.name}] Discovered {len(tools)} tools")
        return tools

    def call_tool(self, tool_name: str, arguments: dict = None) -> dict:
        """Call a tool on the MCP server and return the result.

        Returns:
            dict with keys:
                - "success": bool
                - "content": list of content blocks (text, image, etc.)
                - "error": str or None
        """
        if not self._started:
            self.start()

        if self._error:
            return {"success": False, "content": [], "error": self._error}

        if not self.is_alive:
            self._error = f"Server process died (exit code: {self._proc.returncode})"
            return {"success": False, "content": [], "error": self._error}

        params = {"name": tool_name}
        if arguments:
            params["arguments"] = arguments

        result = self._send_request("tools/call", params, timeout=120)

        if result is None:
            return {"success": False, "content": [], "error": "No response (timeout or connection lost)"}

        # MCP tools/call response has "content" array and optional "isError"
        is_error = result.get("isError", False)
        content = result.get("content", [])

        return {
            "success": not is_error,
            "content": content,
            "error": None if not is_error else "Tool reported error"
        }

    def stop(self):
        """Gracefully shut down the MCP server subprocess."""
        if self._proc and self.is_alive:
            print(f"[MCP:{self.name}] Stopping...")
            try:
                self._proc.stdin.close()
            except Exception:
                pass
            try:
                self._proc.terminate()
                self._proc.wait(timeout=5)
            except Exception:
                self._proc.kill()
            print(f"[MCP:{self.name}] Stopped.")

        if self._reader_greenlet and not self._reader_greenlet.dead:
            self._reader_greenlet.kill()

        self._started = False
        self._proc = None

    # ─── Internal: JSON-RPC over Content-Length framing ───

    def _next_id(self) -> int:
        self._request_id += 1
        return self._request_id

    def _send_request(self, method: str, params: dict, timeout: float = 30) -> dict:
        """Send a JSON-RPC request and wait for the correlated response."""
        req_id = self._next_id()
        message = {
            "jsonrpc": "2.0",
            "id": req_id,
            "method": method,
            "params": params
        }

        future = AsyncResult()
        self._pending[req_id] = future

        self._write_frame(message)

        try:
            result = future.get(timeout=timeout)
        except gevent.Timeout:
            self._pending.pop(req_id, None)
            print(f"[MCP:{self.name}] Timeout waiting for response to {method} (id={req_id})")
            return None

        self._pending.pop(req_id, None)

        # JSON-RPC error handling
        if isinstance(result, dict) and "error" in result:
            err = result["error"]
            print(f"[MCP:{self.name}] JSON-RPC error: {err}")
            return None

        # Return the "result" field of the JSON-RPC response
        if isinstance(result, dict):
            return result.get("result", result)
        return result

    def _send_notification(self, method: str, params: dict):
        """Send a JSON-RPC notification (no id, no response expected)."""
        message = {
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        }
        self._write_frame(message)

    def _write_frame(self, message: dict):
        """Serialize and write a JSON-RPC message to stdin using the configured framing."""
        body = json.dumps(message).encode("utf-8")

        if self.framing == "ndjson":
            frame = body + b"\n"
        else:
            header = f"Content-Length: {len(body)}\r\n\r\n".encode("utf-8")
            frame = header + body

        with self._write_lock:
            try:
                self._proc.stdin.write(frame)
                self._proc.stdin.flush()
                print(f"[MCP:{self.name}] Wrote {len(frame)} bytes to stdin (method={message.get('method', message.get('id', '?'))})")
            except (BrokenPipeError, OSError) as e:
                self._error = f"Write failed: {e}"
                print(f"[MCP:{self.name}] {self._error}")

    def _reader_loop(self):
        """Continuously read Content-Length framed messages from stdout.
        Runs as a greenlet. Yields cooperatively when no data is available.
        """
        print(f"[MCP:{self.name}] Reader greenlet started")
        try:
            while self.is_alive:
                message = self._read_frame()
                if message is None:
                    print(f"[MCP:{self.name}] Reader got None (EOF or parse failure), exiting loop")
                    break
                print(f"[MCP:{self.name}] Reader received message: {json.dumps(message)[:200]}")
                self._dispatch_message(message)
        except Exception as e:
            if self.is_alive:  # only report if unexpected
                print(f"[MCP:{self.name}] Reader loop error: {e}")
        finally:
            # Resolve all pending futures with None so callers don't hang forever
            for req_id, future in list(self._pending.items()):
                if not future.ready():
                    future.set(None)
            self._pending.clear()

    def _read_frame(self) -> dict:
        """Read one JSON-RPC message from stdout using the configured framing.
        Returns parsed dict, or None on EOF/error.
        """
        stdout = self._proc.stdout

        if self.framing == "ndjson":
            return self._read_ndjson(stdout)
        else:
            return self._read_content_length(stdout)

    def _read_ndjson(self, stdout) -> dict:
        """Read one newline-delimited JSON message. Skips blank lines."""
        while True:
            line = stdout.readline()
            if not line:
                return None  # EOF
            line = line.strip()
            if not line:
                continue  # skip blank lines
            try:
                return json.loads(line.decode("utf-8"))
            except (json.JSONDecodeError, UnicodeDecodeError) as e:
                print(f"[MCP:{self.name}] NDJSON parse error: {e} — line: {line[:100]}")
                continue  # skip malformed lines rather than dying

    def _read_content_length(self, stdout) -> dict:
        """Read one Content-Length framed message (MCP spec standard)."""
        content_length = None
        while True:
            line = stdout.readline()
            if not line:
                return None  # EOF
            line = line.strip()
            if line == b"":
                break
            if line.lower().startswith(b"content-length:"):
                try:
                    content_length = int(line.split(b":")[1].strip())
                except (ValueError, IndexError):
                    continue

        if content_length is None:
            return None

        body = b""
        while len(body) < content_length:
            chunk = stdout.read(content_length - len(body))
            if not chunk:
                return None  # EOF mid-body
            body += chunk

        try:
            return json.loads(body.decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError) as e:
            print(f"[MCP:{self.name}] Failed to parse frame: {e}")
            return None

    def _dispatch_message(self, message: dict):
        """Route an incoming JSON-RPC message to the appropriate handler."""
        # Response to a request (has "id")
        if "id" in message and message["id"] in self._pending:
            future = self._pending[message["id"]]
            if not future.ready():
                future.set(message)
            return

        # Server-initiated notification (no "id", has "method")
        method = message.get("method", "")
        if method:
            # MCP servers can send notifications like "notifications/tools/list_changed"
            if method == "notifications/tools/list_changed":
                self._tools_cache = None  # invalidate cache
                print(f"[MCP:{self.name}] Tool list changed, cache invalidated")
            else:
                # Log but don't fail on unknown notifications
                print(f"[MCP:{self.name}] Unhandled notification: {method}")
            return

        # Unknown message shape
        print(f"[MCP:{self.name}] Unrecognized message: {json.dumps(message)[:200]}")

    def _stderr_drain(self):
        """Drain stderr to prevent pipe buffer deadlock. Logs output."""
        try:
            while self.is_alive:
                line = self._proc.stderr.readline()
                if not line:
                    break
                text = line.decode("utf-8", errors="replace").strip()
                if text:
                    print(f"[MCP:{self.name}:stderr] {text}")
        except Exception:
            pass


class MCPManager:
    """Manages multiple MCP server connections. Owned by Conductor."""

    def __init__(self):
        self._connections = {}  # {name: MCPServerConnection}
        self._config = {}  # loaded from settings.json

    def load_config(self, mcp_servers_config: dict):
        """Load MCP server definitions from settings.

        Expected format in settings.json:
        {
            "mcp_servers": {
                "chrome-devtools": {
                    "command": "npx",
                    "args": ["-y", "chrome-devtools-mcp@latest", "--headless"],
                    "env": {}
                }
            }
        }
        """
        self._config = mcp_servers_config or {}
        print(f"[MCPManager] Loaded config for {len(self._config)} server(s): {list(self._config.keys())}")

    def get_connection(self, server_name: str) -> MCPServerConnection:
        """Get or lazily create+start a server connection."""
        if server_name in self._connections:
            conn = self._connections[server_name]
            if conn.is_alive:
                return conn
            # Dead connection — remove and recreate
            print(f"[MCPManager] Connection '{server_name}' is dead, recreating...")
            del self._connections[server_name]

        if server_name not in self._config:
            print(f"[MCPManager] Unknown server: '{server_name}' (not in settings.json mcp_servers)")
            return None

        cfg = self._config[server_name]
        conn = MCPServerConnection(
            name=server_name,
            command=cfg.get("command", ""),
            args=cfg.get("args", []),
            env=cfg.get("env"),
        )
        conn.start()
        self._connections[server_name] = conn
        return conn

    def call_tool(self, server_name: str, tool_name: str, arguments: dict = None) -> dict:
        """Route a tool call to the appropriate server.

        Returns:
            dict with "success", "content", "error" keys.
        """
        conn = self.get_connection(server_name)
        if conn is None:
            return {"success": False, "content": [], "error": f"MCP server '{server_name}' not available"}
        return conn.call_tool(tool_name, arguments)

    def get_tools_for_server(self, server_name: str) -> list:
        """Get tool schemas for a specific server (lazy-starts if needed)."""
        conn = self.get_connection(server_name)
        if conn is None:
            return []
        return conn.list_tools()

    def get_all_mcp_tools(self) -> dict:
        """Get tools from all configured servers.

        Returns:
            {server_name: [tool_schema, ...]}
        """
        result = {}
        for name in self._config:
            tools = self.get_tools_for_server(name)
            if tools:
                result[name] = tools
        return result

    def build_tool_name_map(self, servers: list = None) -> dict:
        """Build a mapping of tool_name -> server_name for routing.

        Args:
            servers: Optional list of server names to include.
                     If None, includes all configured servers.

        Returns:
            {tool_name: server_name}
        """
        mapping = {}
        server_names = servers if servers is not None else list(self._config.keys())
        for name in server_names:
            if name not in self._config:
                continue
            tools = self.get_tools_for_server(name)
            for tool in tools:
                tool_name = tool.get("name", "")
                if tool_name:
                    mapping[tool_name] = name
        return mapping

    def format_tools_as_prompt(self, server_name: str, categories: list = None) -> str:
        """Format a server's tools as prompt text for injection into agent context.

        Args:
            server_name: Which MCP server to format tools for
            categories: Optional filter — only include tools whose name starts with
                       one of these prefixes, or whose category matches.
                       If None, include all tools.

        Returns:
            Formatted prompt text describing available MCP tools.
        """
        tools = self.get_tools_for_server(server_name)
        if not tools:
            return ""

        # Filter by category if specified
        if categories:
            filtered = []
            for tool in tools:
                name = tool.get("name", "")
                # Match by prefix (e.g. "performance" matches "performance_start_trace")
                if any(name.startswith(cat) for cat in categories):
                    filtered.append(tool)
                    continue
                # Match by explicit category field if present
                tool_cat = tool.get("category", "")
                if tool_cat in categories:
                    filtered.append(tool)
            tools = filtered

        if not tools:
            return ""

        lines = []
        lines.append(f"## MCP Tools ({server_name})")
        lines.append("")
        lines.append("These tools are provided by an external MCP server. Call them the same way as built-in tools:")
        lines.append('put {"tool": "<name>", "args": {...}} in your METADATA tool_calls array.')
        lines.append("")

        for tool in tools:
            name = tool.get("name", "unknown")
            desc = tool.get("description", "No description")
            # Truncate long descriptions for prompt economy
            if len(desc) > 200:
                desc = desc[:197] + "..."
            lines.append(f"- **{name}**: {desc}")

            # Include input schema summary (parameter names and types)
            schema = tool.get("inputSchema", {})
            properties = schema.get("properties", {})
            required = schema.get("required", [])
            if properties:
                params = []
                for pname, pinfo in properties.items():
                    ptype = pinfo.get("type", "any")
                    req_mark = " (required)" if pname in required else ""
                    pdesc = pinfo.get("description", "")
                    if len(pdesc) > 80:
                        pdesc = pdesc[:77] + "..."
                    param_str = f"  - {pname}: {ptype}{req_mark}"
                    if pdesc:
                        param_str += f" — {pdesc}"
                    params.append(param_str)
                lines.extend(params)
            lines.append("")

        return "\n".join(lines)

    def stop_all(self):
        """Shut down all active MCP server connections."""
        for name, conn in self._connections.items():
            conn.stop()
        self._connections.clear()
        print("[MCPManager] All connections stopped.")