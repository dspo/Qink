#ifndef STEER_BACKEND_QUICKTEX_SRC_FUNCTIONS_MCLASS_H
#define STEER_BACKEND_QUICKTEX_SRC_FUNCTIONS_MCLASS_H

// functions/mclass.ts 的 binrelClass 共享头（mclass / font / pmb 共用）。
//
// 上游 functions/mclass.ts 的 binrelClass：被 mclass.ts（\@binrel、\stackrel /
// \overset / \underset）、font.ts（\boldsymbol）与 pmb.ts 的 handler 复用，
// 故独立成头供三个登记文件共用。

#include "quicktex/src/Nodes.h"
#include "quicktex/src/Types.h"

namespace quicktex {

// 上游 functions/mclass.ts 的 binrelClass：参数按其（首个）原子的 bin/rel
// 属性给出 mbin / mrel，否则 mord。
[[nodiscard]] MathClass binrelClass(const Node &arg);

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_FUNCTIONS_MCLASS_H
