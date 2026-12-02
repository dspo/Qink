// 插件 SDK focused 自测（M7-c）：engine:plugin 能力面 + 工具桥 + agent 可见性。
// 经 `harness run tests/plugin_sdk_selftest.js --config pluginManifest=<abs>/plugin.json` 执行；
// 结果以 {"kind":"pluginsdkselftest",...} raw JSON 写 stdout（e2e_test.py 断言）。
// 覆盖：loadPlugin/list/exports（仅函数导出）/callPlugin（RPC → 插件函数 → 结果）/事件上报/
// 错误面（未导出函数、未加载插件，均可捕获）/unloadPlugin；loadPluginTools 按 manifest
// tools 元数据注册工具 → dispatch 端到端；`_` 私有导出不暴露；清理后 plugins() 为空。
import { print, sleep } from "engine:runtime";
import * as plugin from "engine:plugin";
import { allTools, dispatch, getTool } from "../business/tools.js";
import { loadPluginTools } from "../business/plugins.js";

const cfg = globalThis.__config || {};
const manifest = cfg.pluginManifest || "";
const r = {};

async function main() {
  r.configOk = typeof manifest === "string" && manifest !== "";
  if (!r.configOk) {
    print(JSON.stringify({ kind: "pluginsdkselftest", ok: false, ...r }));
    return;
  }

  // ---- 未加载插件：loadPlugin 缺文件可捕获（不 spawn、无残留）----
  let missingThrew = false;
  try {
    plugin.loadPlugin(manifest + ".missing");
  } catch {
    missingThrew = true;
  }
  r.missingOk = missingThrew;
  await sleep(0);

  // ---- loadPlugin → id；plugins() 形状；导出表只含函数（常量不上报）----
  const id = plugin.loadPlugin(manifest);
  r.loadOk = id === "weather";
  const list = plugin.plugins();
  r.listOk = list.length === 1 && list[0].id === "weather" && list[0].alive === true;
  const exports = plugin.pluginExports("weather");
  r.exportsOk =
    exports.includes("get_weather") && exports.includes("ping") &&
    exports.includes("_internal") && !exports.includes("version");
  await sleep(0);

  // ---- callPlugin：JSON 参数 → 子进程函数 → JSON 结果；事件上报可观测 ----
  const weather = await plugin.callPlugin("weather", "get_weather", [{ city: "Paris" }]);
  r.callOk =
    weather !== null && typeof weather === "object" &&
    weather.city === "Paris" && weather.tempC === 21 && weather.condition === "sunny";
  const pong = await plugin.callPlugin("weather", "ping", []);
  r.pingOk = pong === "pong";
  const events = plugin.pluginEvents("weather");
  r.eventsOk = events.some(
    (e) => e.type === "weather_queried" && e.payload && e.payload.city === "Paris",
  );
  await sleep(0);

  // ---- 错误面：未导出函数 / 未加载插件 → reject 可捕获 ----
  let notExported = false;
  try {
    await plugin.callPlugin("weather", "nope", []);
  } catch (e) {
    notExported = String(e).includes("function not exported");
  }
  let unknownPlugin = false;
  try {
    await plugin.callPlugin("no.such.plugin", "ping", []);
  } catch (e) {
    unknownPlugin = String(e).includes("plugin not loaded");
  }
  r.errorOk = notExported && unknownPlugin;
  await sleep(0);

  // ---- unloadPlugin：幂等面（二次 false）+ 卸载后调用失败 ----
  r.unloadOk =
    plugin.unloadPlugin("weather") === true &&
    plugin.unloadPlugin("weather") === false &&
    plugin.plugins().length === 0;
  let afterUnload = false;
  try {
    await plugin.callPlugin("weather", "ping", []);
  } catch {
    afterUnload = true;
  }
  r.afterUnloadOk = afterUnload;
  await sleep(0);

  // ---- 工具桥：loadPluginTools 按 manifest.tools 元数据注册工具，dispatch 端到端 ----
  const loaded = loadPluginTools([manifest]);
  r.toolsOk =
    loaded.length === 1 && loaded[0].id === "weather" &&
    loaded[0].tools.includes("weather__get_weather") &&
    loaded[0].tools.includes("weather__ping") &&
    !loaded[0].tools.includes("weather___internal");
  const tool = allTools().find((t) => t.name === "weather__get_weather");
  r.registeredOk =
    getTool("weather__get_weather") !== null && tool !== undefined &&
    typeof tool.description === "string" && tool.description.includes("Look up") &&
    Array.isArray(tool.input_schema.required) &&
    tool.input_schema.required.includes("city");
  const result = await dispatch("weather__get_weather", { city: "Tokyo" });
  let parsed = null;
  try {
    parsed = JSON.parse(result.output);
  } catch {
    parsed = null;
  }
  r.dispatchOk =
    result.isError === false && parsed !== null &&
    parsed.city === "Tokyo" && parsed.tempC === 21 && parsed.condition === "sunny" &&
    result.details && result.details.plugin === "weather" &&
    result.details.function === "get_weather";
  const ping = await dispatch("weather__ping", {});
  r.dispatchPingOk = ping.isError === false && ping.output === "pong";
  await sleep(0);

  // ---- 清理：工具仍注册（defineTool 无撤销语义），插件宿主卸载后无残留 ----
  r.cleanupOk =
    plugin.unloadPlugin("weather") === true && plugin.plugins().length === 0 &&
    plugin.pluginEvents("weather").length === 0;

  const ok = r.configOk && r.missingOk && r.loadOk && r.listOk && r.exportsOk && r.callOk &&
    r.pingOk && r.eventsOk && r.errorOk && r.unloadOk && r.afterUnloadOk && r.toolsOk &&
    r.registeredOk && r.dispatchOk && r.dispatchPingOk && r.cleanupOk;
  print(JSON.stringify({ kind: "pluginsdkselftest", ok, ...r }));
  if (!ok) throw new Error("plugin_sdk_selftest failed: " + JSON.stringify(r));
}

await main();
