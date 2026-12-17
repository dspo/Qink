// M2/S2 语法高亮主题：视图配色（背景/正文/选区/gutter/搜索）与 capture → 颜色映射。
//
// 主题是纯值类型（C++ 侧构造，不经 QML 注册）：EditorView 持有当前主题，
// highlights 查询产出的 capture 名（见 src/syntax/queries/cpp/highlights.scm）
// 在这里翻译成 QColor。capture 名按点分前缀回退，主题只需覆盖公共角色，
// 更细的 capture（如 string.special.path）可单独着色或沿用父角色。
#pragma once

#include <QColor>
#include <QHash>
#include <QString>

namespace quickmirror::view {

struct SyntaxTheme
{
    QString name;
    QColor background;
    QColor foreground;
    QColor selectionBackground;
    QColor selectionForeground;
    QColor gutterForeground;
    QColor searchHighlight;
    // 光标处括号及其配对括号的背景色（M2/S4，设计稿 §7）：只画两个括号字符
    // 本身，不改变前景色（语法色仍生效）。
    QColor bracketMatch;
    // capture 名 → 颜色；键可以是完整 capture（"string.escape"）或角色前缀
    // （"string"）。未命中的 capture 回退 foreground。
    QHash<QString, QColor> captures;

    // 内置浅色/深色主题（白底黑字 / 深灰底浅字，关键字等角色对比度足够）。
    [[nodiscard]] static SyntaxTheme light();
    [[nodiscard]] static SyntaxTheme dark();

    // capture 名 → 颜色：先查完整名，再按「最长的点分前缀」逐级回退
    // （"string.special.path" → "string.special" → "string"），最后回退
    // foreground。空串直接回退 foreground。
    [[nodiscard]] QColor colorForCapture(const QString& capture) const;
};

} // namespace quickmirror::view