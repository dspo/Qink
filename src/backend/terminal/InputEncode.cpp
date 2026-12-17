#include "InputEncode.h"

#include "GhosttyVt.h"

#include <vector>

namespace InputEncode {

uint8_t modsFromKey(const KeyInput &input)
{
    uint8_t mods = 0;
    if (input.shift)
        mods |= GHOSTTY_MODS_SHIFT;
    if (input.ctrl)
        mods |= GHOSTTY_MODS_CTRL;
    if (input.alt)
        mods |= GHOSTTY_MODS_ALT;
    if (input.cmd)
        mods |= GHOSTTY_MODS_SUPER;
    return mods;
}

uint8_t modsFromMouse(const MouseInput &input)
{
    uint8_t mods = 0;
    if (input.shift)
        mods |= GHOSTTY_MODS_SHIFT;
    if (input.ctrl)
        mods |= GHOSTTY_MODS_CTRL;
    if (input.alt)
        mods |= GHOSTTY_MODS_ALT;
    if (input.cmd)
        mods |= GHOSTTY_MODS_SUPER;
    return mods;
}

std::string encodePaste(bool bracketed, const std::string &text)
{
    if (text.empty())
        return {};
    std::string mutableIn = text;
    std::vector<char> out(text.size() + 32);
    size_t written = 0;
    GhosttyResult rc = ghostty_paste_encode(
        mutableIn.data(), mutableIn.size(), bracketed,
        out.data(), out.size(), &written);
    if (rc == GHOSTTY_OUT_OF_SPACE && written > out.size()) {
        mutableIn = text;
        out.assign(written + 16, '\0');
        rc = ghostty_paste_encode(mutableIn.data(), mutableIn.size(), bracketed,
            out.data(), out.size(), &written);
    }
    if (rc == GHOSTTY_SUCCESS && written <= out.size())
        return std::string(out.data(), written);
    return {};
}

bool isPasteSafe(const std::string &text)
{
    return ghostty_paste_is_safe(text.data(), text.size());
}

} // namespace InputEncode
