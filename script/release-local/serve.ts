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
    const headers: Record<string, string> = {
      "Content-Length": String(stat.size),
      "Content-Type": file === MANIFEST_ASSET ? "application/json; charset=utf-8" : "application/octet-stream",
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
