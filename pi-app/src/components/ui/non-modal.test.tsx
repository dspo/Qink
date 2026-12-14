/**
 * 非模态契约（设计规格 §4「菜单与弹层非模态」）：DropdownMenu / ContextMenu /
 * Select / Popover 打开时，页面不进模态——
 *   1. 弹层外的按钮不被盖 aria-hidden（Base UI 的 FloatingFocusManager 只在
 *      modal=true 时 markOthers(ariaHidden: true)）；
 *   2. 不出现蒙层元素（modal=true 时 Positioner 渲染 InternalBackdrop——
 *      fixed inset-0 的 presentation div，挡住外面的指针交互）；
 *   3. 页面滚动不被锁（html/body 上没有内联 overflow:hidden）；
 *   4. 外面的按钮仍可聚焦。
 * 断言取自 Base UI 1.9 的实际实现——modal=true 下 (1)(2) 必然失败。
 *
 * 例外：Base UI 1.9 把根级右键菜单硬编码成模态（MenuPopup 固定传
 * modal: isContextMenu，Positioner 对 context-menu 父型无视 modal prop 照常
 * 渲染 InternalBackdrop），modal={false} 挡不住蒙层与 aria-hidden——只钉它
 * 仍然成立的部分：不锁滚动、外面的按钮可聚焦（见 ContextMenu 用例内的注）。
 */
import { afterEach, describe, expect, test } from "bun:test"
import type * as React from "react"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./dropdown-menu"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "./context-menu"
import { Popover, PopoverContent, PopoverTrigger } from "./popover"
import { Select, SelectContent, SelectItem, SelectTrigger } from "./select"

// happy-dom 下动画 promise 永不完成，弹层的退出动画会卡住不卸载；
// BASE_UI_ANIMATIONS_DISABLED 是 Base UI 的官方开关，让开合动画立即结束。
const globalFlags = globalThis as { BASE_UI_ANIMATIONS_DISABLED?: boolean }
globalFlags.BASE_UI_ANIMATIONS_DISABLED = true

afterEach(() => cleanup())

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** 打开后页面仍是非模态的：不锁滚动、外面的按钮可聚焦 */
function expectPageStaysInteractive(outside: HTMLElement): void {
  expect(document.documentElement.style.overflow).toBe("")
  expect(document.body.style.overflow).toBe("")
  outside.focus()
  expect(document.activeElement).toBe(outside)
}

/** DropdownMenu/Select/Popover 的加强断言：外面无 aria-hidden、无蒙层 */
function expectNoModalArtifacts(outside: HTMLElement): void {
  expect(outside.closest('[aria-hidden="true"]')).toBeNull()
  expect(outside.inert).toBe(false)
  // InternalBackdrop 是 fixed inset-0 的 presentation div（挡指针交互的蒙层）
  expect(document.querySelector('div[data-base-ui-inert][role="presentation"]')).toBeNull()
}

function Harness({ slot }: { slot: React.ReactNode }) {
  return (
    <>
      <button type="button">外面的按钮</button>
      {slot}
    </>
  )
}

describe("非模态契约", () => {
  test("DropdownMenu 打开时背景保持可交互", async () => {
    render(
      <Harness
        slot={
          <DropdownMenu>
            <DropdownMenuTrigger>菜单</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>条目</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />,
    )
    fireEvent.click(screen.getByText("菜单"))
    expect(await screen.findByText("条目")).not.toBeNull()
    const outside = screen.getByText("外面的按钮")
    expectPageStaysInteractive(outside)
    expectNoModalArtifacts(outside)
  })

  test("ContextMenu 打开时不锁滚动、外面可聚焦", async () => {
    render(
      <Harness
        slot={
          <ContextMenu>
            <ContextMenuTrigger>右键区</ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem>条目</ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        }
      />,
    )
    fireEvent.contextMenu(screen.getByText("右键区"))
    expect(await screen.findByText("条目")).not.toBeNull()
    // Base UI 1.9 的根级右键菜单无视 modal={false}（见文件头注）——蒙层与
    // aria-hidden 挡不住，但滚动不锁、聚焦不被夺走这两条仍然成立。
    expectPageStaysInteractive(screen.getByText("外面的按钮"))
  })

  test("Select 打开时背景保持可交互", async () => {
    render(
      <Harness
        slot={
          <Select>
            <SelectTrigger>选择</SelectTrigger>
            <SelectContent>
              <SelectItem value="a">甲</SelectItem>
            </SelectContent>
          </Select>
        }
      />,
    )
    fireEvent.click(screen.getByText("选择"))
    expect(await screen.findByText("甲")).not.toBeNull()
    const outside = screen.getByText("外面的按钮")
    expectPageStaysInteractive(outside)
    expectNoModalArtifacts(outside)
  })

  test("Popover 打开时背景保持可交互（默认本就非模态）", async () => {
    render(
      <Harness
        slot={
          <Popover>
            <PopoverTrigger>弹层</PopoverTrigger>
            <PopoverContent>
              <div>内容</div>
            </PopoverContent>
          </Popover>
        }
      />,
    )
    fireEvent.click(screen.getByText("弹层"))
    expect(await screen.findByText("内容")).not.toBeNull()
    const outside = screen.getByText("外面的按钮")
    expectPageStaysInteractive(outside)
    expectNoModalArtifacts(outside)
  })
})
