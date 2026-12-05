#!/usr/bin/env bash
set -euo pipefail
BASE="${1:-http://localhost:8787}"
echo "Health:"
curl -fsS "$BASE/health"
echo
echo
echo "MCP endpoint requires Authorization and an MCP JSON-RPC client."
echo "Use MCP Inspector and connect to: $BASE/mcp"
