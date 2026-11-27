/**
 * 组件读 signal 的订阅基座。@preact/signals-react 3.x 的「读 .value 自动
 * 重渲染」依赖 Babel transform（bun test 与构建管线都没有挂它），官方的
 * 无 transform 方案是每个组件开头调一次 useSignals()——这里包成
 * useReactive()，界面组件渲染体第一行调用它，之后读 .value 就是细粒度
 * 订阅（nsh 的 signal/computed 读取在组件里同样生效）。
 */
import { useSignals } from "@preact/signals-react/runtime";

export function useReactive(): void {
  useSignals();
}
