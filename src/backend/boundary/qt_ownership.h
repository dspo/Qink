// BND-QT-OWNERSHIP：Qt/QML 所有权交界的裸分配收口
//（docs/cpp-qml-engineering-spec.md §2.4）。
//
// 仅两类 Qt 契约需要把裸指针交给框架：
//  - QObject 父子树（new Child(parent)）；
//  - Qt 工厂/场景图/剪贴板/QML 单例 create 等接收裸所有权指针的 API。
// 业务代码统一通过 createQt<T>(args...) 创建，裸 new/delete 只能出现在本边界。
#pragma once

#include <utility>

namespace steer::boundary::qt {

template <typename T, typename... Args>
[[nodiscard]] T *createQt(Args &&...args) {
    return new T(std::forward<Args>(args)...);
}

}  // namespace steer::boundary::qt
