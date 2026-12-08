#pragma once

#include <QObject>

// 可见性开关（模拟宿主注入的 shown）
class Probe : public QObject {
    Q_OBJECT
    Q_PROPERTY(bool shown READ shown WRITE setShown NOTIFY shownChanged)
public:
    using QObject::QObject;
    bool shown() const { return m_shown; }
    void setShown(bool v) { if (v != m_shown) { m_shown = v; emit shownChanged(); } }
signals:
    void shownChanged();
private:
    bool m_shown = true;
};
