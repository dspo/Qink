// images 通道自测（issues-1222 #3 段一）：业务 dispatch/队列/session 装配对图片的
// 透传——纯图可发（text 空串 + images 非空）、invalid_images 形状守卫、队列条目
// images 随 drain/泳道迁移/停靠换手/queue_send_now 不丢、无图路径逐字节不变。
// 独立于 dispatch_selftest.js（其 §7 的 queryPiModels await 在无 zu 二进制环境下
// 不收敛，summary 行不达——本文件不依赖该路径）。经 `harness run` 执行
// （ctest images_dispatch）；结果以 {"kind":"selftest","suite":"images_dispatch",...}
// raw JSON 写 stdout，失败抛错（非零退出）。
import { exit, print } from "engine:runtime";
import { createRunScope, currentRunScope, parkedQueue, setCurrentRunScope } from "../business/control.js";
import { handleCommand, parseImages } from "../business/dispatch.js";
import { buildUserTurnContent, buildUserTurnMessage } from "../business/session.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- 8. images 通道（issues-1222 #3 段一）：纯图可发、形状守卫、队列透传、无图路径逐字节不变 ----

const IMG_A = { type: "image", data: "aW1nLWE=", mimeType: "image/png" };
const IMG_B = { type: "image", data: "aW1nLWI=", mimeType: "image/jpeg" };

// 8a. parseImages 形状守卫：缺省/非数组/非法项
check("images.parse_absent_empty", sameJson(parseImages(undefined), []));
check("images.parse_null_empty", sameJson(parseImages(null), []));
check("images.parse_empty_array", sameJson(parseImages([]), []));
check("images.parse_not_array_null", parseImages("nope") === null && parseImages({}) === null);
check("images.parse_bad_type_null", parseImages([{ type: "text", text: "x" }]) === null);
check("images.parse_missing_data_null", parseImages([{ type: "image", mimeType: "image/png" }]) === null);
check("images.parse_empty_data_null", parseImages([{ type: "image", data: "", mimeType: "image/png" }]) === null);
check("images.parse_bad_mime_null", parseImages([{ type: "image", data: "AA==" }]) === null);
check("images.parse_valid_passthrough", sameJson(parseImages([IMG_A, IMG_B]), [IMG_A, IMG_B]));

// 8b. buildUserTurnContent：无图路径逐字节不变（与 buildUserTurnMessage 既有 string 形状一致）
const QUOTES = [{ text: "quoted", source: { rowId: "u1", blockId: "b0", start: 0, end: 3 }, comment: "note" }];
const legacyNoImg = buildUserTurnMessage("hello", QUOTES);
check("content.no_images_is_string", typeof legacyNoImg.content === "string");
check(
  "content.no_images_byte_identical",
  legacyNoImg.content === "hello\n<quote>quoted（引用自 u1:b0[0,3]） — note</quote>",
);
check(
  "content.buildUserTurnContent_no_images_byte_identical",
  buildUserTurnContent("hello", QUOTES) === legacyNoImg.content,
);
check("content.empty_images_string", buildUserTurnContent("hello", [], []) === "hello");
check("content.undefined_images_string", buildUserTurnContent("hello") === "hello");
check("images.no_images_omits_key", !("images" in legacyNoImg) && legacyNoImg.role === "user");

// 8c. 有图 → 块数组；首块 TextBlock 仅在 text 非空时存在
const withText = buildUserTurnMessage("hello", [], [IMG_A]);
check(
  "content.with_text_blocks",
  Array.isArray(withText.content) && withText.content.length === 2
    && withText.content[0].type === "text" && withText.content[0].text === "hello"
    && withText.content[1].type === "image" && withText.content[1].data === IMG_A.data
    && withText.content[1].mimeType === IMG_A.mimeType,
);
const pureImage = buildUserTurnMessage("", [], [IMG_A, IMG_B]);
check(
  "content.pure_image_no_text_block",
  Array.isArray(pureImage.content) && pureImage.content.length === 2
    && pureImage.content.every((b) => b.type === "image"),
);
const quotedWithImage = buildUserTurnMessage("hi", QUOTES, [IMG_A]);
check(
  "content.quotes_plus_image_text_block_first",
  Array.isArray(quotedWithImage.content) && quotedWithImage.content.length === 2
    && quotedWithImage.content[0].type === "text"
    && quotedWithImage.content[0].text.includes("<quote>") === true,
);

// 8d. dispatch：纯图开轮（text 空串）；invalid_images；missing_text 仅两者皆空
setCurrentRunScope(undefined);
parkedQueue.clearQueued();
let idleTurn = null;
const imgRoutes = {
  startTurn: (text, quotes, images) => {
    idleTurn = { text, quotes, images };
  },
  queueList: (items) => {
    imgSnap = items.slice();
  },
};
let imgSnap = [];
const pureSend = handleCommand(JSON.stringify({ cmd: "user_message", images: [IMG_A] }), imgRoutes);
check("images.pure_user_message_starts_turn", pureSend.ok === true && pureSend.queued === "turn_start");
check(
  "images.pure_turn_text_empty_images_kept",
  idleTurn !== null && idleTurn.text === "" && sameJson(idleTurn.images, [IMG_A]),
);
const badImages = handleCommand(JSON.stringify({ cmd: "user_message", text: "x", images: [{ type: "image" }] }), imgRoutes);
check("images.invalid_images_rejected", badImages.ok === false && badImages.error === "invalid_images");
const notArrayImages = handleCommand(JSON.stringify({ cmd: "user_message", text: "x", images: "nope" }), imgRoutes);
check("images.not_array_rejected", notArrayImages.ok === false && notArrayImages.error === "invalid_images");
const stillMissing = handleCommand(JSON.stringify({ cmd: "user_message", text: "", images: [] }), imgRoutes);
check("images.empty_text_empty_images_missing_text", stillMissing.ok === false && stillMissing.error === "missing_text");
const noTextNoImages = handleCommand(JSON.stringify({ cmd: "user_message" }), imgRoutes);
check("images.absent_text_absent_images_missing_text", noTextNoImages.ok === false && noTextNoImages.error === "missing_text");
const followPure = handleCommand(JSON.stringify({ cmd: "follow_up", images: [IMG_B] }), imgRoutes);
check("images.pure_follow_up_starts_turn", followPure.ok === true && followPure.queued === "turn_start" && idleTurn.text === "" && sameJson(idleTurn.images, [IMG_B]));
const sendQueuePure = handleCommand(JSON.stringify({ cmd: "send", mode: "queue", images: [IMG_A] }), imgRoutes);
check("images.pure_send_queue_starts_turn", sendQueuePure.ok === true && sendQueuePure.queued === "turn_start");
const sendSteerIdle = handleCommand(JSON.stringify({ cmd: "send", mode: "steer", images: [IMG_A] }), imgRoutes);
check("images.pure_send_steer_idle_rejected", sendSteerIdle.ok === false && sendSteerIdle.error === "idle_no_run");

// 8e. 运行态：队列条目带 images；queue_send_now 透传；drain 不丢图；set_mode 泳道迁移保留
setCurrentRunScope(createRunScope());
const imgScope = currentRunScope();
const q1 = handleCommand(JSON.stringify({ cmd: "send", mode: "queue", text: "with-img", images: [IMG_A] }), imgRoutes);
check("images.running_send_queue_enqueued", q1.ok === true && q1.queued === "follow_up");
const q2 = handleCommand(JSON.stringify({ cmd: "send", mode: "steer", images: [IMG_B] }), imgRoutes);
check("images.running_send_steer_enqueued", q2.ok === true && q2.queued === "steering");
check(
  "images.queue_snapshot_carries_images",
  imgSnap.length === 2
    && sameJson(imgSnap.find((it) => it.text === "with-img").images, [IMG_A])
    && sameJson(imgSnap.find((it) => it.text === "").images, [IMG_B]),
);
const qModeSwitch = handleCommand(
  JSON.stringify({ cmd: "queue_set_mode", id: imgSnap.find((it) => it.text === "").id, mode: "queue" }),
  imgRoutes,
);
check(
  "images.set_mode_migration_keeps_images",
  qModeSwitch.ok === true
    && imgScope.pending.listQueued().every((it) => it.images.length === 1)
    && sameJson(imgScope.pending.listQueued().find((it) => it.text === "").images, [IMG_B]),
);
const drainedImg = imgScope.pending.drainFollowUp();
check(
  "images.drain_carries_images_and_block_content",
  drainedImg.length === 2
    && sameJson(drainedImg[0].images, [IMG_A])
    && Array.isArray(drainedImg[0].message.content)
    && drainedImg[0].message.content[drainedImg[0].message.content.length - 1].type === "image"
    && sameJson(drainedImg[1].images, [IMG_B])
    && Array.isArray(drainedImg[1].message.content)
    && drainedImg[1].message.content.every((b) => b.type === "image"),
);
// 停靠换手：export/import 后 images 仍在
imgScope.pending.importQueued(drainedImg.map((d, i) => ({ id: "qx" + i, lane: "follow_up", message: d.message, text: d.text, quotes: d.quotes, images: d.images, mode: "queue" })));
parkedQueue.clearQueued();
parkedQueue.importQueued(imgScope.pending.exportQueued());
imgScope.pending.clearQueued();
setCurrentRunScope(undefined);
check(
  "images.parked_import_keeps_images",
  parkedQueue.listQueued().length === 2 && parkedQueue.listQueued().every((it) => it.images.length === 1),
);
// queue_send_now：空闲态摘停靠条目 → startTurn 携 images
idleTurn = null;
const sendNowImg = handleCommand(JSON.stringify({ cmd: "queue_send_now", id: parkedQueue.listQueued()[0].id }), imgRoutes);
// 空闲态 queue_send_now 走 startIdleTurn（queued="turn_start"，与既有空闲语义一致）；
// 运行态才是 queued="queue_send_now"（interrupt 分支，见 dispatch_selftest 既有断言）。
check(
  "images.queue_send_now_carries_images",
  sendNowImg.ok === true && sendNowImg.queued === "turn_start"
    && idleTurn !== null && idleTurn.text === "with-img" && sameJson(idleTurn.images, [IMG_A]),
);
parkedQueue.clearQueued();

// 8f. 无图命令的事件/队列形状零变化：images 恒为 []（既有断言不依赖该字段，显式锁定）
const plainScope = createRunScope();
setCurrentRunScope(plainScope);
handleCommand('{"cmd":"send","text":"plain","mode":"queue"}', imgRoutes);
check("images.plain_queue_entry_empty_images", plainScope.pending.listQueued()[0].images.length === 0);
check(
  "images.plain_drain_content_string",
  typeof plainScope.pending.drainFollowUp()[0].message.content === "string",
);
setCurrentRunScope(undefined);


// ---- 汇总 ----

const ok = failures.length === 0;
print(JSON.stringify({ kind: "selftest", suite: "images_dispatch", ok, checks, failures }));
if (!ok) throw new Error("images_dispatch_selftest failed: " + JSON.stringify(failures));
exit(0);
