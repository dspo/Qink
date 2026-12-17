#include "quickmirror/core/version.h"

#include <QtGlobal>

#ifndef QUICKMIRROR_VERSION
#error "QUICKMIRROR_VERSION 未由构建系统注入：版本号唯一来源是 project(VERSION)"
#endif

namespace quickmirror {

QString versionString() { return QString::fromUtf8(QUICKMIRROR_VERSION); }

QString qtRuntimeVersionString() { return QString::fromUtf8(qVersion()); }

} // namespace quickmirror
