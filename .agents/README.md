# Agent configuration (repo level)

Tool-agnostic home for agent assets, so  / Codex / Claude Code / Copilot
all read the same files.

| Path | Purpose |
| --- | --- |
| `skills/` | Qt AI Skills vendored from upstream — see [skills/README.md](skills/README.md) |
| `mcp.json` | Project-scope MCP servers |

## MCP servers

 reads `<repo>/.agents/mcp.json` as the workspace-scope **fallback**
top-level `mcpServers` map. Caveat: if a workspace `./config.json` ever
defines `mcp.servers`, this file is ignored entirely for that scope — keep MCP
definitions here *or* there, not both. User-scope config
(`~/./cli/config.json`) overrides same-named workspace servers.

### `qt-docs` — Qt documentation

Hosted Streamable HTTP server, no local process:

```json
"qt-docs": { "type": "http", "url": "https://qt-docs-mcp.qt.io/mcp" }
```

Tools: `qt_documentation_search`, `qt_documentation_read`. Requires outbound
HTTPS to `qt-docs-mcp.qt.io` only. Commercial use is subject to the
[Qt AI Services Terms](https://www.qt.io/terms-conditions/ai-services-2025-06);
the bundled skills themselves are BSD-3-Clause.

### Removed: `qmlpreview` (QML Live Preview MCP)

Evaluated 2026-11-26 and dropped: the `QmlPreviewMcpServer` host binary ships
only with the Qt Online Installer component *Agentic Development Tools → QML
Live Preview for AI Agents* (Qt 6.12+), while this machine builds against
Homebrew Qt — the `qmlpreview` CLI it provides is not an MCP host. Revisit only
if we move the toolchain to an Online Installer Qt tree; the wiring would be a
stdio server entry here plus a dev-only `QT_QML_DEBUG` compile definition.
