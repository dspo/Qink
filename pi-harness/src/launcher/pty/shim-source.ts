/**
 * zu PTY 的 C shim 源码——由 bun:cc（内嵌 TinyCC）在运行时编译（src/launcher/pty/pty-ffi.ts）。
 *
 * 为什么要有这个 shim（spike 裁决硬约束 1 / 8）：
 * - Bun FFI 对变参函数（ioctl / fcntl）在宽整型参数之后的实参排布错位
 *   （upstream: oven-sh/bun#33672，darwin arm64 实测 rc=0 但数据静默损坏），
 *   所以一切 ioctl / fcntl 调用必须进 C；FFI 直调面只留 ≤2 整型参、非变参的安全形状。
 * - ptsname_r 原型与 termios 结构布局（tcflag_t 宽度、PENDIN 位值）平台间不同，
 *   一律在 C 里 `#include` 系统头文件 + `#ifdef __linux__` 分支，编译期对齐，
 *   JS 侧永不手写这些原型/偏移。
 *
 * Linux 分支：编译级就绪（`__linux__` 下走 glibc 布局），本仓库 darwin 机器上
 * 运行不验证——如实标注，见 pty-harness.ts 与 PR 描述。
 */

/** 传给 cc() 的 C 源码。编译依赖只有系统头文件，无任何第三方库。 */
export const PTY_SHIM_SOURCE = /* C */ `
/* _GNU_SOURCE：glibc 的 ptsname_r 声明被 __USE_GNU 守卫（无此宏编译报
 * implicit-function-declaration，zig cc -target *-linux-gnu 实测抓到）；
 * darwin/XNU 的 ptsname_r 默认声明，此宏在 darwin 上无副作用。 */
#define _GNU_SOURCE 1
#include <sys/ioctl.h>
#include <fcntl.h>
#include <termios.h>
#include <stdlib.h>
#include <unistd.h>
#include <sys/types.h>
#include <spawn.h>

/* ---- winsize（TIOCGWINSZ / TIOCSWINSZ 是变参 ioctl，必须住在 C 里）----
 * rows/cols 以 (row<<16)|col 打包成一个 long 传返，避免多指针形参。 */
long zu_get_winsize(int fd) {
  struct winsize ws;
  if (ioctl(fd, TIOCGWINSZ, &ws) != 0) return -1;
  return ((long)ws.ws_row << 16) | (ws.ws_col & 0xffff);
}

long zu_set_winsize(int fd, int packed) {
  struct winsize ws;
  ws.ws_row = (unsigned short)(packed >> 16);
  ws.ws_col = (unsigned short)(packed & 0xffff);
  ws.ws_xpixel = 0;
  ws.ws_ypixel = 0;
  return ioctl(fd, TIOCSWINSZ, &ws);
}

/* ---- fcntl fd 标志（F_GETFL / F_SETFL 变参，必须住在 C 里）---- */
long zu_fd_flags(int fd) {
  return fcntl(fd, F_GETFL);
}

long zu_set_fd_flags(int fd, int flags) {
  return fcntl(fd, F_SETFL, flags);
}

/* O_NONBLOCK 置位/清位一次完成（读-改-写都在 C 侧，JS 只给布尔）。 */
long zu_set_nonblock(int fd, int on) {
  int fl = fcntl(fd, F_GETFL);
  if (fl < 0) return -1;
  return fcntl(fd, F_SETFL, on ? (fl | O_NONBLOCK) : (fl & ~O_NONBLOCK));
}

/* ---- slave 端打开 ----
 * open(2) 语义上是变参（mode 在 ... 里），同样进 C。刻意不带 O_NOCTTY：
 * setsid 后的子进程首次 open tty 才取得控制终端（spike 硬约束 3）；
 * master 持有者（zu 自己）开的辅助 slave fd 也走这里，以解 darwin
 * 「slave 首次 open 前 master ioctl 全败」的坑（硬约束 4）。 */
int zu_open_rw(const char *path) {
  return open(path, O_RDWR, 0);
}

/* ---- ptsname_r ----
 * 原型差异（darwin 与 Linux 的声明不同源）由系统头文件在编译期给出，
 * JS 只调这个 (int fd, buf, buflen) -> int 的稳定形状。 */
int zu_ptsname(int fd, char *buf, int buflen) {
  return ptsname_r(fd, buf, (size_t)buflen);
}

/* ---- ttyname_r ----
 * stty 降级路径要用真实设备路径（子进程不会继承我们的非 stdio fd，
 * /dev/fd/N 不可达）；原型差异同样收进 C。返回 0 成功，非 0 失败。 */
int zu_ttyname(int fd, char *buf, int buflen) {
  return ttyname_r(fd, buf, (size_t)buflen);
}

/* ---- termios 标志投影 ----
 * JS 只需要 iflag/oflag/cflag/lflag 四个 u32 做快照对比（逐位恢复的断言），
 * 不感知 struct termios 布局。PENDIN 是内核态状态位（随待处理输入翻转），
 * 不属用户设置，投影时按平台位值掩掉，避免快照对比误报。 */
int zu_term_flags(int fd, unsigned int out[4]) {
  struct termios t;
  if (tcgetattr(fd, &t) != 0) return -1;
  out[0] = (unsigned int)t.c_iflag;
  out[1] = (unsigned int)t.c_oflag;
  out[2] = (unsigned int)t.c_cflag;
#ifdef __linux__
  /* glibc：tcflag_t = unsigned int，位值 ISIG=0x1 ICANON=0x2 ECHO=0x8、PENDIN=0x4000。
   * 注意：本分支编译级就绪，运行不验证（本仓库无 Linux 验机），见 PR 描述。 */
  out[3] = (unsigned int)t.c_lflag & ~0x00004000u; /* ~PENDIN */
#else
  /* darwin/XNU：tcflag_t = unsigned long（LP64 8B），位值 ISIG=0x80 ICANON=0x100
   * ECHO=0x8、PENDIN=0x20000000。偏移差异不外泄：这里读的是字段，不是 JS 偏移。 */
  out[3] = (unsigned int)t.c_lflag & ~0x20000000u; /* ~PENDIN */
#endif
  return 0;
}

/* ---- spawn 前 chdir（--cwd 的 PTY 路径，th_Q9E040）----
 * posix_spawn 没有独立 chdir；file_actions_addchdir darwin 是 POSIX 名，
 * glibc 2.29+ 是 _np 后缀（2.32 起才有无后缀版）——名字差异收进 C。 */
int zu_spawn_addchdir(void *fa, const char *path) {
#ifdef __linux__
  return posix_spawn_file_actions_addchdir_np((posix_spawn_file_actions_t *)fa, path);
#else
  return posix_spawn_file_actions_addchdir((posix_spawn_file_actions_t *)fa, path);
#endif
}
`;

/** cc() 的 symbols 声明——与 PTY_SHIM_SOURCE 一一对应，形状全部 ≤3 参、无变参。 */
export const PTY_SHIM_SYMBOLS = {
  zu_get_winsize: { args: ["i32"] as const, returns: "i64" as const },
  zu_set_winsize: { args: ["i32", "i32"] as const, returns: "i64" as const },
  zu_fd_flags: { args: ["i32"] as const, returns: "i64" as const },
  zu_set_fd_flags: { args: ["i32", "i32"] as const, returns: "i64" as const },
  zu_set_nonblock: { args: ["i32", "i32"] as const, returns: "i64" as const },
  zu_open_rw: { args: ["ptr"] as const, returns: "i32" as const },
  zu_ptsname: { args: ["i32", "ptr", "i32"] as const, returns: "i32" as const },
  zu_ttyname: { args: ["i32", "ptr", "i32"] as const, returns: "i32" as const },
  zu_term_flags: { args: ["i32", "ptr"] as const, returns: "i32" as const },
  zu_spawn_addchdir: { args: ["ptr", "ptr"] as const, returns: "i32" as const },
} as const;

export type PtyShimSymbols = typeof PTY_SHIM_SYMBOLS;
