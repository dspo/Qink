#include "AnsiHighlighter.h"

// 只取 SGR 解析所需的 C 头（sgr.h 及其传递依赖 allocator/color/types），不拉
// 总头 <ghostty/vt.h>：总头会带进 terminal.h 的 GhosttyTerminal typedef，与本
// 仓库同名 C++ RAII 类存在冲突隐患（见 backend/terminal/GhosttyVt.h 头注）。
// Qt 的 emit 关键字宏会吃掉 types.h 等 C 头里的同名字段（预处理后剩下无声明符
// 的声明：gcc 直接报错，clang 仅告警），包含期间按 GhosttyVt.h 同款摘掉再还原。
#pragma push_macro("emit")
#undef emit
#include <ghostty/vt/sgr.h>
#pragma pop_macro("emit")

#include <QColor>
#include <QVariantMap>
#include <array>
#include <memory>
#include <vector>

namespace {

constexpr uint16_t kEsc = 0x1b;
constexpr uint16_t kBel = 0x07;
// 暗淡 = 前景色向默认底色混 50%（富文本只发 #RRGGBB，不走 alpha hex——
// QTextHtmlParser 对 9 位 #AARRGGBB 的支持面不做赌注）
constexpr qreal kFaintMix = 0.5;

struct SgrState {
    bool styled = false;  // 有任意可见属性（避免无属性正文套 span）
    bool bold = false;
    bool italic = false;
    bool underline = false;
    bool strike = false;
    bool inverse = false;
    bool faint = false;
    bool hasFg = false;
    bool hasBg = false;
    QColor fg;
    QColor bg;
};

// ghostty 默认 256 色调色板（惰性初始化；8/16/256 色索引统一走这里）
const std::array<GhosttyColorRgb, 256> &defaultPalette() {
    static const std::array<GhosttyColorRgb, 256> palette = [] {
        std::array<GhosttyColorRgb, 256> p{};
        ghostty_color_palette_default(p.data());
        return p;
    }();
    return palette;
}

QColor paletteColor(uint8_t index) {
    const GhosttyColorRgb &c = defaultPalette()[static_cast<size_t>(index)];
    return QColor(static_cast<int>(c.r), static_cast<int>(c.g), static_cast<int>(c.b));
}

bool isFinalByte(uint16_t ch) { return ch >= 0x40 && ch <= 0x7e; }

// ---- SGR 态 ↔ QVariantMap（QML 行级缓存串接的序列化面）----

QVariantMap sgrStateToVariant(const SgrState &st) {
    QVariantMap m;
    m.insert(QStringLiteral("bold"), st.bold);
    m.insert(QStringLiteral("italic"), st.italic);
    m.insert(QStringLiteral("underline"), st.underline);
    m.insert(QStringLiteral("strike"), st.strike);
    m.insert(QStringLiteral("inverse"), st.inverse);
    m.insert(QStringLiteral("faint"), st.faint);
    m.insert(QStringLiteral("hasFg"), st.hasFg);
    m.insert(QStringLiteral("hasBg"), st.hasBg);
    if (st.hasFg) m.insert(QStringLiteral("fg"), st.fg.name(QColor::HexRgb));
    if (st.hasBg) m.insert(QStringLiteral("bg"), st.bg.name(QColor::HexRgb));
    return m;
}

SgrState sgrStateFromVariant(const QVariantMap &m) {
    SgrState st;
    if (m.isEmpty()) return st;
    st.bold = m.value(QStringLiteral("bold")).toBool();
    st.italic = m.value(QStringLiteral("italic")).toBool();
    st.underline = m.value(QStringLiteral("underline")).toBool();
    st.strike = m.value(QStringLiteral("strike")).toBool();
    st.inverse = m.value(QStringLiteral("inverse")).toBool();
    st.faint = m.value(QStringLiteral("faint")).toBool();
    st.hasFg = m.value(QStringLiteral("hasFg")).toBool();
    st.hasBg = m.value(QStringLiteral("hasBg")).toBool();
    if (st.hasFg) st.fg = QColor(m.value(QStringLiteral("fg")).toString());
    if (st.hasBg) st.bg = QColor(m.value(QStringLiteral("bg")).toString());
    return st;
}

// 核心 run-length 着色：text 按传入 SGR 态着色并就地更新为出口态
//（toHtml 全文路径传初始态；toHtmlSegment 行级路径传上一行出口态）
QString renderToHtml(const QString &text, SgrState &st, const QVariantMap &tokens) {
    GhosttySgrParser sgr = nullptr;
    if (ghostty_sgr_new(nullptr, &sgr) != GHOSTTY_SUCCESS) sgr = nullptr;
    struct SgrGuard {
        GhosttySgrParser p;
        ~SgrGuard() { ghostty_sgr_free(p); }
    } guard{sgr};

    const QColor defaultFg(tokens.value(QLatin1String("defaultFg")).toString());
    const QColor defaultBg(tokens.value(QLatin1String("defaultBg")).toString());

    QString pending;
    QString html;
    html.reserve(text.size() * 2);

    const auto styledNow = [&st]() {
        return st.bold || st.italic || st.underline || st.strike || st.hasBg || st.hasFg ||
               st.inverse || st.faint;
    };

    const auto appendEscaped = [&html](const QString &s) {
        for (qsizetype k = 0; k < s.size(); ++k) {
            switch (s.at(k).unicode()) {
                case '\n':
                    html += QLatin1String("<br/>");
                    break;
                case '\r':
                    break;
                case '\t':
                    html += QLatin1String("&nbsp;&nbsp;&nbsp;&nbsp;");
                    break;
                case ' ':
                    html += QLatin1String("&nbsp;");
                    break;
                case '&':
                    html += QLatin1String("&amp;");
                    break;
                case '<':
                    html += QLatin1String("&lt;");
                    break;
                case '>':
                    html += QLatin1String("&gt;");
                    break;
                default:
                    html += s.at(k);
                    break;
            }
        }
    };

    const auto flush = [&]() {
        if (pending.isEmpty()) return;
        if (!styledNow()) {
            // 无属性正文仍需空白实体化（RichText 折叠空白）
            appendEscaped(pending);
            pending.clear();
            return;
        }

        QColor fg = st.hasFg ? st.fg : defaultFg;
        QColor bg = st.hasBg ? st.bg : QColor();
        if (st.inverse) {
            // 反显 = 前/底互换；无既定底色时底取默认前景，前景按默认前景
            // 亮度自动取黑白（最小正确面：工具输出区底色恒为主题底/默认前景）
            const QColor oldFg = fg.isValid() ? fg : defaultFg;
            fg = bg.isValid() ? bg
                              : QColor(defaultFg.lightness() > 128 ? 0 : 255,
                                       defaultFg.lightness() > 128 ? 0 : 255,
                                       defaultFg.lightness() > 128 ? 0 : 255);
            bg = oldFg;
        }
        if (st.faint && fg.isValid() && defaultBg.isValid()) {
            fg.setRedF(
                static_cast<float>(fg.redF() * (1.0 - kFaintMix) + defaultBg.redF() * kFaintMix));
            fg.setGreenF(static_cast<float>(fg.greenF() * (1.0 - kFaintMix) +
                                            defaultBg.greenF() * kFaintMix));
            fg.setBlueF(
                static_cast<float>(fg.blueF() * (1.0 - kFaintMix) + defaultBg.blueF() * kFaintMix));
        }

        QString css;
        if (fg.isValid())
            css += QStringLiteral("color:") + fg.name(QColor::HexRgb) + QLatin1Char(';');
        if (bg.isValid())
            css += QStringLiteral("background-color:") + bg.name(QColor::HexRgb) + QLatin1Char(';');
        if (st.bold) css += QLatin1String("font-weight:bold;");
        if (st.italic) css += QLatin1String("font-style:italic;");
        if (st.underline && st.strike)
            css += QLatin1String("text-decoration:underline line-through;");
        else if (st.underline)
            css += QLatin1String("text-decoration:underline;");
        else if (st.strike)
            css += QLatin1String("text-decoration:line-through;");

        html += QLatin1String("<span style=\"") + css + QLatin1String("\">");
        appendEscaped(pending);
        html += QLatin1String("</span>");
        pending.clear();
    };

    const auto applyAttr = [&](const GhosttySgrAttribute &attr) {
        switch (attr.tag) {
            case GHOSTTY_SGR_ATTR_BOLD:
                st.bold = true;
                return;
            // SGR 22（normal intensity）同清粗体与暗淡
            case GHOSTTY_SGR_ATTR_RESET_BOLD:
                st.bold = false;
                st.faint = false;
                return;
            case GHOSTTY_SGR_ATTR_ITALIC:
                st.italic = true;
                return;
            case GHOSTTY_SGR_ATTR_RESET_ITALIC:
                st.italic = false;
                return;
            case GHOSTTY_SGR_ATTR_FAINT:
                st.faint = true;
                return;
            case GHOSTTY_SGR_ATTR_UNDERLINE:
                st.underline = attr.value.underline != GHOSTTY_SGR_UNDERLINE_NONE;
                return;
            case GHOSTTY_SGR_ATTR_STRIKETHROUGH:
                st.strike = true;
                return;
            case GHOSTTY_SGR_ATTR_INVERSE:
                st.inverse = true;
                return;
            case GHOSTTY_SGR_ATTR_RESET_INVERSE:
                st.inverse = false;
                return;
            case GHOSTTY_SGR_ATTR_RESET_FG:
                st.hasFg = false;
                st.fg = QColor();
                return;
            case GHOSTTY_SGR_ATTR_RESET_BG:
                st.hasBg = false;
                st.bg = QColor();
                return;
            case GHOSTTY_SGR_ATTR_FG_8:
                st.fg = paletteColor(attr.value.fg_8);
                st.hasFg = true;
                return;
            case GHOSTTY_SGR_ATTR_BRIGHT_FG_8:
                st.fg = paletteColor(attr.value.bright_fg_8);
                st.hasFg = true;
                return;
            case GHOSTTY_SGR_ATTR_FG_256:
                st.fg = paletteColor(attr.value.fg_256);
                st.hasFg = true;
                return;
            case GHOSTTY_SGR_ATTR_DIRECT_COLOR_FG:
                st.fg = QColor(static_cast<int>(attr.value.direct_color_fg.r),
                               static_cast<int>(attr.value.direct_color_fg.g),
                               static_cast<int>(attr.value.direct_color_fg.b));
                st.hasFg = true;
                return;
            case GHOSTTY_SGR_ATTR_BG_8:
                st.bg = paletteColor(attr.value.bg_8);
                st.hasBg = true;
                return;
            case GHOSTTY_SGR_ATTR_BRIGHT_BG_8:
                st.bg = paletteColor(attr.value.bright_bg_8);
                st.hasBg = true;
                return;
            case GHOSTTY_SGR_ATTR_BG_256:
                st.bg = paletteColor(attr.value.bg_256);
                st.hasBg = true;
                return;
            case GHOSTTY_SGR_ATTR_DIRECT_COLOR_BG:
                st.bg = QColor(static_cast<int>(attr.value.direct_color_bg.r),
                               static_cast<int>(attr.value.direct_color_bg.g),
                               static_cast<int>(attr.value.direct_color_bg.b));
                st.hasBg = true;
                return;
            default:
                return;  // 未知/下划线色/闪烁等本泳道不呈现
        }
    };

    const qsizetype n = text.size();
    qsizetype i = 0;
    while (i < n) {
        const uint16_t ch = text.at(i).unicode();
        if (ch != kEsc) {
            pending += text.at(i);
            ++i;
            continue;
        }

        flush();  // 控制序列切 run：序列前的正文按当前状态落 span
        if (i + 1 >= n) {
            ++i;  // 悬孤 ESC：不落入正文
            continue;
        }
        const uint16_t next = text.at(i + 1).unicode();
        if (next == u'[') {
            // CSI：收集参数与中间字节，至终结字节
            qsizetype j = i + 2;
            QString params;
            while (j < n && !isFinalByte(text.at(j).unicode())) {
                params += text.at(j);
                ++j;
            }
            const uint16_t finalCh = j < n ? text.at(j).unicode() : 0;
            i = j < n ? j + 1 : n;
            if (finalCh != u'm' || !sgr) continue;  // 非 SGR 控制序列（光标移动等）剔除

            // 参数与分隔符喂 ghostty SGR 解析器（支持 4:3 冒号形态）
            std::vector<uint16_t> values;
            std::vector<char> seps;
            qsizetype start = 0;
            for (qsizetype k = 0; k <= params.size(); ++k) {
                const bool boundary =
                    k == params.size() || params.at(k) == u';' || params.at(k) == u':';
                if (!boundary) continue;
                const QStringView piece(params.constData() + start, k - start);
                bool ok = false;
                const uint v = piece.toUShort(&ok);
                values.push_back(ok ? static_cast<uint16_t>(v) : static_cast<uint16_t>(0));
                // 分隔符数组与参数等长（ghostty 契约）：末参数后无分隔符按 ';' 记
                seps.push_back(k < params.size() && params.at(k) == u':' ? ':' : ';');
                start = k + 1;
            }
            if (values.empty()) values.push_back(0);
            if (ghostty_sgr_set_params(sgr, values.data(), seps.data(), values.size()) ==
                GHOSTTY_SUCCESS) {
                GhosttySgrAttribute attr;
                while (ghostty_sgr_next(sgr, &attr)) applyAttr(attr);
            }
            continue;
        }
        if (next == u']') {
            // OSC：BEL 或 ST（ESC \）终结
            qsizetype j = i + 2;
            while (j < n) {
                const uint16_t c = text.at(j).unicode();
                if (c == kBel) break;
                if (c == kEsc && j + 1 < n && text.at(j + 1).unicode() == u'\\') {
                    ++j;
                    break;
                }
                ++j;
            }
            i = j < n ? j + 1 : n;
            continue;
        }
        // DCS/SOS/PM/APC：ST 终结；其余单字节序列（RIS/charset 等）
        if (next == u'P' || next == u'X' || next == u'^' || next == u'_') {
            qsizetype j = i + 2;
            while (j < n) {
                const uint16_t c = text.at(j).unicode();
                if (c == kEsc && j + 1 < n && text.at(j + 1).unicode() == u'\\') {
                    ++j;
                    break;
                }
                ++j;
            }
            i = j < n ? j + 1 : n;
            continue;
        }
        if (next == u'(' || next == u')' || next == u'*' || next == u'+') {
            i += 3;  // charset 指派：ESC ( B
            continue;
        }
        i += 2;  // ESC c / ESC 7 / ESC 8 等
    }
    flush();
    return html;
}

}  // namespace

AnsiHighlighter::AnsiHighlighter(QObject *parent) : QObject(parent) {}

QString AnsiHighlighter::toHtml(const QString &text, bool dark, const QVariantMap &tokens) const {
    Q_UNUSED(dark);  // ghostty 默认调色板为单一集合；深浅轴留待主题化调色板

    SgrState st;
    return renderToHtml(text, st, tokens);
}

QVariantMap AnsiHighlighter::toHtmlSegment(const QString &text, const QVariantMap &state,
                                           const QVariantMap &tokens) const {
    SgrState st = sgrStateFromVariant(state);
    QVariantMap out;
    out.insert(QStringLiteral("html"), renderToHtml(text, st, tokens));
    out.insert(QStringLiteral("state"), sgrStateToVariant(st));
    return out;
}
