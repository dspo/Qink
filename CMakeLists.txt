cmake_minimum_required(VERSION 3.24)

project(Steer VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

find_package(Qt6 6.8 REQUIRED COMPONENTS Quick QuickControls2 WebEngineQuick WebChannel)

qt_standard_project_setup(REQUIRES 6.8)

set_source_files_properties(Steer/Theme.qml Steer/ShellStore.qml Steer/SheetRegistry.qml Steer/PiSessionProfile.qml PROPERTIES
    QT_QML_SINGLETON_TYPE TRUE
)

qt_add_executable(Steer
    src/main.cpp
    src/selftest.cpp
)

qt_add_qml_module(Steer
    URI Steer
    VERSION 1.0
    SOURCES
        src/backend/Workspaces.h
        src/backend/Workspaces.cpp
        src/backend/PiSessionLink.h
        src/backend/PiSessionLink.cpp
        src/backend/PiSessionBridge.h
        src/backend/PiSessionBridge.cpp
    QML_FILES
        Steer/Main.qml
        Steer/Theme.qml
        Steer/ShellStore.qml
        Steer/SheetRegistry.qml
        Steer/SheetHandle.qml
        Steer/Glyph.qml
        Steer/IconButton.qml
        Steer/ActionButton.qml
        Steer/CountBadge.qml
        Steer/StyledMenu.qml
        Steer/StyledMenuItem.qml
        Steer/StyledMenuSeparator.qml
        Steer/SidebarSearchRow.qml
        Steer/SidebarProjectHeader.qml
        Steer/SidebarContainerRow.qml
        Steer/TitleBar.qml
        Steer/Sidebar.qml
        Steer/ContentCard.qml
        Steer/CanvasDragOverlay.qml
        Steer/CanvasView.qml
        Steer/SplitHandles.qml
        Steer/TabGroup.qml
        Steer/SheetHost.qml
        Steer/WebSheet.qml
        Steer/PiSessionProfile.qml
        Steer/PiSessionSheet.qml
        Steer/ProjectDialog.qml
        Steer/PlaceholderSheet.qml
        Steer/RestoreGateSheet.qml
        Steer/SelfTest.qml
)

# 诊断占位页打进资源，WebEngineView 从 qrc:///steer/pi-session/index.html 加载
qt_add_resources(Steer "pi-session-page"
    PREFIX "/steer/pi-session"
    BASE src/web/pi-session
    FILES src/web/pi-session/index.html
)

set_target_properties(Steer PROPERTIES
    MACOSX_BUNDLE TRUE
    WIN32_EXECUTABLE TRUE
    MACOSX_BUNDLE_GUI_IDENTIFIER "app.steer.desktop"
    MACOSX_BUNDLE_INFO_PLIST "${CMAKE_CURRENT_SOURCE_DIR}/resources/MacOSXBundleInfo.plist.in"
    MACOSX_BUNDLE_BUNDLE_VERSION ${PROJECT_VERSION}
    MACOSX_BUNDLE_SHORT_VERSION_STRING ${PROJECT_VERSION_MAJOR}.${PROJECT_VERSION_MINOR}
)

target_include_directories(Steer PRIVATE src/backend)

# 开发态后端路径与源码树路径（自检据此定位测试桩；STEER_PI_HARNESS 可覆盖）
target_compile_definitions(Steer PRIVATE
    "STEER_PI_HARNESS_DEV_PATH=\"${CMAKE_CURRENT_SOURCE_DIR}/pi-harness/dist/pi-harness\""
    "STEER_SOURCE_DIR=\"${CMAKE_CURRENT_SOURCE_DIR}\""
)

target_link_libraries(Steer PRIVATE
    Qt6::Quick
    Qt6::QuickControls2
    Qt6::WebEngineQuick
    Qt6::WebChannel
)
