/**
 * 标题刻度契约（设计规格 §4）：组件库里带标题的生成件渲染时带 text-heading-16
 * （Geist Sans 600、16/24、−0.02em），且不残留与它打架的 font/text-base/
 * leading-* 字号行高类——多套工具类并存时谁生效取决于样式表顺序，契约就是只留
 * 标题工具类一个权威来源。pi-app 不设对话框，这里的样本是 Card 的标题。
 */
import { afterEach, describe, expect, test } from "bun:test"
import { cleanup, render, screen } from "@testing-library/react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./card"

afterEach(() => cleanup())

describe("标题刻度", () => {
  test("CardTitle 用 text-heading-16，无残留字号行高类", async () => {
    render(
      <Card>
        <CardHeader>
          <CardTitle>标题</CardTitle>
          <CardDescription>说明</CardDescription>
        </CardHeader>
        <CardContent>内容</CardContent>
      </Card>,
    )
    const title = await screen.findByText("标题")
    expect(title.className).toContain("text-heading-16")
    for (const banned of ["text-base", "leading-none", "font-heading", "font-medium"]) {
      expect(title.className).not.toContain(banned)
    }
  })
})
