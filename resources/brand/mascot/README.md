# Meerkat mascot icons (备用素材)

狐獴表情图标一组，24×24 stroke 风格（`stroke="currentColor"`、`stroke-width="2"`、round cap/join），
跟随文字颜色，可当 lucide 风格状态图标使用。

| 文件 | 表情 | 适用状态 |
| --- | --- | --- |
| `meerkat-default.svg` | 黑眼圈大眼 | 默认 / 空闲 |
| `meerkat-thinking.svg` | 顶部思考波纹 | 思考中 / 工作中 |
| `meerkat-sleepy.svg` | 右上角 z + 闭眼 | 休眠 / 低电量 |
| `meerkat-happy.svg` | 弯月笑眼 | 成功 / 开心 |
| `meerkat-dead.svg` | X 眼 | 失败 / 挂掉 |

## 接入状态

全五态已接入构建（1207 issue_3）：

- **CMake / QRC**：`CMakeLists.txt` 的 `brand-mascot` 段（`PREFIX /steer/brand/mascot`）
  登记全部五个 SVG，随宿主打包；终端启动空白期占位（TerminalSheet §7.2）消费
  `meerkat-thinking.svg`。
- **pi-app**：`src/ui/mascot.tsx` 以 inline symbol 落地同一组路径（24×24 / stroke 2 /
  currentColor），合并 plan 节按 Agent 状态映射消费（working→thinking、settled→happy、
  failed→dead、aborted·interrupted→sleepy、queued·idle→default），身份色 muted、
  状态色由状态 chip 承担不双重编码。
