# StreamDown

C++/QML streaming Markdown rendering library for Steer Thinking sheets.

## Layout

- `StreamDown::Core` (`include/streamdown/types.h`, `parser.h`, `renderer.h`; `src/*.cpp`):
  cmark-gfm 0.29.0.13 parsing, AST→Qt Rich Text HTML renderer (raw HTML escaped,
  link scheme allowlist, remote images blocked by default, `breaks`, GFM tables /
  strikethrough / tasklists, inline math `data-tex` placeholders + `InlineMathToken`
  offsets), and a frozen-block-chain/tail incremental parser. No dependency on
  Steer/QuickTex/MathDoc.
  - Frozen top-level block chain + growing tail; blank-line freeze with container
    group freeze; simple flat lists / GFM tables append incrementally at
    item/row granularity (O(1) per appended item/row; `streamdown_bench` 2000
    items / 500 rows stay ~0.01–0.03 ms/frame).
  - Link reference definitions fall back to full-document reparse (later
    definitions can resolve earlier links); RFC/spec streaming equivalence is
    regression-tested against cmark-gfm's `spec.txt` (672 examples) plus fuzz.
  - Thresholds: tail blocks over `maxTailRenderBytes` (256 KiB) skip synchronous
    RichText render (`BlockStatus::Deferred`, plain text while streaming);
    `StreamDocument` renders them off-thread via `QThreadPool` (debounced) and
    renders final RichText on `finishStreaming()`; `ParseLimits` errors surface
    as `truncated`/`errorString` + UI notice, never silently dropping text.
- `StreamDown::Quick` (`include/streamdown/document.h`, `qml/*.qml`):
  `StreamDocument` QAbstractListModel + QML module `StreamDown`
  (`StreamMarkdown`, `StreamBlockView`, generic Text/Code/Math blocks, and
  `StreamRichText` — a `Text` for static Markdown: `markdown` in, rich text out
  via the stateless `StreamRenderer` singleton
  (`renderHtml(markdown, breaks, allowRemoteImages)` → core renderer, no model),
  raw HTML escaped as literal text, links via the inherited `linkActivated`;
  all three inputs are captured by the `text` binding so toggling re-renders).
  Host apps inject theme/code/math/fence components. No JSON string payloads
  for structured data.

## Host integration

- `TranscriptRowModel` owns two `StreamDocument`s per assistant row
  (`thoughts`/`text`); `TranscriptStore` deltas call `appendText` → document
  append directly.
- `TranscriptViewportModel` flattens row×block into viewport entries (non-assistant
  rows passthrough; assistant rows expand to `thinkingHead`, block entries,
  streaming caret, actions); `TranscriptView`'s outer ListView virtualizes at
  block granularity and exposes `itemIndexForRow` / `anchorIndexForRow` /
  `itemIndexForRowEntry` / `blockIndexForRow` helpers.
- `ThinkingSheet` toggles row documents via
  `TranscriptRowModel::setStreamActive(shown && window.active)`; hidden sheets
  buffer deltas without parsing or emitting model signals.
- `Steer/thinking/StreamHost*.qml` injects `MathDoc.setHtml` (inline math
  `data-tex` spans through `StreamSelectableTextEdit` with copy/cut math rebuild
  and cross-block selection drag), QuickTex `MathBlock`, `CodeCard`/TsHighlighter,
  and theme tokens. Truncated documents show a visible notice in assistant rows.
- Raw HTML is always escaped as literal text. QuickIdea's hover/signature popups
  and Markdown preview render inline content through `StreamRichText` (block
  layout stays with `MarkdownDocument`). The former `MarkdownCompat` +
  `Text.MarkdownText` bridge, `ThinkingCard`, `StreamMathText` and the old
  `MarkdownBlocks`/`MarkdownSplit`/`MathRichText` paths are removed.

## Build & tests

```sh
cmake --build build --target streamdown_core_test streamdown_bench
QT_QPA_PLATFORM=offscreen ./build/libs/streamdown/streamdown_core_test
sh script/run-streamdown-spec.sh        # 672 official spec.txt examples (STREAMDOWN_SPEC_TXT overrides path)
QT_QPA_PLATFORM=offscreen ./build/streamdown_bench
sh script/run-qml-tests.sh
```

## Automated performance bench

```sh
python3 script/bench-streamdown.py --mode realistic --hidden --timeout 60
python3 script/bench-streamdown.py --mode stress --timeout 60
# Rune-aligned cadence: ~50KB / 128B / 8ms; real GPU window + Release build:
python3 script/bench-streamdown.py --build-dir build-release --gpu --mode rune50k --timeout 60
# optional: --build-dir DIR, --platform offscreen|cocoa, --hidden, --reduce-motion,
#           --max-cpu, --max-frame-ms
```

See `.pi/artifacts/streamdown-lib-design.md` §13 for measured numbers and the
Rune comparison caveats.

## Known limitations

- RichText layout/render still goes through Qt Quick `Text.RichText` / `TextEdit`
  / `QTextDocument` (HarfBuzz/QTextLayout CPU shaping); no custom QSGTextNode or
  retained-paint text engine like Rune's GPU renderer.
- List/table item freezing fast path covers simple flat lists and simple GFM
  tables; complex containers (loose/nested/continuation lists, tables with
  exotic escapes) fall back to whole-container parsing.
