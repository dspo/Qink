#include "Stretchy.h"

// 移植自上游 stretchy.ts（MIT，见 LICENSE）的 stretchyMathML。

#include <algorithm>
#include <span>
#include <utility>

#include "quicktex/tables/Tables.h"

namespace quicktex::mathml {

MathNode stretchyMathml(const TextView label) {
    // 上游 label.replace(/^\\/, '')
    const TextView key = !label.empty() && label.front() == u'\\' ? label.substr(1) : label;
    const std::span<const tables::StretchyEntry> entries = tables::stretchyCodePoint();
    const auto it = std::lower_bound(entries.begin(), entries.end(), key,
                                     [](const tables::StretchyEntry &entry, const TextView k) {
                                         return TextView(entry.label) < k;
                                     });
    const Text codePoint = it != entries.end() && TextView(it->label) == key ? Text(it->codePoint)
                                                                             : Text(u"undefined");
    MathNode node(MathNodeType::Mo, {MathmlChild{TextNode{codePoint}}});
    node.setAttribute(u"stretchy", u"true");
    return node;
}

}  // namespace quicktex::mathml
