#pragma once

class QQmlApplicationEngine;

// STEER_SELFTEST=1 时的自检入口（见 src/selftest.cpp）
namespace SteerSelfTest {
int run(QQmlApplicationEngine *engine);
}
