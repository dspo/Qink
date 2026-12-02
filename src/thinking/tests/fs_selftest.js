// engine:fs 文件操作原语 focused 自测（M2-a1）：读写回环 / 行式切片 / 元数据 / 目录枚举 /
// 递归创建与删除 / 绝对路径（~ 展开 + 相对解析）/ mkdir+readdir 向后兼容 / 缺文件可捕获错误。
// 经 `harness run tests/fs_selftest.js` 执行（e2e_test.py 断言，含 ~ 与相对路径的精确比对）；
// 结果以 {"kind":"fsselftest",...} raw JSON 写 stdout（engine:runtime.print）。
// fs 原语是同步 C 调用，各阶段间 await sleep(0)：切续体重置引擎中断 SLA 时钟。
import { print, sleep } from "engine:runtime";
import {
  mkdir,
  readdir,
  read_file,
  write_file,
  file_info,
  list_dir,
  create_dir,
  remove,
  absolute_path,
} from "engine:fs";

// mkdtemp 式临时目录：固定唯一子目录（时间戳 + 随机数），结束时 remove 清理。
const dir = "/tmp/tjs-fs-selftest-" + Date.now() + "-" + Math.floor(Math.random() * 1e9);

async function main() {
  const r = {};
  r.setupOk = create_dir(dir) === true;
  await sleep(0);

  // ---- write_file → read_file 回环（exact bytes：多行无尾换行，逐字节原样）----
  const content = "alpha\nbeta\ttab\ngamma";
  write_file(dir + "/a.txt", content);
  r.roundtripOk = read_file(dir + "/a.txt") === content;

  // ---- 覆盖写：后写生效，字节数取后者 ----
  write_file(dir + "/a.txt", "first");
  write_file(dir + "/a.txt", "second-content");
  r.overwriteOk = read_file(dir + "/a.txt") === "second-content" && file_info(dir + "/a.txt").size === 14;
  await sleep(0);

  // ---- read_file offset/limit 行式切片（写文件带尾换行，切片应去掉尾行界）----
  write_file(dir + "/lines.txt", "L0\nL1\nL2\nL3\nL4\n");
  r.sliceAllOk = read_file(dir + "/lines.txt") === "L0\nL1\nL2\nL3\nL4";
  r.sliceOffsetOk = read_file(dir + "/lines.txt", 2) === "L2\nL3\nL4";
  r.sliceLimitOk = read_file(dir + "/lines.txt", 1, 2) === "L1\nL2";
  r.sliceTailOk = read_file(dir + "/lines.txt", 3, 99) === "L3\nL4";
  r.sliceEmptyOk = read_file(dir + "/lines.txt", 5) === "";
  write_file(dir + "/empty.txt", "");
  r.sliceEmptyFileOk = read_file(dir + "/empty.txt") === "";
  await sleep(0);

  // ---- file_info：size / isFile / isDir / mtimeMs（墙上时钟 ±1min）----
  const info = file_info(dir + "/a.txt");
  const now = Date.now();
  r.infoOk =
    info.isFile === true && info.isDir === false &&
    info.size === 14 && info.mtimeMs > 0 && Math.abs(now - info.mtimeMs) < 60_000;
  const dirInfo = file_info(dir);
  r.infoDirOk = dirInfo.isDir === true && dirInfo.isFile === false;
  await sleep(0);

  // ---- list_dir：条目名 / size / isDir，按名排序 ----
  write_file(dir + "/f1", "x");
  write_file(dir + "/f2", "");  // 空文件 size=0
  create_dir(dir + "/d");
  const entries = list_dir(dir);
  const byName = {};
  for (const e of entries) {
    byName[e.name] = e;
    if (!(e.isDir === true || e.isDir === false) || typeof e.size !== "number" || typeof e.mtimeMs !== "number")
      byName[e.name] = null;  // 形状缺失即失败
  }
  r.listDirOk =
    byName["a.txt"] !== null && byName["a.txt"] !== undefined && byName["a.txt"].isFile === true && byName["a.txt"].size === 14 &&
    byName["f2"] !== null && byName["f2"] !== undefined && byName["f2"].size === 0 && byName["f2"].isFile === true &&
    byName["d"] !== null && byName["d"] !== undefined && byName["d"].isDir === true &&
    byName["missing"] === undefined;
  await sleep(0);

  // ---- create_dir 递归 + 幂等；mkdir 向后兼容同语义 ----
  r.createDirOk =
    create_dir(dir + "/deep/nested/leaf") === true &&
    create_dir(dir + "/deep/nested/leaf") === false &&
    file_info(dir + "/deep/nested/leaf").isDir === true;
  r.mkdirCompatOk =
    mkdir(dir + "/legacy") === true &&
    mkdir(dir + "/legacy") === false;
  await sleep(0);

  // ---- readdir 向后兼容（names-only 数组）----
  const names = readdir(dir);
  r.readdirCompatOk =
    Array.isArray(names) &&
    names.includes("a.txt") && names.includes("lines.txt") && names.includes("d") &&
    names.every((n) => typeof n === "string");
  await sleep(0);

  // ---- remove：目录递归删净；缺路径 no-op ----
  create_dir(dir + "/r/x/y");
  write_file(dir + "/r/x/y/file.bin", "data");
  const removed = remove(dir + "/r");  // undefined = 成功
  let gone = false;
  try {
    file_info(dir + "/r");
  } catch {
    gone = true;
  }
  const noop = remove(dir + "/r") === undefined && remove(dir + "/never-existed") === undefined;
  r.removeOk = removed === undefined && gone && noop;
  await sleep(0);

  // ---- absolute_path：~ 展开 / 相对解析 / 归一 / 幂等 ----
  r.absTilde = absolute_path("~");          // e2e_test.py 与 HOME 精确比对
  r.absRel = absolute_path("rel.txt");      // 与进程 cwd 精确比对（cwd = 仓库根）
  r.absNormOk = !r.absTilde.includes("~") && r.absTilde.startsWith("/");
  const resolved = absolute_path("./seg/../norm.txt");
  r.absRelOk =
    r.absRel.startsWith("/") && r.absRel.endsWith("/rel.txt") &&
    resolved.endsWith("/norm.txt") && !resolved.includes("/seg/") &&
    absolute_path(r.absRel) === r.absRel;
  await sleep(0);

  // ---- 缺文件：可捕获 PlainError（try/catch 生效即引擎错误面正确）----
  function catchable(fn) {
    try {
      fn();
      return false;
    } catch (e) {
      return String(e).includes("no-such");
    }
  }
  const missing = dir + "/no-such-file";
  r.catchableOk =
    catchable(() => read_file(missing)) &&
    catchable(() => file_info(missing)) &&
    catchable(() => list_dir(dir + "/no-such-dir"));
  await sleep(0);

  // ---- 清理临时目录（递归 remove 后 file_info 应不可见）----
  r.cleanupOk = remove(dir) === undefined;
  let cleaned = false;
  try {
    file_info(dir);
  } catch {
    cleaned = true;
  }
  r.cleanupOk = r.cleanupOk && cleaned;

  print(
    JSON.stringify({
      kind: "fsselftest",
      setupOk: r.setupOk,
      roundtripOk: r.roundtripOk,
      overwriteOk: r.overwriteOk,
      sliceOk: r.sliceAllOk && r.sliceOffsetOk && r.sliceLimitOk && r.sliceTailOk && r.sliceEmptyOk && r.sliceEmptyFileOk,
      infoOk: r.infoOk && r.infoDirOk,
      listDirOk: r.listDirOk,
      createDirOk: r.createDirOk,
      mkdirCompatOk: r.mkdirCompatOk,
      readdirCompatOk: r.readdirCompatOk,
      removeOk: r.removeOk,
      absNormOk: r.absNormOk,
      absRelOk: r.absRelOk,
      catchableOk: r.catchableOk,
      cleanupOk: r.cleanupOk,
      absTilde: r.absTilde,
      absRel: r.absRel,
    })
  );
}

await main();
