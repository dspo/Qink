// 只读 localhost 发布服务：模拟 GitHub Releases 的两条静态路径
//   GET/HEAD /dspo/Qink/releases/latest/download/steer-update.json  -> 302 到版本化清单
//   GET/HEAD /dspo/Qink/releases/download/<tag>/<asset>              -> 文件字节
// 默认只绑定 127.0.0.1:3314；端口占用直接失败，不静默换端口。
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import {
  DEFAULT_PORT, MANIFEST_ASSET, RELEASE_BASE_PATH, assetRoute, validateTag,
} from "./protocol";

export interface ServeOptions {
  root: string;
  port?: number;
  hostname?: string;
}

export interface ReleaseServer {
  url: string;
  port: number;
  stop(): void;
}

function readLatestTag(root: string): string | null {
  const path = resolve(root, "latest");
  if (!existsSync(path)) return null;
  const tag = readFileSync(path, "utf8").trim();
  if (validateTag(tag)) return null;
  return tag;
}

function safeAsset(root: string, tag: string, file: string): string | null {
  if (validateTag(tag)) return null;
  if (file !== MANIFEST_ASSET && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file)) return null;
  const releaseRoot = resolve(root, "releases", tag);
  if (!existsSync(releaseRoot)) return null;
  const candidate = resolve(releaseRoot, file);
  if (candidate !== releaseRoot && !candidate.startsWith(`${releaseRoot}${sep}`)) return null;
  if (!existsSync(candidate)) return null;
  try {
    const real = realpathSync(candidate);
    const realRelease = realpathSync(releaseRoot);
    if (real !== realRelease && !real.startsWith(`${realRelease}${sep}`)) return null;
    if (!statSync(real).isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

type RangeResult =
  | { kind: "none" }
  | { kind: "ok"; start: number; end: number }
  | { kind: "invalid" }
  | { kind: "unsatisfiable" };

function parseSingleRange(header: string | null, size: number): RangeResult {
  if (header === null) return { kind: "none" };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return { kind: "invalid" };
  const startRaw = m[1] ?? "";
  const endRaw = m[2] ?? "";
  if (startRaw === "" && endRaw === "") return { kind: "invalid" };
  if (startRaw === "") {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "invalid" };
    if (suffix >= size) return { kind: "ok", start: 0, end: size - 1 };
    return { kind: "ok", start: size - suffix, end: size - 1 };
  }
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0) return { kind: "invalid" };
  if (start >= size) return { kind: "unsatisfiable" };
  let end = endRaw === "" ? size - 1 : Number(endRaw);
  if (!Number.isSafeInteger(end) || end < 0) return { kind: "invalid" };
  if (end < start) return { kind: "invalid" };
  end = Math.min(end, size - 1);
  return { kind: "ok", start, end };
}

function rangeNotSatisfiable(size: number): Response {
  return new Response("Range Not Satisfiable\n", {
    status: 416,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Range": `bytes */${size}`,
      "Accept-Ranges": "bytes",
    },
  });
}

function notFound(): Response {
  return new Response("Not Found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

function methodNotAllowed(): Response {
  return new Response("Method Not Allowed\n", {
    status: 405,
    headers: { "Content-Type": "text/plain; charset=utf-8", Allow: "GET, HEAD" },
  });
}

export function createHandler(root: string): (req: Request) => Promise<Response> | Response {
  const base = `${RELEASE_BASE_PATH}/releases`;
  return (req: Request): Response | Promise<Response> => {
    if (req.method !== "GET" && req.method !== "HEAD") return methodNotAllowed();
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return notFound();
    }
    const path = url.pathname;
    const latestPrefix = `${base}/latest/download/`;
    if (path.startsWith(latestPrefix)) {
      const file = path.slice(latestPrefix.length);
      if (file !== MANIFEST_ASSET) return notFound();
      const tag = readLatestTag(root);
      if (!tag) return notFound();
      return new Response(null, { status: 302, headers: { Location: assetRoute(tag, file) } });
    }
    const downloadPrefix = `${base}/download/`;
    if (!path.startsWith(downloadPrefix)) return notFound();
    const rest = path.slice(downloadPrefix.length).split("/");
    if (rest.length !== 2) return notFound();
    let tag: string;
    let file: string;
    try {
      tag = decodeURIComponent(rest[0]!);
      file = decodeURIComponent(rest[1]!);
    } catch {
      return notFound();
    }
    const safe = safeAsset(root, tag, file);
    if (!safe) return notFound();
    const stat = statSync(safe);
    const contentType =
      file === MANIFEST_ASSET ? "application/json; charset=utf-8" : "application/octet-stream";
    const range = parseSingleRange(req.headers.get("range"), stat.size);
    if (range.kind === "invalid") return rangeNotSatisfiable(stat.size);
    if (range.kind === "unsatisfiable") return rangeNotSatisfiable(stat.size);
    if (range.kind === "ok") {
      const length = range.end - range.start + 1;
      const headers: Record<string, string> = {
        "Content-Type": contentType,
        "Content-Length": String(length),
        "Content-Range": `bytes ${range.start}-${range.end}/${stat.size}`,
        "Accept-Ranges": "bytes",
      };
      if (req.method === "HEAD") return new Response(null, { status: 206, headers });
      return new Response(Bun.file(safe).slice(range.start, range.end + 1), { status: 206, headers });
    }
    const headers: Record<string, string> = {
      "Content-Length": String(stat.size),
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
    };
    if (req.method === "HEAD") return new Response(null, { status: 200, headers });
    return new Response(Bun.file(safe), { status: 200, headers });
  };
}

export function startReleaseServer(opts: ServeOptions): ReleaseServer {
  const port = opts.port ?? DEFAULT_PORT;
  const hostname = opts.hostname ?? "127.0.0.1";
  if (hostname !== "127.0.0.1" && hostname !== "localhost" && hostname !== "::1") {
    throw new Error("release server must bind to a loopback address");
  }
  const handler = createHandler(opts.root);
  const server = Bun.serve({
    hostname,
    port,
    fetch: handler,
    error() {
      return new Response("Internal Server Error\n", { status: 500 });
    },
  });
  const displayHost = hostname === "::1" ? "[::1]" : hostname;
  const boundPort = server.port ?? port;
  return {
    url: `http://${displayHost}:${boundPort}`,
    port: boundPort,
    stop: () => server.stop(true),
  };
}
