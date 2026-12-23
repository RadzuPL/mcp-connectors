#!/bin/sh
set -e
# Build the Basic Auth header from separate variables instead of a
# pre-encoded secret - avoids manual base64 encoding and the risk of a
# truncated or duplicated character when pasting one in by hand.
AUTH="Basic $(printf '%s:%s' "$GLANCES_USER" "$GLANCES_PASSWORD" | base64 -w0)"

# GLANCES_MCP_URL is the current name; GLANCES_SSE_URL still works.
URL="${GLANCES_MCP_URL:-$GLANCES_SSE_URL}"

# Glances 5 serves streamable HTTP at /mcp and the legacy SSE at /mcp/sse;
# Glances 4 only has SSE. The URL says which one is meant.
case "$URL" in
  */sse | */sse/) TRANSPORT=sse ;;
  *) TRANSPORT=streamablehttp ;;
esac

exec mcp-proxy --transport "$TRANSPORT" --headers Authorization "$AUTH" "$URL"
