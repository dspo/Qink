#!/bin/sh
# Run streamdown core tests against cmark-gfm's official CommonMark + GFM
# spec.txt (672 examples: reset/source roundtrip/no raw script/streaming
# equivalence). Locates spec.txt from STREAMDOWN_SPEC_TXT or the sibling
# vcpkg buildtrees checkout.
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
SPEC=${STREAMDOWN_SPEC_TXT:-}
if [ -z "$SPEC" ]; then
    for cand in "$ROOT"/../Steer.app.vcpkg/buildtrees/cmark-gfm/src/*/test/spec.txt \
                "$ROOT"/../../Steer.app.vcpkg/buildtrees/cmark-gfm/src/*/test/spec.txt; do
        if [ -f "$cand" ]; then SPEC=$cand; break; fi
    done
fi
if [ -z "$SPEC" ] || [ ! -f "$SPEC" ]; then
    echo "streamdown spec: spec.txt not found (set STREAMDOWN_SPEC_TXT)" >&2
    exit 2
fi
QT_QPA_PLATFORM=offscreen STREAMDOWN_SPEC_TXT="$SPEC" \
    "$ROOT/build/libs/streamdown/streamdown_core_test"
