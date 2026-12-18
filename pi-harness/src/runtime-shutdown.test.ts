import { describe, expect, test } from "bun:test";
import { settleModelRuntimeCredentials } from "./runtime";

describe("shutdown 凭据写入收尾", () => {
  test("等待每个 runtime settleCredentialWrites；单个失败不阻断其余并吞掉聚合异常", async () => {
    const calls: string[] = [];
    await settleModelRuntimeCredentials([
      {
        settleCredentialWrites: async () => {
          calls.push("first");
        },
      },
      undefined,
      {
        settleCredentialWrites: async () => {
          calls.push("second");
          throw new Error("disk gone");
        },
      },
      {
        settleCredentialWrites: async () => {
          calls.push("third");
        },
      },
    ]);
    expect(calls).toEqual(["first", "second", "third"]);
  });
});
