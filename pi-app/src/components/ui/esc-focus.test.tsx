/**
 * 关闭与焦点契约（设计规格 §4）：Esc 关闭 DropdownMenu / Popover / Select /
 * 关闭后焦点回到触发器。pi-app 不设对话框：要用户当场回应的请求都是对话内的
 * 卡（components/ui/prompt-card），看图面也是就地展开的查看器。
 * Base UI 1.9 的 Esc 监听挂在 document 的 keydown 上，happy-dom 下可测。
 */
import { afterEach, describe, expect, jest, test } from "bun:test"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "./popover"
import { Select, SelectContent, SelectItem, SelectTrigger } from "./select"

afterEach(() => cleanup())

// happy-dom 下动画 promise 永不完成，弹层的退出动画会卡住不卸载（Select 实测
// 卡在 data-closed）；BASE_UI_ANIMATIONS_DISABLED 是 Base UI 的官方开关，让
// 开合动画立即结束，Esc 后弹层同步卸载、焦点同步归还。
const globalFlags = globalThis as { BASE_UI_ANIMATIONS_DISABLED?: boolean }
globalFlags.BASE_UI_ANIMATIONS_DISABLED = true

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** 按 Esc（Base UI 在 document 上监听 keydown） */
function pressEscape(): void {
  fireEvent.keyDown(document, { key: "Escape" })
}

describe("Esc 关闭与焦点归还", () => {
  test("Esc 关 DropdownMenu，焦点回到触发器", async () => {
    render(
      <DropdownMenu>
        <DropdownMenuTrigger>菜单</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>条目</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    )
    const trigger = screen.getByText("菜单")
    fireEvent.click(trigger)
    expect(await screen.findByText("条目")).not.toBeNull()
    pressEscape()
    await tick()
    expect(screen.queryByText("条目")).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  test("Esc 关 Popover，焦点回到触发器", async () => {
    render(
      <Popover>
        <PopoverTrigger>弹层</PopoverTrigger>
        <PopoverContent>
          <div>内容</div>
        </PopoverContent>
      </Popover>,
    )
    const trigger = screen.getByText("弹层")
    fireEvent.click(trigger)
    expect(await screen.findByText("内容")).not.toBeNull()
    pressEscape()
    await tick()
    expect(screen.queryByText("内容")).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  test("Esc 关 Select（收起 + 焦点回到触发器）", async () => {
    const onOpenChange = jest.fn()
    render(
      <Select onOpenChange={onOpenChange}>
        <SelectTrigger>选择</SelectTrigger>
        <SelectContent>
          <SelectItem value="a">甲</SelectItem>
        </SelectContent>
      </Select>,
    )
    const trigger = screen.getByText("选择")
    fireEvent.click(trigger)
    expect(await screen.findByText("甲")).not.toBeNull()
    pressEscape()
    await tick()
    // Select 的关闭契约钉在状态上：onOpenChange(false) 触发、触发器收起、
    // 焦点归还。弹层 DOM 在 happy-dom 里会以 data-closed 残留（退出动画的
    // transition 事件永不触发，卸载回调之后弹出层又被重建）——真实浏览器
    // 不会这样，所以不按卸载断言；关态本身由 aria-expanded 与回调钉死。
    expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything())
    expect(trigger.getAttribute("aria-expanded")).toBe("false")
    expect(document.activeElement).toBe(trigger)
  })
})
