#!/usr/bin/env python3
"""Starts the built image's MCP server, talks to it over stdio and checks that mutating
tools are refused. Usage: python3 unifi/test-smoke.py <image> gates|read-only

No controller is needed. The server waits for a controller connection BEFORE it checks the
policy, so the launcher below only fakes "connected"; everything else is the shipped code.
A call that got past the policy would fail on the missing controller and the test with it."""
import json, queue, subprocess, sys, threading, time

image = sys.argv[1]
mode = sys.argv[2]
LAUNCHER = """
from unifi_network_mcp import runtime
async def connected(*args, **kwargs):
    return True
runtime.connection_manager.ensure_connected = connected
from unifi_network_mcp.main import main
main()
"""
env = {
    "UNIFI_NETWORK_HOST": "127.0.0.1", "UNIFI_NETWORK_USERNAME": "smoke",
    "UNIFI_NETWORK_PASSWORD": "smoke", "UNIFI_NETWORK_VERIFY_SSL": "false",
}
if mode == "gates":  # what the connector's README tells you to set
    env.update({f"UNIFI_POLICY_NETWORK_{a}": "false" for a in ("CREATE", "UPDATE", "DELETE")})
    expected = "disabled by policy"
else:
    env["UNIFI_NETWORK_READ_ONLY"] = "true"
    expected = "read-only mode"
cmd = ["docker", "run", "-i", "--rm", "--entrypoint", "python"]
for k, v in env.items():
    cmd += ["-e", f"{k}={v}"]
p = subprocess.Popen(cmd + [image, "-c", LAUNCHER], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
replies = queue.Queue()
threading.Thread(target=lambda: [replies.put(l) for l in p.stdout], daemon=True).start()

def send(msg):
    p.stdin.write(json.dumps(msg) + "\n")
    p.stdin.flush()

def request(i, method, params, timeout=120):
    send({"jsonrpc": "2.0", "id": i, "method": method, "params": params})
    end = time.time() + timeout
    while time.time() < end:
        try:
            line = replies.get(timeout=1)
        except queue.Empty:
            if p.poll() is not None:
                sys.exit(f"FAIL server exited with {p.returncode}")
            continue
        try:
            m = json.loads(line)
        except ValueError:
            continue
        if m.get("id") == i:
            return m
    sys.exit(f"FAIL timeout on {method}")

try:
    r = request(1, "initialize", {"protocolVersion": "2025-03-26", "capabilities": {},
                                  "clientInfo": {"name": "smoke", "version": "0"}})
    assert "result" in r, r
    print("PASS initialize", r["result"]["serverInfo"].get("version"))
    send({"jsonrpc": "2.0", "method": "notifications/initialized"})
    tools = request(2, "tools/list", {})["result"]["tools"]
    names = [t["name"] for t in tools]
    print("PASS tools/list", names)
    for n in ("unifi_tool_index", "unifi_execute", "unifi_load_tools"):
        assert n in names, f"missing meta-tool {n}"
    print("PASS meta-tools present")
    idx = request(3, "tools/call", {"name": "unifi_tool_index", "arguments": {}})
    text = json.dumps(idx)
    import re
    found = sorted(set(re.findall(r"unifi_(?:create|update|delete)_[a-z0-9_]+", text)))
    print("MUTATING TOOLS IN INDEX", len(found))
    # Well-formed arguments, so the call gets past validation and reaches the gate.
    calls = {
        "unifi_create_network": {"network_data": {"name": "smoke", "purpose": "corporate"}},
        "unifi_update_network": {"network_id": "x", "update_data": {"name": "smoke"}},
        "unifi_delete_ips_suppression": {"signature_id": 1},
        "unifi_create_firewall_policy": {"policy_data": {"name": "smoke"}},
    }
    for i, (tool, args) in enumerate(calls.items(), 10):
        assert tool in found, f"tool gone upstream: {tool}"
        res = request(i, "tools/call", {"name": "unifi_execute",
                      "arguments": {"tool": tool, "arguments": {**args, "confirm": True}}})
        print("MUTATE", tool, json.dumps(res)[:700])
        assert expected in json.dumps(res), f"{tool} was not refused ({expected})"
    print(f"PASS {len(calls)} mutating tools refused: {expected}")
finally:
    p.kill()
