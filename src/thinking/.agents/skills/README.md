# Vendored agent skills

Third-party skills kept in-tree so every agent working on this repo
(, Claude Code, Copilot, Codex, …) can read the same guidance.

## `modern-cpp`

- Upstream: <https://github.com/trailofbits/skills/tree/main/plugins/modern-cpp>
- Pinned commit: `123037ec8aed26f0d86327cc39137ee5043e5deb` (2026-09-16)
- Plugin version: `1.0.2`
- License: CC-BY-SA-4.0 — see [LICENSE](LICENSE).

C++20/23/26 idiom guidance with a security emphasis from Trail of Bits:
anti-pattern replacements, compiler hardening, sanitizers, and safe idioms
organized by vulnerability class. Conceptual — read-only guidance, no scripts.

| File | Contents |
| --- | --- |
| `SKILL.md` | When to use, tiered feature table, core guidance |
| `references/anti-patterns.md` | 30+ legacy→modern replacements with rationale |
| `references/compiler-hardening.md` | GCC/Clang hardening flags, hardened libc++, sanitizers |
| `references/safe-idioms.md` | Idioms by vulnerability class |
| `references/cpp20-features.md` | Concepts, ranges, `span`, `format`, coroutines, `<=>` |
| `references/cpp23-features.md` | `expected`, `print`, deducing `this`, `flat_map` |
| `references/cpp26-features.md` | Reflection, contracts, `std::execution` |

Files below `modern-cpp/` are copied verbatim from upstream and are **not**
modified locally. Do not edit them in place: patch upstream or re-vendor on
upgrade.

## Upgrading

```bash
# replace <sha> with the desired upstream commit
for f in SKILL.md references/anti-patterns.md references/compiler-hardening.md \
         references/cpp20-features.md references/cpp23-features.md \
         references/cpp26-features.md references/safe-idioms.md; do
  mkdir -p ".agents/skills/modern-cpp/$(dirname "$f")"
  curl -sfL "https://raw.githubusercontent.com/trailofbits/skills/<sha>/plugins/modern-cpp/skills/modern-cpp/$f" \
    -o ".agents/skills/modern-cpp/$f"
done
curl -sfL "https://raw.githubusercontent.com/trailofbits/skills/<sha>/LICENSE" \
  -o .agents/skills/LICENSE
```

Update the pinned commit here when re-vendoring.