/**
 * 流式围栏的两个上下文：Markdown 根部算出「末尾的围栏还没闭合，它在第几
 * 块」，块包装器据此告诉块内的围栏「你还在流入」。
 */
import { createContext } from "react";

/** 本块里有尚未闭合的围栏 */
export const FenceOpenContext = createContext(false);

/** 末尾围栏未闭合时那个块的下标；-1 = 没有 */
export const OpenBlockContext = createContext(-1);

/** 图片放行远程来源（Markdown 的 allowRemoteImages） */
export const RemoteImagesContext = createContext(false);
