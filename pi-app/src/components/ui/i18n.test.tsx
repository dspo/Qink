/**
 * 文案路由与复制契约：generated 组件里不允许硬编码英文——可见/可听字符串都
 * 经 t(K.ui.*) 取文案（zh-CN 与 en 双语言跟随）；复制钮走应用的 copyText
 * （Qt WebEngine 里 navigator.clipboard 会挂起，copyText 有超时与 execCommand
 * 兜底），且只有真的写进剪贴板才翻到「已复制」。afterEach 恢复默认语言，
 * 免得语言信号泄漏给别的测试文件（bun test 全程一个进程）。
 */
import { afterEach, describe, expect, test } from "bun:test"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { CodeBlockCopyButton } from "./code-block"
import { Spinner } from "./spinner"
import { K, setLocale, t } from "@/ui/i18n"

const DEFAULT_LOCALE = "zh-CN"

afterEach(() => {
  cleanup()
  setLocale(DEFAULT_LOCALE)
})

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** happy-dom 的 navigator.clipboard 不可控，测试里换成桩 */
function stubClipboard(writeText: () => Promise<void>): void {
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  })
}

describe("组件层文案跟随语言", () => {
  test("复制钮 aria-label：zh-CN 复制 / en Copy", () => {
    setLocale("zh-CN")
    const zh = render(<CodeBlockCopyButton value="x" />)
    expect(zh.getByRole("button").getAttribute("aria-label")).toBe(t(K.ui.copy))
    zh.unmount()

    setLocale("en")
    const en = render(<CodeBlockCopyButton value="x" />)
    expect(en.getByRole("button").getAttribute("aria-label")).toBe(t(K.ui.copy))
  })

  test("Spinner aria-label：zh-CN 加载中 / en Loading", () => {
    setLocale("zh-CN")
    const zh = render(<Spinner />)
    expect(zh.getByRole("status").getAttribute("aria-label")).toBe(t(K.ui.loading))
    zh.unmount()

    setLocale("en")
    const en = render(<Spinner />)
    expect(en.getByRole("status").getAttribute("aria-label")).toBe(t(K.ui.loading))
  })
})

describe("复制钮的复制契约", () => {
  test("copyText 成功才翻到「已复制」（aria 与 aria-live 都换文案）", async () => {
    stubClipboard(() => Promise.resolve())
    render(<CodeBlockCopyButton value="内容" />)
    const button = screen.getByRole("button")
    expect(button.getAttribute("aria-label")).toBe("复制")
    expect(button.hasAttribute("data-copied")).toBe(false)

    await act(async () => {
      fireEvent.click(button)
    })
    await tick()

    // React 给 data-* 布尔值写 "true"
    expect(button.getAttribute("data-copied")).toBe("true")
    expect(button.getAttribute("aria-label")).toBe("已复制")
    expect(screen.getByText("已复制")).not.toBeNull()
  })

  test("copyText 失败（挂超时/拒绝 + execCommand 兜底也失败）不翻状态", async () => {
    stubClipboard(() => Promise.reject(new Error("denied")))
    render(<CodeBlockCopyButton value="内容" />)
    const button = screen.getByRole("button")

    await act(async () => {
      fireEvent.click(button)
    })
    await tick()

    // happy-dom 下 execCommand 兜底也不可用，复制失败保持「复制」
    expect(button.hasAttribute("data-copied")).toBe(false)
    expect(button.getAttribute("aria-label")).toBe("复制")
    expect(screen.queryByText("已复制")).toBeNull()
  })
})
