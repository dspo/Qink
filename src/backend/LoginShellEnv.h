#pragma once

#include <QByteArray>
#include <QMap>
#include <QString>

#include <functional>

class QObject;

// 登录 shell 环境解析（SidecarRuntime 与集成终端共用，docs/terminal-architecture.md
// §4.1/§4.7）。从 Finder/Dock 或图标启动时，应用继承的环境只有系统给的那一份，
// 用户的 PATH、代理、凭据都在 shell 配置里；子进程（pi-harness 后端、终端
// shell）缺了 PATH 连 starship/node/git 都找不到。
//
// 做法：用登录加交互的 shell 跑一条命令，把整个环境打印出来（env -0，NUL
// 分隔——值里有换行、等号、中文都不会错位），之后盖在应用继承环境上。解析
// 逻辑全仓库只有这一份；调用方各自决定何时消费结果。异步执行不阻塞 GUI；
// 失败/超时/禁用回调空表，调用方沿用应用继承环境。Windows 不做（无登录
// shell 概念，VS Code 同样跳过）。
namespace LoginShellEnv {

// 完成回调。成功时是探针解析结果；失败/超时/禁用为空表（约定：空表 =
// 沿用应用继承环境）。变量值可能带凭据，不要打印内容
using EnvCallback = std::function<void(const QMap<QString, QString> &)>;

// STEER_PI_NO_LOGIN_ENV=1 就不解析登录 shell 环境，子进程只用应用继承到的
// 环境。对标 VS Code 的 --force-disable-user-env；自检接真实后端时靠它隔离，
// 不让 shell 配置里的凭据流进被测进程
bool loginEnvEnabled();

// 用户的登录 shell：先看 $SHELL，没设（或 /bin/false 这类不可用值）就查系统
// 里的登录 shell，再不行用 sh。仅 Unix 有意义，其余平台返回空串
QString loginShellPath();

// 探测输出的解析。输出形如「标记␀键=值␀键=值␀…␀标记␀」：变量之间用 NUL
// 分隔（env -0）；两个随机标记把 shell 配置打印的噪声夹在外面，缺任何一个
// 标记都算解析失败，返回空表。剔除 XDG_RUNTIME_DIR：登录 shell 报的它可能
// 指向不存在的目录，不采信（VS Code 同样剔除）
QMap<QString, QString> parseProbedEnv(const QByteArray &out, const QByteArray &marker);

// 异步解析登录 shell 环境（GUI 线程不等它）：QProcess 跑
// `$SHELL -i -l -c 'printf 标记; env -0; printf 标记'`（csh/tcsh 无单独登录
// 参数，用 -ic），stdin 接 /dev/null（shell 配置里要是有读输入的命令，不至于
// 挂到超时），超时 kill 兜底。就绪或失败时回调恰一次——成功是解析结果，
// 失败/超时/禁用（loginEnvEnabled() 为 false）是非 Unix 平台均为空表。
// receiver 提供回调的上下文：它销毁即自动断开，探测子进程（其子对象）随之收尾。
//
// 进程内缓存（按登录 shell 路径键控）：同 shell 的首次探针成功后结果落缓存，
// 后续请求下一拍直接回缓存值，不再起登录 shell（每个新终端省一次 -i -l 探针
// ——shell 配置慢的用户开第 N 个终端不再各付 1.2s）；探针在途时后续请求并队
// 等同一次，失败/超时不落缓存（下次请求重试，保留首探超时语义——失败只是
// 「这次没拿到」，不是「这个 shell 拿不到」）
void requestEnvironment(QObject *receiver, const EnvCallback &onDone);

// 应用启动预热：发起一次探针（结果落进程内缓存），首个终端/session 起跑时
// 大概率已就绪。禁用/非 Unix 下空操作
void warmUp();

// locale 兜底：LANG/LC_ALL/LC_CTYPE 全缺时设 LANG=en_US.UTF-8。zsh 依据
// locale 决定多字节模式，全缺会退单字节（中文退格半个字、补全错位）——
// 这是 CJK 交互的前提。任一在位即 no-op，不覆盖用户自选的 locale
void ensureLocale(QMap<QString, QString> *env);

} // namespace LoginShellEnv
