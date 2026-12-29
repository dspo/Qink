/**
 * 同文件 `edit` / `write` 的进程内串行化（durable coding-tools 的 withFileMutationQueue
 * 是包内未导出模块，这里是等价实现、同语义）：同一文件系统 id + 规范路径的变更一个
 * 接一个跑，不同文件、不同文件系统互不等待。排队键要等规范路径解析出来才知道，
 * 所以**同时**到达的并发调用按各自 key 解析完成的先后排队（durable 原话：in the
 * order their keys resolve）——先后到达（前一个已开始执行）的调用顺序是确定的。
 * 不防 `bash` 与其他进程——那不是锁的职责。
 */

import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

const tails = new Map<string, Promise<unknown>>();

/** 规范化 key：能取规范路径就用它（符号链接、大小写别名归一），取不到退回原路径。 */
async function mutationKey(env: ExecutionEnv, path: string, context: Context): Promise<string> {
  const canonical = await env.canonicalPath(path, context);
  return `${env.id}\0${canonical.ok ? canonical.value : path}`;
}

export function withFileMutationQueue<T>(env: ExecutionEnv, path: string, fn: () => Promise<T>, context: Context): Promise<T> {
  const run = mutationKey(env, path, context).then((key) => {
    const previous = tails.get(key);
    const next = (previous === undefined ? Promise.resolve() : previous.catch(() => undefined)).then(fn);
    tails.set(key, next);
    // 用 then(…, …) 而非 finally：finally 返回的派生 promise 会以同样的原因拒绝，
    // 没人接就成了未处理拒绝；then 的两个分支都返回 undefined，派生 promise 正常落定
    const cleanup = () => {
      if (tails.get(key) === next) tails.delete(key);
    };
    void next.then(cleanup, cleanup);
    return next;
  });
  return run;
}
