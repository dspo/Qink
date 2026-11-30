/**
 * 用户的面板编辑要告诉模型什么（搬自  的 todos/steer.ts）。
 *
 * 面板是 `_zu/todos/write` 的唯一调用方，所以那里每一次成功写入都是模型
 * 不知道的用户编辑——模型上次看到的计划是它自己 `todo_*` 调用的结果。两条
 * 引导规则：
 *
 * - 每条编辑变成对话里的一条事实备注，说明改了什么；会话在两轮之间时，
 *   备注还会唤醒一轮，让模型现在就重读计划，而不是凭记忆行事；
 * - 删除更进一步：正在跑的一轮可能恰好在执行用户刚删掉的条目，所以先打断
 *   这一轮。随后的备注告诉模型条目已删除、不得加回来。
 *
 * 回合运行中的编辑把备注排队，等这一轮落定（`agent_settled`）再发出。用户
 * 自己造成的落定（abort）只冲刷不唤醒——用户说了停，计划备注不能靠开一轮
 * 来推翻它。
 */

import type { TodoFile } from "./core";

/** 计划备注的会话条目类型（`display: true`，进上下文）。 */
export const PLAN_NOTE_TYPE = "zu.plan.note";

/** 引导所需端口：会话的空闲状态、打断，以及一条能唤醒模型的注入。 */
export interface PlanSteerPorts {
  /** 会话的模型是否在两轮之间。 */
  idle(): boolean;
  /** 打断正在跑的一轮。 */
  abort(): Promise<void>;
  /** 把一条备注放进对话；`wake` 同时开启一轮。 */
  inject(text: string, options: { wake: boolean }): Promise<void>;
  /** 线日志一行。 */
  log?(line: string): void;
}

/** 一次面板编辑贡献的事实。 */
export interface PlanEditFacts {
  kind: string;
  /** 受影响条目的标题，在操作前从计划里解析。 */
  title?: string;
  /** `update` 时用户设的状态（done / pending）。 */
  status?: string;
}

/** 每条编辑一个要点。删除的要点带指令——模型必须放下条目，而不是悼念它。 */
export function noteFor(edit: PlanEditFacts): string | null {
  const title = edit.title ? ` "${edit.title}"` : "";
  switch (edit.kind) {
    case "add":
      return `added${title}`;
    case "update":
      if (edit.status === "done") return `marked${title} done`;
      if (edit.status === "pending") return `reopened${title} — it needs work again`;
      return `updated${title}`;
    case "promote":
      return `promoted${title} into a task group`;
    case "remove":
      return `removed${title} — it is gone from the plan; do not re-add it and do not keep working on it`;
    case "writeGroups":
      return "restructured the task groups";
    default:
      return null;
  }
}

/** 整条备注：编辑作为要点，最后是常驻指令。 */
export function formatPlanNotes(notes: string[]): string {
  return [
    "The user just edited the shared TODO plan:",
    ...notes.map((note) => `- ${note}`),
    "Re-read the plan (todo_list) before you continue.",
  ].join("\n");
}

/** 从线 op 里抽出备注事实，标题按操作前的计划解析（删除的标题只在那里）。 */
export function planEditFacts(op: unknown, before: TodoFile): PlanEditFacts {
  if (typeof op !== "object" || op === null) return { kind: "" };
  const record = op as Record<string, unknown>;
  const kind = typeof record.kind === "string" ? record.kind : "";
  const titleById = (id: string): string | undefined => {
    for (const todo of before.todos) if (todo.id === id) return todo.title;
    for (const group of before.groups) {
      for (const todo of group.todos) if (todo.id === id) return todo.title;
    }
    return undefined;
  };
  switch (kind) {
    case "add":
      return { kind, ...(typeof record.title === "string" ? { title: record.title } : {}) };
    case "update": {
      const id = typeof record.id === "string" ? record.id : "";
      return {
        kind,
        ...(titleById(id) ? { title: titleById(id) } : {}),
        ...(typeof record.status === "string" ? { status: record.status } : {}),
      };
    }
    case "promote":
    case "remove": {
      const id = typeof record.id === "string" ? record.id : "";
      return { kind, ...(titleById(id) ? { title: titleById(id) } : {}) };
    }
    default:
      return { kind };
  }
}

/** 一个会话的引导状态。 */
export class PlanSteer {
  private pending: string[] = [];

  constructor(private readonly ports: PlanSteerPorts) {}

  /**
   * 记录一次成功的面板编辑并引导。空闲 → 备注立刻发出并唤醒模型。运行中 →
   * 备注排队（落定时冲刷），但删除会先打断这一轮，模型就无法把已删掉的
   * 条目做完。
   */
  async afterEdit(edit: PlanEditFacts): Promise<void> {
    const note = noteFor(edit);
    if (!note) return;
    if (edit.kind === "remove" && !this.ports.idle()) {
      try {
        await this.ports.abort();
      } catch (error) {
        this.ports.log?.(`plan steer: abort failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.pending.push(note);
    if (this.ports.idle()) await this.flush(true);
  }

  /**
   * 把排队的备注作为一条对话消息发出。`wake` 决定模型是否被唤醒现在反应
   * （自己落定的一轮），还是备注只进入上下文（用户停了这一轮）。
   */
  async flush(wake: boolean): Promise<void> {
    if (this.pending.length === 0) return;
    const notes = this.pending.splice(0);
    try {
      await this.ports.inject(formatPlanNotes(notes), { wake });
    } catch (error) {
      this.ports.log?.(`plan steer: inject failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 会话释放：丢弃未发出的备注（已经没有会话可提醒）。 */
  clear(): void {
    this.pending = [];
  }
}
