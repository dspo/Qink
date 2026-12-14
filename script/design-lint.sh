#!/bin/sh
# Design-language conformance gate: visual single-source (@steer/theme /
# @steer/icons) means consumers carry no raw color/size literals. Exits 1 on
# any violation; --report prints counts and exits 0 for migration windows.
#
# Scope: the QML shell and codespace-app. pi-app is exempt — its session page
# carries its own design system (docs/pi-app-v2-design.md), so the web
# categories below do not scan it.
#
# Categories:
#   1. Raw hex in Steer/**/*.qml (whitelist: generated Theme.qml, TitleBar
#      traffic-light trio — macOS window controls are platform colors).
#   2. Glyph-like Unicode in any QML string literal — covers text: bindings
#      and helper return values alike (typographic marks such as ⇥ ❝ ◇ are
#      not in the set; comment lines are exempt).
#   3. Arbitrary text-[Npx] font sizes in codespace-app.
#   4. Bare hex in codespace-app (CSS custom-property declaration lines and
#      the file-icon domain ledger are exempt; tests are exempt).
#   5. Numeric inline fontSize in codespace-app (sizes come from type tokens).
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
LC_ALL=en_US.UTF-8
export LC_ALL

# Exact hex lengths only: issue refs like #12416 (5 digits) are not colors.
HEX='#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})([^0-9a-fA-F]|$)'
GLYPHS='✓✔✕✖×↑↓←→▸▾○●⊘⟲↻⚙✎⌕◐'

fail=0
report() {
    label=$1
    matches=$2
    count=$(printf '%s' "$matches" | grep -c . || true)
    printf '%s: %s\n' "$label" "$count"
    if [ "$count" -gt 0 ]; then
        printf '%s\n' "$matches" | head -5 | sed 's/^/    /'
        fail=1
    fi
}

qml_hex=$(grep -rEn "$HEX" Steer --include='*.qml' 2>/dev/null \
    | grep -v '^Steer/Theme.qml:' \
    | grep -vE '^Steer/TitleBar\.qml:[0-9]+:.*(#ff5f57|#febc2e|#28c840)' \
    | grep -vE ':[0-9]+:[[:space:]]*(//|\*|/\*)' || true)

qml_glyphs=$(grep -rEn "(\"[^\"]*[$GLYPHS][^\"]*\"|'[^']*[$GLYPHS][^']*')" Steer --include='*.qml' 2>/dev/null \
    | grep -vE ':[0-9]+:[[:space:]]*(//|\*|/\*)' || true)

web_sizes=$(grep -rEn 'text-\[[0-9.]+px\]' codespace-app/src 2>/dev/null \
    | grep -vE '\.test\.(ts|tsx):' || true)

web_hex=$(grep -rEn "$HEX" codespace-app/src \
    --include='*.ts' --include='*.tsx' --include='*.css' 2>/dev/null \
    | grep -vE ':[0-9]+:[[:space:]]*--[a-zA-Z0-9_-]+:' \
    | grep -vE '^codespace-app/src/file-icon\.ts:' \
    | grep -vE '\.test\.(ts|tsx):' \
    | grep -vE ':[0-9]+:[[:space:]]*(//|\*|/\*)' || true)

web_fontsize=$(grep -rEn 'fontSize: *[0-9]' codespace-app/src \
    --include='*.ts' --include='*.tsx' 2>/dev/null \
    | grep -vE '\.test\.(ts|tsx):' || true)

if [ "$1" = "--report" ]; then
    echo "design-lint (report-only):"
    fail=0
else
    echo "design-lint:"
fi
report "QML raw hex (outside generated Theme.qml / TitleBar traffic lights)" "$qml_hex"
report "QML glyph Unicode in string literals" "$qml_glyphs"
report "web text-[Npx] arbitrary sizes" "$web_sizes"
report "web bare hex (declarations / file-icon ledger / tests exempt)" "$web_hex"
report "web numeric inline fontSize" "$web_fontsize"
[ "$1" = "--report" ] && exit 0
exit $fail