#!/usr/bin/env python3
"""Starts the built image's MCP server (no controller needed) with the read-only policy
gates and talks to it over stdio. Usage: python3 unifi/test-smoke.py <image>"""
import json, queue, subprocess, sys, threading, time

image = sys.argv[1]
env = {
    "UNIFI_NETWORK_HOST": "127.0.0.1", "UNIFI_NETWORK_USERNAME": "smoke",
    "UNIFI_NETWORK_PASSWORD": "smoke", "UNIFI_NETWORK_VERIFY_SSL": "false",
    "UNIFI_POLICY_NETWORK_CREATE": "false", "UNIFI_POLICY_NETWORK_UPDATE": "false",
    "UNIFI_POLICY_NETWORK_DELETE": "false",
}
cmd = ["docker", "run", "-i", "--rm", "--entrypoint", "unifi-network-mcp"]
for k, v in env.items():
    cmd += ["-e", f"{k}={v}"]
p = subprocess.Popen(cmd + [image], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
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
    print("PASS initialize", r["result"].get("serverInfo"))
    send({"jsonrpc": "2.0", "method": "notifications/initialized"})
    tools = request(2, "tools/list", {})["result"]["tools"]
    names = [t["name"] for t in tools]
    print("TOOLS", names)
    for n in ("unifi_tool_index", "unifi_execute", "unifi_load_tools"):
        assert n in names, f"missing meta-tool {n}"
    print("PASS meta-tools present")
    idx = request(3, "tools/call", {"name": "unifi_tool_index", "arguments": {}})
    text = json.dumps(idx)
    import re
    found = sorted(set(re.findall(r"unifi_(?:create|update|delete)_[a-z0-9_]+", text)))
    print("MUTATING", len(found), found[:60])
    for i, tool in enumerate([t for t in ("unifi_create_network", "unifi_update_network",
                              "unifi_delete_ips_suppression", "unifi_create_firewall_policy") if t in found], 10):
        res = request(i, "tools/call", {"name": "unifi_execute",
                      "arguments": {"tool": tool, "arguments": {"confirm": True}}})
        print("MUTATE", tool, json.dumps(res)[:600])
finally:
    p.kill()
