// stub-openidea-server.mjs —— openidea-server --stdio 的线协议桩（headless 回归用）。
// 模仿上游 openidea-server 的 JSON-RPC 2.0 / Content-Length 帧（协议 v4，形状见
// build/openidea-src/crates/ide-host/src/rpc.rs）：
//   - stdin/stdout：`Content-Length: <n>\r\n\r\n` + n 字节 UTF-8 JSON；日志走 stderr；
//   - 请求 initialize {version} → ServerInfo 形状的 result；
//   - 请求 invoke {window, cmd, args}：
//       echo        → result 原样回显 {cmd, window, args}（供路由断言）；
//       stream      → 先发两条 channel 通知（data: chunk-1/chunk-2）再应答 {cmd, window}；
//       emit_event  → 先发一条 event 通知（targetWindow 为 null 时 window=null 广播）
//                     再应答 {cmd}；
//       slow        → 延迟 300ms 再应答（供在飞请求路由断言）；
//       ghost_reply → 应答未登记的 id=999999（供未知应答丢弃断言）；
//       其他        → JSON-RPC error -32601（模仿上游命令不可远程执行的错误形状）；
//   - 请求 commands → 可用命令清单；
//   - stdin EOF → exit 0（优雅退出语义，宿主关 stdin 即触发）。
// 环境变量 STUB_FRAGMENT=1：每帧拆成两次 write（header+前半 body / 后半 body），
// 间隔 10ms——测宿主的分帧重组。
// 运行：bun script/stub-openidea-server.mjs（node 亦可）；纯 ESM，无依赖。

import process from 'node:process';

const FRAGMENT = process.env.STUB_FRAGMENT === '1';

function log(message) {
  process.stderr.write(`[stub-openidea-server] ${message}\n`);
}

function writeFrame(payload) {
  const body = Buffer.from(payload, 'utf8');
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'utf8');
  if (FRAGMENT) {
    // 两次 write：header+前半 body / 后半 body，间隔 10ms
    const half = Math.floor(body.length / 2);
    process.stdout.write(Buffer.concat([header, body.subarray(0, half)]));
    setTimeout(() => process.stdout.write(body.subarray(half)), 10);
  } else {
    process.stdout.write(Buffer.concat([header, body]));
  }
}

function reply(id, result) {
  writeFrame(JSON.stringify({ jsonrpc: '2.0', id, result }));
}

function replyError(id, code, message) {
  writeFrame(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
}

function notify(method, params) {
  writeFrame(JSON.stringify({ jsonrpc: '2.0', method, params }));
}

function handleInvoke(id, params) {
  const cmd = params?.cmd ?? '';
  const window = params?.window ?? null;
  const args = params?.args ?? {};
  switch (cmd) {
    case 'echo':
      // 原样回显：路由断言核对 cmd/window/args 逐字段完整
      reply(id, { cmd, window, args });
      break;
    case 'stream': {
      // 流式参数 { onOutput: { $channel: <id> } }：两个流值走 channel 通知，
      // 结果另走应答（两路都由宿主按 id/通道登记投回原窗）
      const channelId = args?.onOutput?.['$channel'];
      notify('channel', { id: channelId, data: 'chunk-1' });
      notify('channel', { id: channelId, data: 'chunk-2' });
      reply(id, { cmd, window });
      break;
    }
    case 'emit_event': {
      // targetWindow 缺省 → 本窗；显式 null → window=null（宿主广播语义）
      const target = args?.targetWindow === undefined ? window : args.targetWindow;
      notify('event', { window: target, event: { type: 'FsChanged' } });
      reply(id, { cmd });
      break;
    }
    case 'slow':
      // 故意放慢：应答落地时两条 invoke 都在飞，验证 id 路由不串台
      setTimeout(() => reply(id, { cmd, window }), 300);
      break;
    case 'ghost_reply':
      // 应答一个从未登记的 id：宿主必须静默丢弃（不投任何桥、不失步）
      reply(999999, {});
      break;
    default:
      replyError(id, -32601, `command ${cmd} is not available remotely`);
  }
}

function handleMessage(body) {
  let msg;
  try {
    msg = JSON.parse(body);
  } catch {
    log(`无法解析的帧，丢弃（${body.length}B）`);
    return;
  }
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      // ServerInfo 形状（rpc.rs）：宿主核对 protocol == 4 才算握手完成
      reply(id, { version: 'stub-0', protocol: 4, os: 'macos', arch: 'arm64', home: '/tmp' });
      break;
    case 'commands':
      reply(id, ['echo', 'stream', 'emit_event', 'slow']);
      break;
    case 'invoke':
      handleInvoke(id, params);
      break;
    default:
      if (id === undefined) {
        log(`未知通知 ${method ?? '(无 method)'}，忽略`);
      } else {
        replyError(id, -32601, `method ${method} is not available remotely`);
      }
  }
}

// Content-Length 分帧读取（同宿主侧解析：半帧攒着，齐了再分发）
let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const headerEnd = buf.indexOf('\r\n\r\n');
    if (headerEnd < 0) break;
    let length = -1;
    for (const line of buf.subarray(0, headerEnd).toString('utf8').split('\n')) {
      const match = line.trim().match(/^Content-Length:\s*(\d+)$/i);
      if (match) length = Number(match[1]);
    }
    if (length < 0) {
      log('帧头缺 Content-Length，丢弃缓冲重新同步');
      buf = Buffer.alloc(0);
      return;
    }
    const bodyStart = headerEnd + 4;
    if (buf.length < bodyStart + length) break; // 半帧，等后续字节
    const body = buf.subarray(bodyStart, bodyStart + length).toString('utf8');
    buf = buf.subarray(bodyStart + length);
    handleMessage(body);
  }
});
// EOF = 宿主关 stdin（stopBackend/退出路径）：优雅退出，退出码 0
process.stdin.on('end', () => {
  log('stdin EOF，优雅退出');
  process.exit(0);
});
process.stdin.on('close', () => process.exit(0));
process.stdin.resume();

log(`启动（协议 4${FRAGMENT ? '，STUB_FRAGMENT=1' : ''}）`);
