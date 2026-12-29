/**
 * Micro-skills：从 run 的 shell 命令与输出里学习 repo 级环境事实（TokenEconomizer
 * microskills/envfacts + lifecycle 的 TS 移植；MIT 出处见 economizer/README.md）。
 *
 * 默认（microskills=envfacts）完全无模型调用：识别「同一意图下某命令形式失败、另一
 * 形式成功」等 recurring shapes，经 3 次跨 run 确认（代码事实按编辑文件去重）晋升，
 * 矛盾按衰减分数退役，过 firing gate 后才进入 section。section 按会话 creation
 * 时间冻结（facts 带 promotedAt/retiredAt），会话内不随 repo 状态变化，保护 prompt
 * cache。
 */

import { createHash } from "node:crypto";
import type { JsonValue } from "@earendil-works/chord/json";
import type { JsonObject } from "@earendil-works/pi-durable";
import type { MicroFactState, RepoEconomizerState } from "./docs";
import type { ResolvedEconomizerOptions } from "./config";
import { isRecord, type ToolInvocation } from "./transcript";

// ── lifecycle 常量（对齐原仓 microskills/lifecycle.py）────────────────────────

export const K_PROMOTE = 3;
export const GAMMA = 0.8;
export const LAMBDA = 5.0;
export const SCORE_FLOOR = 0.0;
export const HARD_KILL = true;
export const FIRE_GATE = 0.4;
export const FIRE_MIN_N = 4;
export const CONTRADICT_STREAK = 2;
export const MAX_FACTS = 4;
export const MAX_TOKENS = 150;
export const HEADER = "# environment facts learned from earlier sessions in this repository";
const LINT_RE =
  /\b(skip|no need|don'?t|do not|stop|done|completed?|finish(?:ed)?|verify|verification|instead of (?:running|testing))\b/i;

// ── 词汇表（原仓 GENERIC：全生态一起读）──────────────────────────────────────

const INTERPRETERS = new Set([
  "python", "python2", "python3", "pypy", "pypy3", "py",
  "node", "nodejs", "deno", "bun", "tsx", "ts-node",
  "ruby", "perl", "php", "Rscript", "julia", "lua", "elixir",
]);
const RUNNER_HEADS = new Set([
  "pytest", "py.test", "tox", "nox", "nosetests", "trial",
  "jest", "vitest", "mocha", "playwright", "cypress", "ava", "karma",
  "rspec", "phpunit", "ctest", "bats",
]);
const RUNNER_SCRIPTS = new Set(["runtests.py", "bin/test", "bin/doctest", "manage.py"]);
const RUNNER_MODULES = new Set(["pytest", "unittest", "nose", "django", "tox", "nox"]);
const PACKAGE_TOOLS = new Set([
  "pip", "pip3", "conda", "mamba", "poetry", "pipenv", "uv", "apt", "apt-get",
  "npm", "yarn", "pnpm", "corepack", "gem", "bundle", "composer", "cargo", "go",
  "mvn", "gradle", "dotnet", "brew", "rustup", "pyenv", "nvm", "asdf", "micromamba", "pixi",
]);
const TASK_HEADS = new Set([
  "make", "npm", "yarn", "pnpm", "cargo", "go", "mvn", "gradle", "gradlew", "dotnet",
  "mix", "swift", "rake",
]);
const BUILD_HEADS = new Set([
  "make", "cmake", "ninja", "bazel", "tsc", "eslint", "prettier", "ruff", "flake8", "pylint",
  "mypy", "pyright", "black", "isort", "golangci-lint", "gcc", "g++", "clang", "javac",
  "webpack", "vite", "pre-commit", "shellcheck",
]);
const BUILD_SUBS = new Set([
  "build", "check", "compile", "lint", "vet", "typecheck", "type-check", "clippy", "package",
  "verify", "fmt", "format",
]);
const FETCH_HEADS = new Set(["curl", "wget"]);
const ENV_PROBE_HEADS = new Set(["which", "command", "type", "whereis"]);
const GIT_FETCH_SUBS = new Set(["fetch", "clone", "pull", "ls-remote"]);
const GIT_PROBE_SUBS = new Set(["remote", "branch", "tag", "fsck", "stash", "show-ref", "for-each-ref"]);
const PREFIX_HEADS: Record<string, Set<string>> = {
  sudo: new Set(["-u", "-g", "-p", "-C", "-D", "-R", "-r", "-t", "-T", "-U", "--user", "--group", "--prompt", "--close-from", "--chdir", "--chroot", "--role", "--type", "--command-timeout", "--other-user"]),
  env: new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]),
  time: new Set(["-f", "-o", "--format", "--output"]),
  exec: new Set(["-a"]),
  nice: new Set(["-n", "--adjustment"]),
  nohup: new Set(),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
};

// ── 错误分类 ──────────────────────────────────────────────────────────────────

const ERROR_CLASSES: Array<[string, RegExp]> = [
  ["module_missing", /ModuleNotFoundError|No module named|Cannot find module|ERR_MODULE_NOT_FOUND/i],
  ["command_missing", /command not found|: not found\b|is not recognized/i],
  ["script_missing", /can't open file .*No such file or directory/i],
  ["permission_denied", /Permission denied|EACCES/i],
  ["usage_error", /^usage:|unrecognized arguments|no such option|error: argument|unknown option/im],
  ["connection_refused", /Connection refused|Failed to connect to|couldn't connect to|Could not connect|ECONNREFUSED/i],
  ["name_resolution", /Could not resolve host|Temporary failure in name resolution|Name or service not known|getaddrinfo|nodename nor servname|ENOTFOUND/i],
  ["unreachable", /Network is unreachable|No route to host|Connection timed out|Operation timed out|timed out after|ETIMEDOUT/i],
];
const NETWORK_ERRORS = new Set(["connection_refused", "name_resolution", "unreachable"]);
const FORM_ERRORS = new Set(["module_missing", "command_missing", "script_missing", "usage_error", "permission_denied"]);
const ERROR_PHRASE: Record<string, string> = {
  module_missing: "ModuleNotFoundError",
  command_missing: "command not found",
  script_missing: "a file-not-found error",
  usage_error: "a usage error",
  permission_denied: "permission denied",
};
const NOT_FOUND_NAME_RE = /([^\s:'"]+):\s+(?:command\s+)?not found\b(?!:)|command not found:\s+(\S+)|'([^']+)' is not recognized/i;
const TEST_RUN_RE = /(runtests(\.py)?|\bpytest\b|py\.test|manage\.py\s+test|python\s+-m\s+unittest|\btox\b|\bnox\b|\btrial\b|python\d?\s+-c\b)/i;
const ERR_RE =
  /Traceback \(most recent call last\)|\b\w*Error\b|\bFAILED\b|\bassert\b|Exception|errors during collection|^# fail [1-9]|^not ok \d|\b[1-9]\d* (?:failing|failures?)\b|Failures: [1-9]|^--- FAIL: |^FAIL\t|^FAIL$/im;
const LOADED_RE = /\bRan [1-9]\d* tests?\b|\b[1-9]\d* (?:passed|failed|passing|failing)\b|\bcollected [1-9]\d* items?\b/;
const LOADED_GENERIC_RE =
  /^ok\s+\S+\s+(?:[\d.]+s\b|\(cached\))|^--- (?:PASS|FAIL)\b|\btest result: (?:ok|FAILED)\b|^OK \([1-9]\d* tests?, |^Tests: [1-9]\d*, Assertions: |^\d+% tests passed(?:, \d+ tests failed)? out of [1-9]\d*|\b[1-9]\d* examples?, \d+ failures?\b|^[1-9]\d* (?:runs|tests), \d+ assertions\b|\b(?:Passed|Failed)!\s+-|\bTests run: [1-9]\d*|^ok\s+\S+\s+(?:[\d.]+s|\(cached\))/m;
const ENV_NEED_RE = /environment variable\s+['"`]?([A-Z][A-Z0-9_]{2,})/;
const ENV_PREFIX_RE = /(?:^|[\s;&(])(?:export\s+)?([A-Z][A-Z0-9_]{2,})=(['"]?)([\w.\-/:]+)\2/g;
const ENV_INCODE_RE = /os\.environ(?:\.setdefault\(\s*|\[\s*)['"]([A-Z][A-Z0-9_]{2,})['"]\s*(?:,|\]\s*=)\s*['"]([\w.\-/:]+)['"]/g;
const ENV_CHANGES_RE = /^(?:-$|-[a-zA-Z0-9]*[iuCS]|--(?:ignore-environment|unset|chdir|split-string)\b)/;
const URL_HOST_RE = /https?:\/\/([^/\s'"`]+)/;
const HEREDOC_RE = /(?<!<)<<(?!<)-?\s*['"]?(\w+)['"]?[^\n]*\n[\s\S]*?\n\s*\1\b/g;
const WRAP_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

// ── 命令分段与分类 ────────────────────────────────────────────────────────────

export type Observation = {
  call: number;
  intent: string;
  form: string;
  head: string;
  segment: string;
  hosts: string[];
  probe?: string;
  env: boolean;
  outcome?: string;
  notFound: boolean;
  labels: string[];
  labelErr: boolean;
  loaded: boolean;
  testsRan: boolean;
};

function stripHeredocs(cmd: string): string {
  return cmd.replace(HEREDOC_RE, (match) => `${match.split("\n")[0]} <heredoc>`);
}

/** 引号感知的命令分段：&& || ; | 换行。 */
export function segments(cmd: string): string[] {
  const input = stripHeredocs(cmd ?? "");
  const out: string[] = [];
  let buf = "";
  let quote: string | undefined;
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (quote !== undefined) {
      buf += c;
      if (c === quote) quote = undefined;
      else if (c === "\\" && i + 1 < input.length) {
        buf += input[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      buf += c;
    } else if (c === "\n" || c === ";" || c === "|" || (c === "&" && input[i + 1] === "&")) {
      out.push(buf);
      buf = "";
      if ((c === "&" && input[i + 1] === "&") || (c === "|" && input[i + 1] === "|")) i += 1;
    } else if (c === "&" && input[i + 1] === "&") {
      out.push(buf);
      buf = "";
      i += 1;
    } else {
      buf += c;
    }
  }
  out.push(buf);
  return out.map((s) => s.trim().replace(/^\(+|\)+$/g, "").trim()).filter((s) => s.length > 0);
}

export function unwrapShell(cmd: string): string {
  const trimmed = (cmd ?? "").trim();
  const m = /^(?:\S*\/)?(sh|bash|zsh|dash|ksh)\s+-[a-z]*c\s+([\s\S]+)$/.exec(trimmed);
  if (m === null) return cmd ?? "";
  let inner = (m[2] ?? "").trim();
  if (inner.length >= 2 && inner[0] === inner[inner.length - 1] && (inner[0] === "'" || inner[0] === '"')) {
    const q = inner[0];
    inner = inner.slice(1, -1);
    if (q === '"') inner = inner.replace(/\\"/g, '"').replace(/\\\$/g, "$").replace(/\\\\/g, "\\");
  }
  return inner;
}

function commandBase(head: string): string {
  const base = head.replace(/\\/g, "/").split("/").pop() ?? head;
  return base.toLowerCase().endsWith(".exe") ? base.slice(0, -4) : base;
}

function pastPrefix(tokens: readonly string[]): string[] {
  const head = tokens[0]!;
  const takes = PREFIX_HEADS[head];
  if (takes === undefined) return [...tokens];
  let i = 1;
  while (i < tokens.length && tokens[i]!.startsWith("-")) {
    const t = tokens[i]!;
    i += 1;
    if (t === "--") break;
    if (t.startsWith("--")) {
      if (takes.has(t)) i += 1;
      continue;
    }
    for (let n = 1; n < t.length; n++) {
      if (takes.has(`-${t[n]!}`)) {
        if (n === t.length - 1) i += 1;
        break;
      }
    }
  }
  if (head === "timeout") i += 1;
  return tokens.slice(i);
}

function shellHosts(body: string): string[] {
  return [...body.matchAll(new RegExp(URL_HOST_RE.source, "g"))].map((m) => m[1] ?? "").filter((h) => h !== "");
}

function isRunnerScript(token: string): boolean {
  const base = token.replace(/^\.\//, "");
  return [...RUNNER_SCRIPTS].some((s) => base === s || base.endsWith(`/${s}`) || base.endsWith(s));
}

function runnerScriptOf(tokens: readonly string[]): string | undefined {
  for (const t of tokens) {
    if (t.startsWith("-")) continue;
    if (isRunnerScript(t)) return t.replace(/^\.\//, "");
    return undefined;
  }
  return undefined;
}

function probeKind(sub: string, args: readonly string[]): string | undefined {
  const a = new Set(args);
  if (sub === "remote") return "remote";
  if (sub === "branch" && ["-a", "-r", "--all", "--remotes", "-ar", "-ra"].some((x) => a.has(x))) return "branch";
  if (sub === "tag" && a.has("--contains")) return "tag";
  if (sub === "fsck") return "fsck";
  if (sub === "stash" && args[0] === "list") return "stash";
  if (sub === "show-ref" || sub === "for-each-ref") return "refs";
  return undefined;
}

const PROBE_HIT: Record<string, RegExp> = {
  remote: /^\S+\s+\S+\s+\((?:fetch|push)\)\s*$/m,
  branch: /^\s*remotes\/\S+/m,
  tag: /^v?\d+(?:\.\d+)+(?:[a-z]+\d*|\.post\d+|-\S+)?\s*$/m,
  fsck: /^(?:unreachable|dangling)\s+(?:commit|tree|blob|tag)\s+[0-9a-f]{7,}/m,
  stash: /^stash@\{\d+\}/m,
  refs: /^[0-9a-f]{7,}\s+refs\//m,
};

function classifyTokens(
  call: number,
  head: string,
  base: string,
  rest: readonly string[],
  body: string,
  prefix: string,
  segment: string,
): Observation | undefined {
  const form = (expr: string): string => (prefix.length > 0 ? `${prefix} ${expr}` : expr);
  const make = (intent: string, expr: string, extra?: Partial<Observation>): Observation => ({
    call,
    intent,
    form: form(expr),
    head,
    segment,
    hosts: [],
    env: false,
    notFound: false,
    labels: [],
    labelErr: false,
    loaded: false,
    testsRan: false,
    ...extra,
  });

  if (base === "py" && rest[0] !== undefined && /^-(?:V:\S+|3\S*)$/.test(rest[0])) {
    head = `${head} ${rest[0]}`;
    rest = rest.slice(1);
  }
  if (base === "coverage" && rest[0] === "run") {
    const args = rest.slice(1);
    if (args.includes("-m") && RUNNER_MODULES.has(args[args.indexOf("-m") + 1] ?? "")) {
      return make("run_tests", `${head} run -m ${args[args.indexOf("-m") + 1]}`);
    }
  }
  if (INTERPRETERS.has(base) || /^(?:python|node)\d(?:\.\d+)?$/.test(base)) {
    if (rest.length > 0 && rest.every((t) => ["--version", "-V", "-VV", "-v"].includes(t))) {
      return make("probe_env", head);
    }
    if (rest.includes("-m")) {
      const idx = rest.indexOf("-m");
      const mod = rest[idx + 1] ?? "";
      if (RUNNER_MODULES.has(mod)) return make("run_tests", `${head} -m ${mod}`);
      if (BUILD_HEADS.has(mod)) return make("run_build", `${head} -m ${mod}`);
    }
    const script = runnerScriptOf(rest);
    if (script !== undefined && (script !== "manage.py" || rest.includes("test"))) {
      return make("run_tests", `${head} ${script}`);
    }
    return make("run_interpreter", head);
  }
  if (base === "hatch" && rest[0] === "test") return make("run_tests", `${head} test`);
  if (RUNNER_HEADS.has(base)) return make("run_tests", head);
  for (const s of RUNNER_SCRIPTS) {
    if (head === s || head.endsWith(`/${s}`) || head === `./${s}`) {
      if (s === "manage.py" && !rest.includes("test")) break;
      return make("run_tests", `python ${head.replace(/^\.\//, "")}`);
    }
  }
  if (["mvn", "mvnw", "gradle", "gradlew"].includes(base)) {
    const runsTests =
      base.startsWith("mvn")
        ? !rest.some((a) => /^(?:-D|--define=)?(?:skipTests|maven\.test\.skip(?:\.exec)?)(?:=true)?$/.test(a)) && rest.includes("test")
        : rest.some((a) => a === "test" || a.endsWith(":test"));
    if (runsTests) return make("run_tests", `${base} test`);
  }
  if (TASK_HEADS.has(base) && rest[0] === "test") return make("run_tests", `${base} test`);
  if (["npm", "yarn", "pnpm", "bun"].includes(base) && rest[0] === "run" && rest[1] !== undefined) {
    const kind = rest[1].split(":")[0]!;
    if (kind === "test") return make("run_tests", `${base} run ${rest[1]}`);
    if (BUILD_SUBS.has(kind)) return make("run_build", `${base} run ${rest[1]}`);
  }
  if (TASK_HEADS.has(base) && rest[0] !== undefined && BUILD_SUBS.has(rest[0])) {
    return make("run_build", `${base} ${rest[0]}`);
  }
  if (BUILD_HEADS.has(base)) return make("run_build", base);
  if (ENV_PROBE_HEADS.has(base)) return make("probe_env", base);
  if (FETCH_HEADS.has(base)) return make("fetch_remote", base, { hosts: shellHosts(body) });
  if (base === "git" && rest[0] !== undefined) {
    const sub = rest[0];
    if (GIT_FETCH_SUBS.has(sub)) return make("fetch_remote", `git ${sub}`, { hosts: shellHosts(body) });
    if (GIT_PROBE_SUBS.has(sub)) {
      const kind = probeKind(sub, rest.slice(1));
      if (kind !== undefined) return make("probe_vcs_refs", `git ${sub}`, { probe: kind });
    }
    return undefined;
  }
  if (base === "cargo" && rest[0] === "nextest" && (rest[1] === "run" || rest[1] === "r")) {
    return make("run_tests", "cargo nextest run");
  }
  if (PACKAGE_TOOLS.has(base)) {
    if (["pip", "pip3", "npm", "yarn", "pnpm"].some((p) => base.startsWith(p)) && rest[0] !== undefined && ["install", "download", "add", "ci"].includes(rest[0])) {
      return make("fetch_remote", `${base} ${rest[0]}`, { hosts: shellHosts(body) });
    }
    return make("package_tool", base);
  }
  return undefined;
}

/** 一条 shell 命令 → 分段 observation。 */
export function classifyCommand(cmd: string, callIndex: number, cwd = ""): Observation[] {
  const observations: Observation[] = [];
  let carried = "";
  let here = cwd;
  for (const raw of segments(unwrapShell(cmd))) {
    let seg = raw.trim();
    let assigned = false;
    while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/.test(seg)) {
      seg = seg.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/, "");
      assigned = true;
    }
    if (seg === "") continue;
    const cd = /^cd\s+(['"]?)([^\s;&|'"]+)\1\s*$/.exec(seg);
    if (cd !== null) {
      const target = cd[2] ?? "";
      here = target.startsWith("/") || target.startsWith("~") || target.startsWith("$") ? "" : target;
      continue;
    }
    const activate = /^(?:source|\.)\s+\S*activate\s+([\w.-]+)\s*$/.exec(seg) ?? /^(?:conda|mamba)\s+activate\s+([\w.-]+)\s*$/.exec(seg);
    if (activate !== null) {
      carried = `source activate ${activate[1]}`;
      continue;
    }
    let prefix = [here !== "" ? `cd ${here}` : "", carried].filter((x) => x !== "").join(" && ");
    if (prefix.length > 0) prefix = `${prefix} &&`;
    let body = seg;
    // 透明 launcher 前缀：npx / uv run / poetry run / pnpm exec 等
    const launcher = /^(npx|uvx|uv\s+tool\s+run|pipx\s+run|poetry\s+run|pipenv\s+run|uv\s+run|pdm\s+run|hatch\s+run|rye\s+run|pnpm\s+exec|yarn\s+exec|bundle\s+exec)\s+/.exec(body);
    if (launcher !== null) {
      prefix = (prefix.length > 0 ? `${prefix} ` : "") + launcher[1]!.replace(/\s+/g, " ");
      body = body.slice(launcher[0].length).replace(/^(?:--[-\w]+(?:=\S+)?\s+)*/, "");
    }
    let tokens = body.trim().split(/\s+/).filter((t) => t !== "");
    while (tokens.length > 0 && (tokens[0]! in PREFIX_HEADS || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!))) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!)) {
        assigned = true;
        tokens = tokens.slice(1);
      } else {
        const head = tokens[0]!;
        const before = tokens;
        tokens = pastPrefix(tokens);
        if (head === "env" && before.slice(1, before.length - tokens.length + 1).some((t) => ENV_CHANGES_RE.test(t))) {
          assigned = true;
        }
      }
    }
    if (tokens.length === 0) continue;
    const head = tokens[0]!;
    const base = commandBase(head);
    const obs = classifyTokens(callIndex, head, base, tokens.slice(1), body, prefix, raw);
    if (obs !== undefined) {
      obs.env = assigned;
      observations.push(obs);
    }
  }
  return observations;
}

function errorClass(output: string): string | undefined {
  for (const [name, rx] of ERROR_CLASSES) if (rx.test(output)) return name;
  return undefined;
}

function errorLine(output: string, err: string): string {
  const rx = ERROR_CLASSES.find(([name]) => name === err)?.[1];
  if (rx === undefined) return "";
  const m = rx.exec(output);
  if (m === null) return "";
  const start = output.lastIndexOf("\n", m.index) + 1;
  const end = output.indexOf("\n", m.index + m[0].length);
  return output.slice(start, end >= 0 ? end : undefined);
}

function notFoundName(line: string): string {
  const m = NOT_FOUND_NAME_RE.exec(line);
  if (m === null) return "";
  const hit = m.slice(1).find((g) => g !== undefined && g !== "") ?? "";
  return commandBase(hit);
}

function isBare(form: string): boolean {
  const head = form.split(/\s+/)[0] ?? "";
  return (
    !head.includes("/") &&
    !form.includes(" activate ") &&
    !form.includes(" run ") &&
    !form.includes(" exec ") &&
    !/^(?:conda run|poetry run|pipenv run|uv run|npx |uvx )/.test(form)
  );
}

function formFailed(o: Observation): boolean {
  if (o.outcome === undefined || !FORM_ERRORS.has(o.outcome) || o.labelErr) return false;
  return !(o.intent === "run_tests" && o.outcome === "usage_error");
}

function formWorked(o: Observation): boolean {
  return o.outcome === "ran" && (o.intent !== "run_tests" || o.testsRan);
}

function typedOk(o: Observation): boolean {
  return formWorked(o) && !o.env;
}

function repairs(form: string, aForm: string, intent: string): boolean {
  if (form === aForm) return false;
  if (intent === "run_build") {
    const runWords = new Set(["run", "exec", "npx", "uv", "uvx", "pipx", "poetry", "pipenv", "conda", "micromamba", "pixi", "-m", "python", "python3"]);
    const fw = form.split(/\s+/);
    const aw = aForm.split(/\s+/);
    return fw.some((w) => aw.includes(w) && !runWords.has(w));
  }
  return intent === "run_tests" || !isBare(form);
}

function toolOf(form: string): string {
  const parts = form.trim().split(/\s+/);
  const last = parts[parts.length - 1] ?? "";
  return last.split("/").pop() ?? "";
}

// 上面函数保留给单段路径；真实归因在 observeTask 里按 call 执行。

type EnvCall = { call: number; need: string[]; sets: Record<string, string>; ok: boolean };

export type RunObservation = {
  observations: Observation[];
  editedFiles: string[];
  editedPyFiles: string[];
  envCalls: EnvCall[];
  calls: number;
};

export function observeTask(invocations: readonly ToolInvocation[]): RunObservation {
  const observations: Observation[] = [];
  const editedFiles = new Set<string>();
  const editedPyFiles = new Set<string>();
  const envCalls: EnvCall[] = [];
  let callIndex = 0;
  for (const inv of invocations) {
    const name = inv.name.toLowerCase();
    const args = inv.arguments;
    if (["edit", "write", "multiedit", "str_replace", "create", "ast_edit"].includes(name)) {
      const rawPath = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
      if (rawPath !== "") {
        const base = rawPath.replace(/\\/g, "/").split("/").pop() ?? rawPath;
        editedFiles.add(base);
        if (base.endsWith(".py")) editedPyFiles.add(base);
      }
    }
    if (name !== "bash" && name !== "shell" && name !== "powershell") {
      callIndex += 1;
      continue;
    }
    const cmd = typeof args.command === "string" ? args.command : typeof args.cmd === "string" ? args.cmd : "";
    const output = inv.resultText ?? "";
    if (/\bcd: [^\n]*: (?:No such file or directory|Not a directory)/.test(output)) {
      callIndex += 1;
      continue;
    }
    const obs = classifyCommand(cmd, callIndex);
    // env var needs/sets
    const sets: Record<string, string> = {};
    for (const m of cmd.matchAll(new RegExp(ENV_PREFIX_RE.source, "g"))) {
      if (m[1] !== undefined && m[3] !== undefined) sets[m[1]] = m[3];
    }
    for (const m of cmd.matchAll(new RegExp(ENV_INCODE_RE.source, "g"))) {
      if (m[1] !== undefined && m[2] !== undefined) sets[m[1]] = m[2];
    }
    const need = [...new Set([...output.matchAll(new RegExp(ENV_NEED_RE.source, "g"))].map((m) => m[1] ?? ""))].filter((x) => x !== "");
    const ok = !inv.isError;
    if (need.length > 0 || Object.keys(sets).length > 0) {
      envCalls.push({ call: callIndex, need, sets, ok: ok && !/Traceback \(most recent call last\)|^\w*Error\b|\b[Ee]xit [Cc]ode[:=\s]+[1-9]/m.test(output) });
    }
    if (obs.length === 0) {
      callIndex += 1;
      continue;
    }
    const err = errorClass(output);
    const hintMatch = /exit code[:=\s]+(\d+)/i.exec(output);
    const success = hintMatch !== null ? hintMatch[1] === "0" : ok;
    if (err !== undefined && (FORM_ERRORS.has(err) || NETWORK_ERRORS.has(err))) {
      const targets = obs.filter((o) =>
        ["run_interpreter", "run_tests", "run_build", "package_tool", "fetch_remote"].includes(o.intent),
      );
      const errText = errorLine(output, err);
      let chosen =
        err !== undefined && NETWORK_ERRORS.has(err)
          ? targets.filter((o) => o.intent === "fetch_remote" && (o.hosts.length === 0 || o.hosts.some((h) => output.includes(h)))).slice(0, 1)
          : [];
      if (chosen.length === 0) {
        chosen = targets.filter((o) => errText.includes(o.head) || errText.includes(commandBase(o.head))).slice(0, 1);
      }
      if (chosen.length === 0 && success) chosen = [];
      if (chosen.length === 0 && !success) chosen = targets.slice(-1);
      const missing = err === "command_missing" ? notFoundName(errText) : "";
      for (const o of chosen) {
        o.outcome = err;
        o.notFound = missing !== "" && commandBase(o.head) === missing;
      }
      if (success) {
        for (const o of obs) if (o.outcome === undefined) o.outcome = "ran";
      }
    } else if (success) {
      for (const o of obs) o.outcome = "ran";
    } else {
      let first = true;
      for (const o of obs) {
        if (["run_interpreter", "run_tests", "run_build", "package_tool", "fetch_remote"].includes(o.intent)) {
          o.outcome = first ? "ran" : undefined;
          first = false;
        } else {
          o.outcome = o.intent !== "probe_vcs_refs" ? "ran" : undefined;
        }
      }
    }
    const nonPass = segments(unwrapShell(cmd)).filter((s) => !["cd", "echo", "head", "tail", "cat", "sort", "uniq", "tee", "true", "printf", "less", "more"].includes((s.split(/\s+/)[0] ?? "").replace(/\\/g, "/").split("/").pop() ?? ""));
    const homogeneous = nonPass.length === obs.length && new Set(obs.map((o) => o.intent)).size === 1;
    for (const o of obs) {
      if (o.intent === "run_tests") {
        o.testsRan = Boolean(LOADED_RE.test(output) || LOADED_GENERIC_RE.test(output));
      }
      if (o.intent === "probe_vcs_refs") {
        if (!homogeneous) o.outcome = undefined;
        else {
          const rx = PROBE_HIT[o.probe ?? ""];
          o.outcome = rx !== undefined && rx.test(output) ? "hit" : success ? "empty" : undefined;
        }
      }
      if (o.intent === "fetch_remote" && o.outcome === "ran") {
        if (!homogeneous || !success || output.trim() === "" || (err !== undefined && NETWORK_ERRORS.has(err))) {
          o.outcome = undefined;
        }
      }
    }
    observations.push(...obs);
    callIndex += 1;
  }
  return { observations, editedFiles: [...editedFiles], editedPyFiles: [...editedPyFiles], envCalls, calls: callIndex };
}

// ── 生命周期 ──────────────────────────────────────────────────────────────────

export function driftedConfirms(fact: MicroFactState): number {
  if (!fact.drift) return fact.confirms.length;
  const kept: Array<Set<string>> = [];
  for (const c of fact.confirms) {
    const files = new Set(c.files);
    if (files.size === 0 || kept.every((k) => [...files].every((f) => !k.has(f)))) kept.push(files);
  }
  return kept.length;
}

export function factScore(fact: MicroFactState, now: number): number {
  let s = 0;
  for (const c of fact.confirms) s += Math.pow(GAMMA, Math.max(0, now - c.at));
  for (const t of fact.contradicts) s -= LAMBDA * Math.pow(GAMMA, Math.max(0, now - t));
  return s;
}

export function firingRate(fact: MicroFactState): number {
  return fact.fireDen > 0 ? fact.fireNum / fact.fireDen : 0;
}

export function factInjectable(fact: MicroFactState): boolean {
  return fact.state === "ACTIVE" && fact.fireDen >= FIRE_MIN_N && firingRate(fact) >= FIRE_GATE && lintOk(fact.claim);
}

export function updateLifecycle(
  fact: MicroFactState,
  tick: number,
  verdict: "confirm" | "contradict" | null,
  fired: boolean,
  exercised: boolean,
  files: readonly string[],
  wallNow?: number,
): void {
  if (exercised) {
    fact.fireDen += 1;
    if (fired) fact.fireNum += 1;
  }
  if (verdict === "confirm") fact.confirms.push({ at: tick, files: [...files].sort() });
  else if (verdict === "contradict") fact.contradicts.push(tick);
  const wall = wallNow ?? tick;
  if (fact.state === "CANDIDATE") {
    if (driftedConfirms(fact) >= K_PROMOTE) {
      fact.state = "ACTIVE";
      fact.promotedAt = wall;
    }
  } else if (fact.state === "ACTIVE") {
    const hard = fact.high && verdict === "contradict" && HARD_KILL;
    if (hard || factScore(fact, tick) < SCORE_FLOOR) {
      fact.state = "RETIRED";
      fact.retiredAt = wall;
    }
  }
}

export function lintOk(text: string): boolean {
  return !LINT_RE.test(text ?? "");
}

function foldFact(
  fact: MicroFactState,
  tick: number,
  wallNow: number,
  verdict: "confirm" | "contradict" | null,
  fired: boolean,
  exercised: boolean,
  files: readonly string[],
): void {
  if (fact.family === "form_repair" && exercised) {
    const params = fact.params as Record<string, JsonValue>;
    const streak = typeof params.contra_streak === "number" ? params.contra_streak : 0;
    const next = verdict === "contradict" ? streak + 1 : 0;
    params.contra_streak = next;
    if (verdict === "contradict" && next < CONTRADICT_STREAK) verdict = null;
  }
  updateLifecycle(fact, tick, verdict, fired, exercised, files, wallNow);
  if (verdict === "contradict" && fact.high && fact.state === "CANDIDATE") {
    fact.state = "RETIRED";
    fact.retiredAt = wallNow;
  }
}

// ── fact 渲染 ────────────────────────────────────────────────────────────────

function asRecord(value: JsonValue | undefined): Record<string, JsonValue> {
  return isRecord(value) ? (value as Record<string, JsonValue>) : {};
}

function numRecord(value: JsonValue | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(asRecord(value))) if (typeof v === "number") out[k] = v;
  return out;
}

function best(bucket: Record<string, number>): string | undefined {
  let top: string | undefined;
  let score = -Infinity;
  for (const [k, v] of Object.entries(bucket)) {
    if (v > score) {
      score = v;
      top = k;
    }
  }
  return top;
}

function workingForm(fact: MicroFactState): string | undefined {
  const p = asRecord(fact.params);
  const counts = numRecord(p.b_counts);
  const bad = numRecord(p.b_fails);
  const net: Record<string, number> = {};
  for (const [k, v] of Object.entries(counts)) {
    const n = v - (bad[k] ?? 0);
    if (n > 0) net[k] = n;
  }
  const poolKeys = Object.keys(net).filter((k) => !(k.startsWith("cd ") && k.includes(" && ")));
  const keys = poolKeys.length > 0 ? poolKeys : Object.keys(net);
  if (keys.length === 0) return undefined;
  keys.sort((a, b) => (net[b]! - net[a]!) || (counts[b]! - counts[a]!) || a.localeCompare(b));
  return keys[0];
}

function usage(form: string, args = " …"): string {
  return form.startsWith("cd ") && form.includes(" && ") ? `\`(${form}${args})\`` : `\`${form}${args}\``;
}

function joinItems(items: readonly string[]): string {
  if (items.length === 0) return "the hosts it tried";
  if (items.length === 1) return items[0]!;
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]!}`;
}

export function factClaim(fact: MicroFactState): string {
  const p = asRecord(fact.params);
  if (fact.family === "form_repair") {
    const a = typeof p.a === "string" ? p.a : "";
    const b = workingForm(fact);
    if (b === undefined) return "";
    const errCounts = numRecord(p.error_counts);
    const errKey = best(errCounts) ?? "module_missing";
    return `${usage(a)} fails here with ${ERROR_PHRASE[errKey] ?? errKey}; ${usage(b)} works.`;
  }
  if (fact.family === "boundary") {
    const hosts = Object.entries(numRecord(p.hosts))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([h]) => h);
    return `Outbound connections to ${joinItems(hosts)} are refused here; nothing can be fetched from them.`;
  }
  if (fact.family === "env_value") {
    const variable = typeof p.var === "string" ? p.var : "";
    const good = best(numRecord(p.good)) ?? "";
    const bad = Object.keys(numRecord(p.bad)).filter((v) => v !== good).sort()[0];
    return `Code that imports the project needs \`${variable}\` set here: \`${variable}=${good}\` works${bad !== undefined ? `, \`${bad}\` does not.` : "."}`;
  }
  if (fact.family === "absent_tool") {
    const tool = typeof p.tool === "string" ? p.tool : "";
    return `\`${tool} …\` fails here with command not found, and no other way to run it has worked.`;
  }
  if (fact.family === "empty_probe") {
    return "This checkout has no git remote and no branches, tags or unreachable objects beyond HEAD; its history ends at the checked-out commit.";
  }
  return fact.claim;
}

function factPriority(fact: MicroFactState): number {
  const order: Record<string, number> = { form_repair: 0, env_value: 1, absent_tool: 2, empty_probe: 3, boundary: 4 };
  return order[fact.family] ?? 9;
}

/** 选出当前可注入的 facts（原仓 EnvFactsDistiller._select 的排序 + caps）。 */
export function selectFacts(
  facts: readonly MicroFactState[],
  options: {
    maxFacts?: number;
    maxTokens?: number;
    asOf?: number;
    /** 是否包含 envfacts 来源（默认 true；microskills=distiller 时 false）。 */
    envfacts?: boolean;
    /** 是否包含 proposer 来源（默认 true；microskills=envfacts 时 false）。 */
    proposer?: boolean;
  } = {},
): MicroFactState[] {
  const maxFacts = options.maxFacts ?? MAX_FACTS;
  const maxTokens = options.maxTokens ?? MAX_TOKENS;
  const asOf = options.asOf;
  const candidates = facts
    .map((fact) => ({ fact, claim: factClaim(fact) }))
    .filter(({ fact, claim }) => {
      const source = fact.source ?? "envfacts";
      if (source === "envfacts" && options.envfacts === false) return false;
      if (source === "proposer" && options.proposer === false) return false;
      if (claim === "" || !lintOk(claim)) return false;
      if (asOf !== undefined) {
        // 会话创建时点冻结 facts + 当前 firing gate：firing rate 跌破门槛后新会话不再注入
        //（旧会话由 conversation doc 的 microSkillsText 冻结文本保护）。
        if (fact.promotedAt === undefined || fact.promotedAt > asOf) return false;
        if (fact.retiredAt !== undefined && fact.retiredAt <= asOf) return false;
        return fact.fireDen >= FIRE_MIN_N && firingRate(fact) >= FIRE_GATE;
      }
      return factInjectable(fact);
    })
    .sort((a, b) => {
      const pa = factPriority(a.fact);
      const pb = factPriority(b.fact);
      if (pa !== pb) return pa - pb;
      const ia = asRecord(a.fact.params).intent === "run_interpreter" ? 0 : 1;
      const ib = asRecord(b.fact.params).intent === "run_interpreter" ? 0 : 1;
      if (ia !== ib) return ia - ib;
      const ra = firingRate(b.fact) - firingRate(a.fact);
      if (ra !== 0) return ra;
      return a.fact.id.localeCompare(b.fact.id);
    });
  if (candidates.length === 0) return [];
  const chosen: typeof candidates = [];
  for (const item of candidates) {
    if (chosen.length >= maxFacts) break;
    const trial = [...chosen, item];
    const text = `${HEADER}\n${trial.map((x) => `- ${x.claim}`).join("\n")}`;
    if (text.length > maxTokens * 4) continue;
    chosen.push(item);
  }
  return chosen.map((x) => x.fact);
}

/** 选出（并渲染）当前可注入的 facts（原仓 EnvFactsDistiller._select/_merged_lines）。 */
export function renderFacts(
  facts: readonly MicroFactState[],
  options: { maxFacts?: number; maxTokens?: number; asOf?: number; envfacts?: boolean; proposer?: boolean } = {},
): string {
  const chosen = selectFacts(facts, options);
  if (chosen.length === 0) return "";
  return `${HEADER}\n${chosen.map((fact) => `- ${factClaim(fact)}`).join("\n")}\n`;
}

/** 一条 fact 在 asOf 时点是否属于冻结渲染块（供 conv createdAt 冻结）。 */
export function factActiveAt(fact: MicroFactState, asOf: number): boolean {
  if (fact.promotedAt === undefined || fact.promotedAt > asOf) return false;
  if (fact.retiredAt !== undefined && fact.retiredAt <= asOf) return false;
  return fact.state === "ACTIVE" || fact.state === "RETIRED";
}

// ── 折叠一个 run：envfacts 学习 ───────────────────────────────────────────────

export type FoldRunOutcome = {
  observations: Observation[];
  editedFiles: string[];
  firedIds: string[];
};

export function ensureFact(
  state: RepoEconomizerState,
  id: string,
  family: string,
  high: boolean,
  params: JsonObject,
  source: "envfacts" | "proposer" = "envfacts",
  claim = "",
): MicroFactState | undefined {
  if (id in state.microskills.forgotten) return undefined; // 永不重新学习被 forget 的 id
  const existing = state.microskills.facts[id];
  if (existing !== undefined) return existing;
  const created: MicroFactState = {
    id,
    family,
    claim,
    high,
    drift: false,
    source,
    state: "CANDIDATE",
    confirms: [],
    contradicts: [],
    fireNum: 0,
    fireDen: 0,
    params,
  };
  state.microskills.facts[id] = created;
  return created;
}

export function foldMicroSkillsRun(
  state: RepoEconomizerState,
  invocations: readonly ToolInvocation[],
  options: {
    /** 墙体时间（ms），用于 promotedAt/retiredAt 等 as-of 字段。 */
    now: number;
    maxFacts?: number;
    maxTokens?: number;
    injectedIds?: ReadonlySet<string>;
    /** 是否做 envfacts 自动发现（默认 true；microskills=distiller 时 false，只结算既有/proposer facts）。 */
    envfacts?: boolean;
  },
): FoldRunOutcome {
  const envfactsEnabled = options.envfacts !== false;
  const tick = state.microskills.tick ?? 0;
  const parsed = observeTask(invocations);
  const obs = parsed.observations;
  const files = parsed.editedFiles;
  const byIntent = new Map<string, Observation[]>();
  for (const o of obs) {
    const list = byIntent.get(o.intent) ?? [];
    list.push(o);
    byIntent.set(o.intent, list);
  }
  const fired = new Set<string>();

  // FormRepair：发现 + 更新候选
  for (const intent of ["run_interpreter", "run_tests", "run_build", "package_tool"]) {
    const seq = byIntent.get(intent) ?? [];
    const fails = seq.filter((o) => {
      if (!formFailed(o)) return false;
      if (intent !== "run_tests" && intent !== "run_build") return isBare(o.form);
      return true;
    });
    if (envfactsEnabled) {
      for (const a of fails) {
        const repaired = seq.some((o) => typedOk(o) && o.call > a.call && repairs(o.form, a.form, intent));
        if (!repaired) continue;
        const id = `form_repair:${intent}:${a.form}`;
        const params: JsonObject = { intent, a: a.form, b_counts: {}, error_counts: {}, b_fails: {}, contra_streak: 0 };
        const fact = ensureFact(state, id, "form_repair", false, params);
        if (fact === undefined) continue;
        const p = fact.params as Record<string, JsonValue>;
        const errorCounts = numRecord(p.error_counts);
        if (a.outcome !== undefined) errorCounts[a.outcome] = (errorCounts[a.outcome] ?? 0) + 1;
        p.error_counts = errorCounts;
      }
    }
    const okForms = [...new Set(seq.filter(typedOk).map((o) => o.form))];
    const failedForms = new Set(seq.filter((o) => formFailed(o) && !o.env).map((o) => o.form));
    for (const fact of Object.values(state.microskills.facts)) {
      if (fact.family !== "form_repair" || asRecord(fact.params).intent !== intent) continue;
      const p = fact.params as Record<string, JsonValue>;
      const bCounts = numRecord(p.b_counts);
      const bFails = numRecord(p.b_fails);
      const aForm = typeof p.a === "string" ? p.a : "";
      for (const form of okForms) {
        if (repairs(form, aForm, intent)) bCounts[form] = (bCounts[form] ?? 0) + 1;
      }
      for (const form of failedForms) {
        if (form in bCounts) bFails[form] = (bFails[form] ?? 0) + 1;
      }
      p.b_counts = bCounts;
      p.b_fails = bFails;
    }
  }
  // 逐 fact 结算 FormRepair
  for (const fact of Object.values(state.microskills.facts)) {
    if (fact.family !== "form_repair") continue;
    const p = asRecord(fact.params);
    const intent = typeof p.intent === "string" ? p.intent : "";
    const aForm = typeof p.a === "string" ? p.a : "";
    const seq = byIntent.get(intent) ?? [];
    const exercised = seq.length > 0;
    const aFailed = seq.some((o) => o.form === aForm && formFailed(o));
    const bForms = new Set(Object.keys(numRecord(p.b_counts)));
    const bRan =
      seq.some((o) => bForms.has(o.form) && formWorked(o)) ||
      seq.some((o) => formWorked(o) && !isBare(o.form) && repairs(o.form, aForm, intent));
    const aRunnerOk = seq.some((o) => o.form === aForm && formWorked(o) && (intent === "run_build" ? o.intent === "run_build" : o.intent === "run_tests"));
    const wasInjected = options.injectedIds?.has(fact.id) ?? false;
    const didFire = aFailed || (wasInjected && bRan && !aFailed);
    let verdict: "confirm" | "contradict" | null = null;
    if (aFailed || (bRan && !aRunnerOk)) verdict = "confirm";
    else if (aRunnerOk) verdict = "contradict";
    fact.claim = factClaim(fact);
    foldFact(fact, tick, options.now, verdict, didFire, exercised, files);
    if (didFire) fired.add(fact.id);
  }

  // AbsentTool
  const repairedTools = new Set(
    Object.values(state.microskills.facts)
      .filter((f) => f.family === "form_repair" && workingForm(f) !== undefined)
      .map((f) => asRecord(f.params).a)
      .filter((x): x is string => typeof x === "string")
      .map((form) => commandBase(form.split(/\s+/)[0] ?? "")),
  );
  const workedTools = new Set(obs.filter(formWorked).map((o) => toolOf(o.form)));
  if (envfactsEnabled) {
    for (const o of obs) {
      if (!["run_build", "run_tests", "package_tool"].includes(o.intent)) continue;
      if (o.outcome !== "command_missing" || !o.notFound) continue;
      if (!isBare(o.form) || o.form.includes(" ") || repairedTools.has(o.form)) continue;
      if (workedTools.has(o.form)) continue;
      const id = `absent_tool:${o.form}`;
      ensureFact(state, id, "absent_tool", true, { tool: o.form, intent: o.intent });
    }
  }
  for (const fact of Object.values(state.microskills.facts)) {
    if (fact.family !== "absent_tool") continue;
    const tool = typeof asRecord(fact.params).tool === "string" ? (asRecord(fact.params).tool as string) : "";
    const seen = obs.filter((o) => toolOf(o.form) === tool);
    const contradicted = repairedTools.has(tool) || seen.some(formWorked);
    const missingNow = seen.some((o) => o.outcome === "command_missing" && o.notFound && o.form === tool && isBare(o.form));
    const intent = typeof asRecord(fact.params).intent === "string" ? (asRecord(fact.params).intent as string) : "";
    const prevented = (options.injectedIds?.has(fact.id) ?? false) && !contradicted && obs.some((o) => o.intent === intent);
    const didFire = missingNow || prevented;
    const exercised = didFire || contradicted;
    const verdict = contradicted ? "contradict" : didFire ? "confirm" : null;
    fact.claim = factClaim(fact);
    foldFact(fact, tick, options.now, verdict, didFire, exercised, files);
    if (didFire) fired.add(fact.id);
  }

  // EnvValue
  if (envfactsEnabled) {
    for (let i = 0; i < parsed.envCalls.length; i++) {
      const c = parsed.envCalls[i]!;
      for (const variable of c.need) {
        const later = parsed.envCalls.slice(i + 1).filter((d) => variable in d.sets);
        const good = later.filter((d) => d.ok && !d.need.includes(variable)).map((d) => d.sets[variable]!);
        if (good.length === 0) continue;
        const fact = ensureFact(state, `env_value:${variable}`, "env_value", false, { var: variable, good: {}, bad: {} });
        if (fact === undefined) continue;
        const p = fact.params as Record<string, JsonValue>;
      const goodCounts = numRecord(p.good);
      goodCounts[good[0]!] = (goodCounts[good[0]!] ?? 0) + 1;
      p.good = goodCounts;
      const badCounts = numRecord(p.bad);
      for (const d of later) {
        if (!d.ok && d.sets[variable] !== undefined && d.sets[variable] !== good[0]) {
          badCounts[d.sets[variable]!] = (badCounts[d.sets[variable]!] ?? 0) + 1;
        }
      }
        p.bad = badCounts;
      }
    }
  }
  for (const fact of Object.values(state.microskills.facts)) {
    if (fact.family !== "env_value") continue;
    const p = asRecord(fact.params);
    const variable = typeof p.var === "string" ? p.var : "";
    const good = best(numRecord(p.good)) ?? "";
    const asked = parsed.envCalls.some((c) => c.need.includes(variable));
    const goodOk = parsed.envCalls.some((c) => c.sets[variable] === good && c.ok);
    const goodFailed = parsed.envCalls.some((c) => c.sets[variable] === good && c.need.includes(variable));
    const exercised = asked || parsed.envCalls.some((c) => variable in c.sets);
    const didFire = asked || ((options.injectedIds?.has(fact.id) ?? false) && goodOk);
    const verdict = goodFailed ? "contradict" : goodOk ? "confirm" : null;
    fact.claim = factClaim(fact);
    foldFact(fact, tick, options.now, verdict, didFire, exercised, files);
    if (didFire) fired.add(fact.id);
  }

  // Boundary
  const fetches = byIntent.get("fetch_remote") ?? [];
  const failedHosts = new Map<string, number>();
  for (const o of fetches) {
    if (o.outcome !== undefined && NETWORK_ERRORS.has(o.outcome)) {
      for (const h of o.hosts) failedHosts.set(h, (failedHosts.get(h) ?? 0) + 1);
    }
  }
  const okHosts = new Set(fetches.filter((o) => o.outcome === "ran").flatMap((o) => o.hosts));
  let boundary: MicroFactState | undefined = state.microskills.facts["boundary:fetch_remote"];
  if (boundary === undefined && envfactsEnabled && failedHosts.size > 0) {
    boundary = ensureFact(state, "boundary:fetch_remote", "boundary", true, { hosts: {} });
  }
  if (boundary !== undefined) {
    const p = boundary.params as Record<string, JsonValue>;
    const hosts = numRecord(p.hosts);
    for (const [h, n] of failedHosts) hosts[h] = (hosts[h] ?? 0) + n;
    p.hosts = hosts;
    const known = new Set(Object.keys(hosts));
    const exercised = fetches.some((o) => o.hosts.length > 0);
    const didFire = failedHosts.size > 0;
    const verdict = [...okHosts].some((h) => known.has(h)) ? "contradict" : failedHosts.size > 0 ? "confirm" : null;
    boundary.claim = factClaim(boundary);
    foldFact(boundary, tick, options.now, verdict, didFire, exercised, files);
    if (didFire) fired.add(boundary.id);
  }

  // EmptyProbe
  const probes = (byIntent.get("probe_vcs_refs") ?? []).filter((o) => o.outcome === "hit" || o.outcome === "empty");
  if (probes.length > 0) {
    let fact: MicroFactState | undefined = state.microskills.facts["empty_probe:vcs_refs"];
    if (fact === undefined && envfactsEnabled) {
      fact = ensureFact(state, "empty_probe:vcs_refs", "empty_probe", true, { kinds: {} });
    }
    if (fact !== undefined) {
      const p = fact.params as Record<string, JsonValue>;
      const kinds = numRecord(p.kinds);
      for (const o of probes) if (o.probe !== undefined) kinds[o.probe] = (kinds[o.probe] ?? 0) + 1;
      p.kinds = kinds;
      const verdict = probes.some((o) => o.outcome === "hit") ? "contradict" : "confirm";
      fact.claim = factClaim(fact);
      foldFact(fact, tick, options.now, verdict, true, true, files);
      fired.add(fact.id);
    }
  }

  // 上游 drop_forgotten：被 forget 的 id 永不重新出现（admission 已挡，这里再兜底清理）
  for (const id of Object.keys(state.microskills.facts)) {
    if (id in state.microskills.forgotten) delete state.microskills.facts[id];
  }
  state.microskills.tick = tick + 1;
  state.microskills.runs += 1;
  return { observations: obs, editedFiles: files, firedIds: [...fired] };
}


// ── LLM proposer（microskills 模式含 distiller 时的可选付费路径）────────────────

/** 语言中立的 proposer digest：命令 + 失败首行归一化 + 编辑文件名；不含文件内容。 */
export function proposerDigest(invocations: readonly ToolInvocation[]): string {
  const lines: string[] = [];
  for (const inv of invocations) {
    const tool = inv.name.toLowerCase();
    if (["edit", "write", "multiedit", "str_replace", "create", "ast_edit"].includes(tool)) {
      const raw = typeof inv.arguments.path === "string" ? inv.arguments.path : typeof inv.arguments.file_path === "string" ? inv.arguments.file_path : "";
      if (raw !== "") lines.push(`edit ${raw.replace(/\\/g, "/").split("/").pop() ?? raw}`);
      continue;
    }
    if (tool === "bash" || tool === "shell") {
      const cmd = typeof inv.arguments.command === "string" ? inv.arguments.command : "";
      if (cmd === "") continue;
      const short = cmd.replace(/\s+/g, " ").trim().slice(0, 180);
      let outcome = inv.isError ? "FAILED" : "ok";
      if (inv.isError) {
        const firstErr = inv.resultText.split("\n").find((line) => ERR_RE.test(line)) ?? inv.resultText.split("\n").find((line) => line.trim() !== "");
        if (firstErr !== undefined) {
          outcome += `: ${firstErr.replace(/\d+/g, "N").replace(/\/\S+/g, "PATH").trim().slice(0, 160)}`;
        }
      }
      lines.push(`$ ${short} → ${outcome}`);
    }
  }
  return lines.slice(-40).join("\n").slice(0, 6000);
}

export const PROPOSER_PROMPT = (
  "You review recent shell activity from coding sessions in one repository and propose at most 3 " +
  "reusable ENVIRONMENT facts that would prevent the same failures in future sessions. " +
  "Return ONLY a JSON array (no prose). Each element must be one of:\n" +
  '  {"family":"form_repair","intent":"run_tests|run_interpreter|run_build|package_tool","a":"<failing command form>","b":"<working command form>","error":"module_missing|command_missing|script_missing|usage_error|permission_denied"}\n' +
  '  {"family":"absent_tool","tool":"<bare tool name>","intent":"run_build|run_tests|package_tool"}\n' +
  '  {"family":"env_value","var":"<ENV_VAR_NAME>","value":"<value>","command":"<command that sets it>"}\n' +
  '  {"family":"boundary","hosts":["<refused host>"]}\n' +
  "Only state facts directly supported by the digest. Do not give completion or verification advice. " +
  "Prefer fewer facts; return [] when nothing recurs."
);

/** 解析 proposer 的 JSON 并写入 repo doc 的候选 facts（经 lifecycle，需后续 run 确认才注入）。 */
export function applyProposedFacts(state: RepoEconomizerState, raw: string): number {
  const match = /\[[\s\S]*\]|\{[\s\S]*\}/.exec(raw ?? "");
  if (match === null) return 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return 0;
  }
  const items = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.facts) ? parsed.facts : [];
  const allowedIntents = new Set(["run_interpreter", "run_tests", "run_build", "package_tool"]);
  const allowedErrors = new Set(["module_missing", "command_missing", "script_missing", "usage_error", "permission_denied"]);
  let added = 0;
  for (const rawItem of items.slice(0, 4)) {
    if (!isRecord(rawItem)) continue;
    const family = typeof rawItem.family === "string" ? rawItem.family : "";
    let id = "";
    let high = false;
    let params: JsonObject | undefined;
    if (family === "form_repair") {
      const intent = typeof rawItem.intent === "string" ? rawItem.intent : "";
      const a = typeof rawItem.a === "string" ? rawItem.a.trim().slice(0, 120) : "";
      const b = typeof rawItem.b === "string" ? rawItem.b.trim().slice(0, 120) : "";
      const error = typeof rawItem.error === "string" && allowedErrors.has(rawItem.error) ? rawItem.error : "command_missing";
      if (!allowedIntents.has(intent) || a === "" || b === "" || a === b) continue;
      id = `form_repair:${intent}:${a}`;
      params = { intent, a, b_counts: { [b]: 1 }, error_counts: { [error]: 1 }, b_fails: {}, contra_streak: 0 };
    } else if (family === "absent_tool") {
      const tool = typeof rawItem.tool === "string" ? rawItem.tool.trim().slice(0, 60) : "";
      const intent = typeof rawItem.intent === "string" ? rawItem.intent : "run_tests";
      if (tool === "" || /\s/.test(tool) || !["run_build", "run_tests", "package_tool"].includes(intent)) continue;
      id = `absent_tool:${tool}`;
      high = true;
      params = { tool, intent };
    } else if (family === "env_value") {
      const variable = typeof rawItem.var === "string" ? rawItem.var.trim() : "";
      const value = typeof rawItem.value === "string" ? rawItem.value.trim().slice(0, 120) : "";
      if (!/^[A-Z][A-Z0-9_]{2,}$/.test(variable) || value === "" || /[\s'"]/.test(value)) continue;
      id = `env_value:${variable}`;
      params = { var: variable, good: { [value]: 1 }, bad: {} };
    } else if (family === "boundary") {
      const hosts = Array.isArray(rawItem.hosts)
        ? rawItem.hosts.filter((h): h is string => typeof h === "string" && /^[A-Za-z0-9.-]+$/.test(h)).slice(0, 4)
        : [];
      if (hosts.length === 0) continue;
      id = "boundary:fetch_remote";
      high = true;
      params = { hosts: Object.fromEntries(hosts.map((h) => [h, 1])) };
    } else {
      continue;
    }
    if (id === "" || params === undefined) continue;
    if (id in state.microskills.facts || id in state.microskills.forgotten) continue;
    const fact = ensureFact(state, id, family, high, params, "proposer");
    if (fact === undefined) continue;
    fact.drift = false;
    added += 1;
  }
  return added;
}

/** 手动 forget（对齐原仓 te microskills forget）：离开 facts 并永不重新学习。 */
export function forgetFact(state: RepoEconomizerState, id: string): boolean {
  const fact = state.microskills.facts[id];
  if (fact === undefined) return false;
  state.microskills.forgotten[id] = factClaim(fact) || fact.claim;
  delete state.microskills.facts[id];
  return true;
}

export function cloneFact(fact: MicroFactState): MicroFactState {
  return JSON.parse(JSON.stringify(fact)) as MicroFactState;
}
