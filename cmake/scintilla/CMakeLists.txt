# ---- scintilla 5.7.0 胶水（自写；上游只发 qmake .pro，无 CMake 工程）----
# 源码来自根 CMakeLists 的 FetchContent（四层取料第 3 层，
# docs/dependency-management.md）：官方 tgz 解包时 FetchContent 剔除单层顶层
# 目录（实测：scintilla/ 这层被剥，src/include/qt 直接落在
# ${scintilla_SOURCE_DIR} 下，与本仓 tree-sitter 段的消费方式同款）。
# 路径必须显式以 ${scintilla_SOURCE_DIR} 为基准：本文件所在的
# cmake/scintilla/ 只是胶水的家，相对路径会解析到这里而找不到源码。
# 台账（版本/SHA256 双锚/许可/裁剪清单）见 third_party/scintilla/README.md；
# target 名与别名（steer_scintilla / Steer::scintilla）保持迁出前不变，
# 消费方零改动。
# 编译定义对齐官方 ScintillaEditBase.pro：SCINTILLA_QT=1 MAKING_LIBRARY=1
# （静态库、非 WIN32：EXPORT_IMPORT_API 展开为空，无 dllexport 语义）
set(SCINTILLA_SRC "${scintilla_SOURCE_DIR}")

qt_add_library(steer_scintilla STATIC
    "${SCINTILLA_SRC}/qt/ScintillaEditBase/PlatQt.cpp"
    "${SCINTILLA_SRC}/qt/ScintillaEditBase/ScintillaQt.cpp"
    "${SCINTILLA_SRC}/qt/ScintillaEditBase/ScintillaEditBase.cpp"
    "${SCINTILLA_SRC}/src/AutoComplete.cxx"
    "${SCINTILLA_SRC}/src/CallTip.cxx"
    "${SCINTILLA_SRC}/src/CaseConvert.cxx"
    "${SCINTILLA_SRC}/src/CaseFolder.cxx"
    "${SCINTILLA_SRC}/src/CellBuffer.cxx"
    "${SCINTILLA_SRC}/src/ChangeHistory.cxx"
    "${SCINTILLA_SRC}/src/CharClassify.cxx"
    "${SCINTILLA_SRC}/src/CharacterCategoryMap.cxx"
    "${SCINTILLA_SRC}/src/CharacterType.cxx"
    "${SCINTILLA_SRC}/src/ContractionState.cxx"
    "${SCINTILLA_SRC}/src/DBCS.cxx"
    "${SCINTILLA_SRC}/src/Decoration.cxx"
    "${SCINTILLA_SRC}/src/Document.cxx"
    "${SCINTILLA_SRC}/src/EditModel.cxx"
    "${SCINTILLA_SRC}/src/EditView.cxx"
    "${SCINTILLA_SRC}/src/Editor.cxx"
    "${SCINTILLA_SRC}/src/Geometry.cxx"
    "${SCINTILLA_SRC}/src/Indicator.cxx"
    "${SCINTILLA_SRC}/src/KeyMap.cxx"
    "${SCINTILLA_SRC}/src/LineMarker.cxx"
    "${SCINTILLA_SRC}/src/MarginView.cxx"
    "${SCINTILLA_SRC}/src/PerLine.cxx"
    "${SCINTILLA_SRC}/src/PositionCache.cxx"
    "${SCINTILLA_SRC}/src/RESearch.cxx"
    "${SCINTILLA_SRC}/src/RunStyles.cxx"
    "${SCINTILLA_SRC}/src/ScintillaBase.cxx"
    "${SCINTILLA_SRC}/src/Selection.cxx"
    "${SCINTILLA_SRC}/src/Style.cxx"
    "${SCINTILLA_SRC}/src/UndoHistory.cxx"
    "${SCINTILLA_SRC}/src/UniConversion.cxx"
    "${SCINTILLA_SRC}/src/UniqueString.cxx"
    "${SCINTILLA_SRC}/src/ViewStyle.cxx"
    "${SCINTILLA_SRC}/src/XPM.cxx"
)
add_library(Steer::scintilla ALIAS steer_scintilla)

target_compile_definitions(steer_scintilla
    PUBLIC SCINTILLA_QT=1
    PRIVATE MAKING_LIBRARY=1
)
# WIN32 静态库消费方口径（五轮评审 minor5）：MAKING_LIBRARY 仅库 TU 私有，
# 消费方 TU 不得走 dllimport 指向静态符号（LNK4217 噪声）；头文件 #ifndef
# 卫兵支持外部置空 EXPORT_IMPORT_API
target_compile_definitions(steer_scintilla INTERFACE EXPORT_IMPORT_API=)

# AUTOMOC 处理 ScintillaEditBase.h 的 Q_OBJECT（qmake HEADERS 同路径）
set_target_properties(steer_scintilla PROPERTIES
    AUTOMOC ON
    POSITION_INDEPENDENT_CODE ON
)

# SYSTEM：scintilla 是第三方源码，其头文件不得污染消费方的严格警告门禁
#（docs/cpp-qml-engineering-spec.md §1.1）。
target_include_directories(steer_scintilla
    SYSTEM PUBLIC
        "${SCINTILLA_SRC}/include"
        "${SCINTILLA_SRC}/src"
        "${SCINTILLA_SRC}/qt/ScintillaEditBase"
)

# QTextCodec（ScintillaQt DBCS case-folding 路径）在 Core5Compat
target_link_libraries(steer_scintilla
    PUBLIC
        Qt6::Core
        Qt6::Gui
        Qt6::Widgets
        Qt6::Core5Compat
)