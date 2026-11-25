cmake_minimum_required(VERSION 3.24)

project(Steer VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(CMAKE_AUTOMOC ON)

find_package(Qt6 6.8 REQUIRED COMPONENTS Quick WebEngineQuick)

qt_standard_project_setup(REQUIRES 6.8)

qt_add_executable(Steer
    src/main.cpp
)

qt_add_qml_module(Steer
    URI Steer
    VERSION 1.0
    QML_FILES
        qml/Main.qml
)

qt_add_resources(Steer "html"
    PREFIX "/"
    FILES
        resources/blank.html
)

set_target_properties(Steer PROPERTIES
    MACOSX_BUNDLE TRUE
    WIN32_EXECUTABLE TRUE
    MACOSX_BUNDLE_BUNDLE_VERSION ${PROJECT_VERSION}
    MACOSX_BUNDLE_SHORT_VERSION_STRING ${PROJECT_VERSION_MAJOR}.${PROJECT_VERSION_MINOR}
)

target_link_libraries(Steer PRIVATE
    Qt6::Quick
    Qt6::WebEngineQuick
)
