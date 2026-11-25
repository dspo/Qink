# Vendored Qt agent skills

Third-party skills kept in-tree so every agent working on this repo
(, Claude Code, Copilot, Codex, …) can read the same guidance.

- Upstream: <https://github.com/TheQtCompanyRnD/agent-skills>
- Pinned commit: `dce029506599e3a01bd628d106b005b37c17f525` (2026-11-24)
- License: `LicenseRef-Qt-Commercial OR BSD-3-Clause` — see [LICENSE](LICENSE).
  The BSD-3-Clause option is compatible with this project's licensing
  constraints (no copyleft).

## Contents

Files below this directory are copied verbatim from upstream `skills/`
and are **not** modified locally. Do not edit them in place: patch
upstream or re-vendor on upgrade.

| Skill | Type | Use |
| --- | --- | --- |
| `qt-qml` | Conceptual | QML semantics, bindings, scoping, modules, JS interop |
| `qt-cmake-project` | Conceptual | Qt 6 CMake project setup, QML modules, resources |
| `qt-ui-design` | Conceptual | Layout, navigation, UX review for desktop/embedded |
| `qt-canvas2d` | Conceptual | Canvas2D (Qt 6.12+, Canvas Painter) drawing |
| `qt-qml-review` | Review | QML lint (48+ rules) + deep review |
| `qt-cpp-review` | Review | Qt C++ lint + deep review |
| `qt-qml-docs` / `qt-cpp-docs` | Process | Generate Markdown API docs from sources |
| `qt-qml-test` | Process | Generate Qt Quick Test `tst_*.qml` cases |
| `qt-qml-test-run` | Tool | Build/run `qmltestrunner`, parse JUnit, write report |
| `qt-qml-profiler` | Tool | Run `qmlprofiler`, parse `.qtd` traces |
| `qt-figma-token-extraction` | Process | Figma design tokens → QML singletons |
| `qt-figma-component-generation` | Process | Figma components → QML controls |

## Upgrading

```bash
git clone --depth 1 https://github.com/TheQtCompanyRnD/agent-skills /tmp/agent-skills
rm -rf .agents/skills/qt-* .agents/skills/LICENSE
cp -R /tmp/agent-skills/skills/. .agents/skills/
cp /tmp/agent-skills/LICENSE .agents/skills/LICENSE
```

Update the pinned commit above afterwards.

## Not vendored

- `agents/cpp-review-agent.md`, `agents/qml-review-agent.md` — the review
  skills read them when present and otherwise fall back to the
  general-purpose agent.
- `mcp/qt-documentation-mcp`, `mcp/qml-live-preview-mcp` — MCP servers,
  configured per-tool rather than copied here.
