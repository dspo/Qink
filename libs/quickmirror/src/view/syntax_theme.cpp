#include "quickmirror/view/syntax_theme.h"

#include <QLatin1Char>

namespace quickmirror::view {

SyntaxTheme SyntaxTheme::light()
{
    SyntaxTheme theme;
    theme.name = QStringLiteral("light");
    theme.background = QColor(0xff, 0xff, 0xff);
    theme.foreground = QColor(0x1f, 0x23, 0x28);
    theme.selectionBackground = QColor(0xb6, 0xd7, 0xff);
    theme.selectionForeground = QColor(0x1f, 0x23, 0x28);
    theme.gutterForeground = QColor(0x8c, 0x95, 0x9f);
    theme.searchHighlight = QColor(0xff, 0xeb, 0x3b);
    theme.bracketMatch = QColor(0xc4, 0xe0, 0xff);

    QHash<QString, QColor>& captures = theme.captures;
    // 角色：注释 / 字符串与转义 / 数字 / 关键字与预处理器 / 类型 / 函数 /
    // 变量与字段 / 运算符与标点 / 常量 / 命名空间。
    captures.insert(QStringLiteral("comment"), QColor(0x6e, 0x77, 0x81));
    captures.insert(QStringLiteral("string"), QColor(0x1a, 0x7f, 0x37));
    captures.insert(QStringLiteral("char"), QColor(0x1a, 0x7f, 0x37));
    captures.insert(QStringLiteral("character"), QColor(0x1a, 0x7f, 0x37));
    captures.insert(QStringLiteral("string.escape"), QColor(0xb3, 0x59, 0x00));
    captures.insert(QStringLiteral("escape"), QColor(0xb3, 0x59, 0x00));
    captures.insert(QStringLiteral("string.special"), QColor(0x82, 0x50, 0xdf));
    captures.insert(QStringLiteral("number"), QColor(0x05, 0x50, 0xae));
    captures.insert(QStringLiteral("keyword"), QColor(0xcf, 0x22, 0x2e));
    captures.insert(QStringLiteral("keyword.directive"), QColor(0x82, 0x50, 0xdf));
    captures.insert(QStringLiteral("preprocessor"), QColor(0x82, 0x50, 0xdf));
    captures.insert(QStringLiteral("type"), QColor(0x66, 0x39, 0xba));
    captures.insert(QStringLiteral("type.builtin"), QColor(0x05, 0x50, 0xae));
    captures.insert(QStringLiteral("function"), QColor(0x82, 0x50, 0xdf));
    captures.insert(QStringLiteral("variable"), QColor(0x1f, 0x23, 0x28));
    captures.insert(QStringLiteral("variable.builtin"), QColor(0xcf, 0x22, 0x2e));
    captures.insert(QStringLiteral("variable.parameter"), QColor(0x95, 0x38, 0x00));
    captures.insert(QStringLiteral("property"), QColor(0x05, 0x50, 0xae));
    captures.insert(QStringLiteral("field"), QColor(0x05, 0x50, 0xae));
    captures.insert(QStringLiteral("operator"), QColor(0xcf, 0x22, 0x2e));
    captures.insert(QStringLiteral("punctuation"), QColor(0x57, 0x60, 0x6a));
    captures.insert(QStringLiteral("constant"), QColor(0x05, 0x50, 0xae));
    captures.insert(QStringLiteral("constant.builtin"), QColor(0xcf, 0x22, 0x2e));
    captures.insert(QStringLiteral("constant.macro"), QColor(0xb3, 0x59, 0x00));
    captures.insert(QStringLiteral("namespace"), QColor(0x66, 0x39, 0xba));
    return theme;
}

SyntaxTheme SyntaxTheme::dark()
{
    SyntaxTheme theme;
    theme.name = QStringLiteral("dark");
    theme.background = QColor(0x1e, 0x1e, 0x1e);
    theme.foreground = QColor(0xd4, 0xd4, 0xd4);
    theme.selectionBackground = QColor(0x26, 0x4f, 0x78);
    theme.selectionForeground = QColor(0xff, 0xff, 0xff);
    theme.gutterForeground = QColor(0x85, 0x85, 0x85);
    theme.searchHighlight = QColor(0x5a, 0x4a, 0x00);
    theme.bracketMatch = QColor(0x2d, 0x4f, 0x74);

    QHash<QString, QColor>& captures = theme.captures;
    captures.insert(QStringLiteral("comment"), QColor(0x6a, 0x99, 0x55));
    captures.insert(QStringLiteral("string"), QColor(0xce, 0x91, 0x78));
    captures.insert(QStringLiteral("char"), QColor(0xce, 0x91, 0x78));
    captures.insert(QStringLiteral("character"), QColor(0xce, 0x91, 0x78));
    captures.insert(QStringLiteral("string.escape"), QColor(0xd7, 0xba, 0x7d));
    captures.insert(QStringLiteral("escape"), QColor(0xd7, 0xba, 0x7d));
    captures.insert(QStringLiteral("string.special"), QColor(0xc5, 0x86, 0xc0));
    captures.insert(QStringLiteral("number"), QColor(0xb5, 0xce, 0xa8));
    captures.insert(QStringLiteral("keyword"), QColor(0x56, 0x9c, 0xd6));
    captures.insert(QStringLiteral("keyword.directive"), QColor(0xc5, 0x86, 0xc0));
    captures.insert(QStringLiteral("preprocessor"), QColor(0xc5, 0x86, 0xc0));
    captures.insert(QStringLiteral("type"), QColor(0x4e, 0xc9, 0xb0));
    captures.insert(QStringLiteral("type.builtin"), QColor(0x4e, 0xc9, 0xb0));
    captures.insert(QStringLiteral("function"), QColor(0xdc, 0xdc, 0xaa));
    captures.insert(QStringLiteral("variable"), QColor(0x9c, 0xdc, 0xfe));
    captures.insert(QStringLiteral("variable.builtin"), QColor(0x56, 0x9c, 0xd6));
    captures.insert(QStringLiteral("variable.parameter"), QColor(0x9c, 0xdc, 0xfe));
    captures.insert(QStringLiteral("property"), QColor(0x9c, 0xdc, 0xfe));
    captures.insert(QStringLiteral("field"), QColor(0x9c, 0xdc, 0xfe));
    captures.insert(QStringLiteral("operator"), QColor(0xd4, 0xd4, 0xd4));
    captures.insert(QStringLiteral("punctuation"), QColor(0xd4, 0xd4, 0xd4));
    captures.insert(QStringLiteral("constant"), QColor(0x4f, 0xc1, 0xff));
    captures.insert(QStringLiteral("constant.builtin"), QColor(0x56, 0x9c, 0xd6));
    captures.insert(QStringLiteral("constant.macro"), QColor(0xd7, 0xba, 0x7d));
    captures.insert(QStringLiteral("namespace"), QColor(0x4e, 0xc9, 0xb0));
    return theme;
}

QColor SyntaxTheme::colorForCapture(const QString& capture) const
{
    QString key = capture;
    for (;;) {
        if (const auto it = captures.constFind(key); it != captures.cend()) {
            return it.value();
        }
        const qsizetype dot = key.lastIndexOf(QLatin1Char('.'));
        if (dot <= 0) {
            break;
        }
        key.truncate(dot);
    }
    return foreground;
}

} // namespace quickmirror::view