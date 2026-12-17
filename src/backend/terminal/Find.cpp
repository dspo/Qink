#include "Find.h"

#include <algorithm>
#include <vector>

namespace FindUtil {

GhosttySearchOption stepOption(bool older) {
    return older ? GHOSTTY_SEARCH_OPT_SELECT_NEXT : GHOSTTY_SEARCH_OPT_SELECT_PREV;
}

std::optional<FindView> buildFindView(GhosttyTerminalRaw term, GhosttySearch search, uint16_t cols,
                                      uint16_t rows) {
    if (!term || !search) return std::nullopt;
    ghostty_search_feed(search);
    FindView view;
    size_t total = 0;
    if (ghostty_search_get(search, GHOSTTY_SEARCH_DATA_TOTAL_MATCHES, &total) != GHOSTTY_SUCCESS)
        return std::nullopt;
    view.total = total;
    size_t selectedIdx = 0;
    if (ghostty_search_get(search, GHOSTTY_SEARCH_DATA_SELECTED_INDEX, &selectedIdx) ==
        GHOSTTY_SUCCESS)
        view.selected = selectedIdx;

    auto bounds = [&](const GhosttySelection &sel, uint16_t *c1, uint32_t *r1, uint16_t *c2,
                      uint32_t *r2) -> bool {
        GhosttyPointCoordinate a{};
        GhosttyPointCoordinate b{};
        if (ghostty_terminal_point_from_grid_ref(term, &sel.start, GHOSTTY_POINT_TAG_VIEWPORT,
                                                 &a) != GHOSTTY_SUCCESS)
            return false;
        if (ghostty_terminal_point_from_grid_ref(term, &sel.end, GHOSTTY_POINT_TAG_VIEWPORT, &b) !=
            GHOSTTY_SUCCESS)
            return false;
        *c1 = a.x;
        *r1 = a.y;
        *c2 = b.x;
        *r2 = b.y;
        return true;
    };

    std::optional<std::pair<uint16_t, uint32_t>> chosenStart;
    std::optional<std::pair<uint16_t, uint32_t>> chosenEnd;
    GhosttySelection chosen = GHOSTTY_INIT_SIZED(GhosttySelection);
    if (ghostty_search_get(search, GHOSTTY_SEARCH_DATA_SELECTED_MATCH, &chosen) ==
        GHOSTTY_SUCCESS) {
        uint16_t ac = 0, bc = 0;
        uint32_t ar = 0, br = 0;
        if (bounds(chosen, &ac, &ar, &bc, &br)) {
            chosenStart = std::pair{ac, ar};
            chosenEnd = std::pair{bc, br};
        }
    }

    GhosttySelectionBuffer buf{nullptr, 0, 0};
    if (ghostty_search_get(search, GHOSTTY_SEARCH_DATA_VIEWPORT_MATCHES, &buf) ==
            GHOSTTY_OUT_OF_SPACE &&
        buf.len > 0) {
        std::vector<GhosttySelection> storage(buf.len);
        buf.ptr = storage.data();
        buf.cap = storage.size();
        buf.len = 0;
        if (ghostty_search_get(search, GHOSTTY_SEARCH_DATA_VIEWPORT_MATCHES, &buf) ==
            GHOSTTY_SUCCESS) {
            for (size_t i = 0; i < buf.len; ++i) {
                uint16_t ac = 0, bc = 0;
                uint32_t ar = 0, br = 0;
                if (!bounds(storage[i], &ac, &ar, &bc, &br)) continue;
                const bool isSelected = chosenStart && chosenEnd && chosenStart->first == ac &&
                                        chosenStart->second == ar && chosenEnd->first == bc &&
                                        chosenEnd->second == br;
                const uint32_t lastRow = std::min<uint32_t>(br, rows > 0 ? rows - 1 : 0);
                for (uint32_t y = ar; y <= lastRow; ++y) {
                    FindHit hit;
                    hit.row = static_cast<uint16_t>(y);
                    hit.start = (y == ar) ? ac : 0;
                    hit.end = (y == br) ? bc : static_cast<uint16_t>(cols > 0 ? cols - 1 : 0);
                    hit.selected = isSelected;
                    view.hits.push_back(hit);
                }
            }
        }
    }
    return view;
}

}  // namespace FindUtil
