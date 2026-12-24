"""Runs the Python MCP tools (mcp-server/health4ai/tools.py) for the parity test.

Usage: python run_python.py <mcp-server dir> '<json list of [tool, kwargs]>' | list_tools
Reads DATABASE_URL, HEALTHKIT_USER_ID and HEALTH4AI_TZ from the environment and prints one JSON
list of results, in call order.
"""
import json
import sys

sys.path.insert(0, sys.argv[1])
from health4ai import tools  # noqa: E402  (reads its env at import)

if sys.argv[2] == "list_tools":
    # [[name, description], ...] exactly as FastMCP advertises them.
    import asyncio
    from health4ai.server import mcp

    print(json.dumps([[t.name, t.description] for t in asyncio.run(mcp.list_tools())]))
    sys.exit()

results = []
for name, kwargs in json.loads(sys.argv[2]):
    results.append(getattr(tools, name)(**kwargs))
print(json.dumps(results, default=str))
