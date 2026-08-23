"""
Probe: verify that gevent monkey-patched subprocess.Popen supports
bidirectional pipe I/O with exact-byte reads (Content-Length framing)
from within greenlets, without blocking other greenlets.

Reproduces the pattern needed for MCP client communication:
- Reader greenlet: reads Content-Length header + exact body bytes from stdout
- Writer greenlet: writes Content-Length framed JSON-RPC to stdin
- Counter greenlet: proves cooperative yield (not OS-level blocking)

Usage: python tests/test_mcp_pipe_probe.py
"""

import sys
import os

# === Step 1: monkey.patch_all() — same as main.py line 6 ===
from gevent import monkey
monkey.patch_all()

import gevent
import subprocess
import json
import time

# === Step 2: The echo subprocess (simulates MCP server) ===
# It reads Content-Length framed messages from stdin, echoes them back on stdout.
ECHO_SERVER_CODE = r'''
import sys
import os

def read_frame():
    """Read a Content-Length framed message from stdin."""
    # Read headers until empty line
    content_length = None
    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            return None  # EOF
        line = line.strip()
        if line == b'':
            break
        if line.lower().startswith(b'content-length:'):
            content_length = int(line.split(b':')[1].strip())
    
    if content_length is None:
        return None
    
    # Read exact bytes
    body = b''
    while len(body) < content_length:
        chunk = sys.stdin.buffer.read(content_length - len(body))
        if not chunk:
            return None  # EOF
        body += chunk
    return body

def write_frame(data: bytes):
    """Write a Content-Length framed message to stdout."""
    header = f"Content-Length: {len(data)}\r\n\r\n".encode()
    sys.stdout.buffer.write(header + data)
    sys.stdout.buffer.flush()

# Main loop: read frame, echo it back
while True:
    msg = read_frame()
    if msg is None:
        break
    write_frame(msg)
'''

# === Step 3: Frame helpers (same protocol MCP uses) ===
def encode_frame(obj: dict) -> bytes:
    """Encode a dict as a Content-Length framed JSON message."""
    body = json.dumps(obj).encode('utf-8')
    header = f"Content-Length: {len(body)}\r\n\r\n".encode()
    return header + body

def read_frame_from_pipe(pipe) -> dict:
    """Read a Content-Length framed JSON message from a pipe (file object).
    This is the critical function — uses readline() for header, read(n) for body.
    """
    content_length = None
    while True:
        line = pipe.readline()
        if not line:
            raise EOFError("Pipe closed")
        line = line.strip()
        if line == b'':
            break
        if line.lower().startswith(b'content-length:'):
            content_length = int(line.split(b':')[1].strip())
    
    if content_length is None:
        raise ValueError("No Content-Length header found")
    
    # EXACT BYTE READ — this is what we're testing
    body = b''
    while len(body) < content_length:
        chunk = pipe.read(content_length - len(body))
        if not chunk:
            raise EOFError("Pipe closed during body read")
        body += chunk
    
    return json.loads(body.decode('utf-8'))

# === Step 4: Run the experiment ===
def main():
    print("[Probe] Starting echo subprocess...")
    proc = subprocess.Popen(
        [sys.executable, "-c", ECHO_SERVER_CODE],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    print(f"[Probe] Subprocess PID: {proc.pid}")
    print(f"[Probe] Popen class: {type(proc)}")
    print(f"[Probe] stdout type: {type(proc.stdout)}")
    
    results = {"received": [], "counter": 0, "errors": []}
    
    # --- Reader greenlet: reads responses from stdout ---
    def reader():
        try:
            for i in range(5):
                msg = read_frame_from_pipe(proc.stdout)
                results["received"].append(msg)
                print(f"[Reader] Got response #{i+1}: {msg}")
        except Exception as e:
            results["errors"].append(f"Reader error: {e}")
            print(f"[Reader] ERROR: {e}")
    
    # --- Writer greenlet: sends requests to stdin ---
    def writer():
        try:
            for i in range(5):
                request = {"jsonrpc": "2.0", "id": i+1, "method": "tools/call", "params": {"name": f"test_tool_{i+1}"}}
                frame = encode_frame(request)
                proc.stdin.write(frame)
                proc.stdin.flush()
                print(f"[Writer] Sent request #{i+1}")
                gevent.sleep(0.05)  # Small delay between writes
        except Exception as e:
            results["errors"].append(f"Writer error: {e}")
            print(f"[Writer] ERROR: {e}")
    
    # --- Counter greenlet: proves other greenlets aren't blocked ---
    def counter():
        start = time.time()
        while time.time() - start < 3.0:
            results["counter"] += 1
            gevent.sleep(0.01)
    
    # Spawn all three
    reader_g = gevent.spawn(reader)
    writer_g = gevent.spawn(writer)
    counter_g = gevent.spawn(counter)
    
    # Wait for reader and writer to finish (with timeout)
    done = gevent.joinall([reader_g, writer_g], timeout=10.0)
    
    # Let counter run a bit more then kill it
    gevent.sleep(0.1)
    counter_g.kill()
    
    # === Step 5: Report ===
    print("\n" + "="*60)
    print("[Probe] RESULTS")
    print("="*60)
    print(f"  Messages sent:     5")
    print(f"  Messages received: {len(results['received'])}")
    print(f"  Counter ticks:     {results['counter']} (proves cooperative yield)")
    print(f"  Errors:            {results['errors'] if results['errors'] else 'None'}")
    
    # Verify correctness
    success = True
    if len(results["received"]) != 5:
        print(f"  FAIL: Expected 5 responses, got {len(results['received'])}")
        success = False
    else:
        for i, msg in enumerate(results["received"]):
            expected_id = i + 1
            if msg.get("id") != expected_id:
                print(f"  FAIL: Response #{i+1} has id={msg.get('id')}, expected {expected_id}")
                success = False
    
    if results["counter"] < 10:
        print(f"  FAIL: Counter only ticked {results['counter']} times — greenlets may be blocking")
        success = False
    
    if results["errors"]:
        success = False
    
    if success:
        print("\n  ✓ ALL CHECKS PASSED")
        print("  Conclusion: gevent-patched Popen supports bidirectional")
        print("  Content-Length framed I/O from greenlets. read(n) yields")
        print("  cooperatively. Other greenlets are not blocked.")
    else:
        print("\n  ✗ EXPERIMENT FAILED — see errors above")
    
    # Cleanup
    proc.stdin.close()
    proc.terminate()
    proc.wait(timeout=5)
    print(f"\n[Probe] Subprocess terminated. Exit code: {proc.returncode}")
    
    return 0 if success else 1

if __name__ == "__main__":
    sys.exit(main())