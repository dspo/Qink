// 示例第三方插件（M7-c 工具桥 fixture）：不可信 JS 子进程内执行。
// 导出函数 = 可调用面；工具桥按 manifest.tools 元数据把它们注册为模型工具。
// 能力只有 engine:* RPC 代理（这里用 engine:runtime.emit 上报事件）。
import { emit } from 'engine:runtime';

// 工具函数约定：单个参数对象（dispatch 的 tool args 原样下发）。
export async function get_weather(args) {
  const city = args && typeof args.city === 'string' ? args.city : '';
  if (city === '') throw new Error('get_weather: city required');
  emit('weather_queried', { city });
  return { city, tempC: 21, condition: 'sunny' };
}

export function ping() {
  return 'pong';
}

// 非函数导出：ready 帧不上报（不可调用面）。
export const version = '0.1.0';

// `_` 前缀 = 插件私有：可见于导出表，但工具桥不暴露给模型。
export function _internal() {
  return 'hidden';
}
