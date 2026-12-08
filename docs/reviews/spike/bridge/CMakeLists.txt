cmake_minimum_required(VERSION 3.21)
project(bridgespike LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
find_package(Qt6 6.12 REQUIRED COMPONENTS Quick Qml WebChannel WebChannelQuick)
qt_standard_project_setup(REQUIRES 6.8)
qt_add_executable(bridgespike main.cpp bridges.cpp)
qt_add_qml_module(bridgespike
    URI SpikeBridge
    QML_FILES
        Main.qml
)
target_link_libraries(bridgespike PRIVATE Qt6::Quick Qt6::Qml Qt6::WebChannel Qt6::WebChannelQuick)
