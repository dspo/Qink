/**
 * Shiki 高亮器：精选语言集、浅深双主题，走 JS 正则引擎（不引 Oniguruma 的
 * wasm）。本模块连同全部 grammar 由 code-plugin.ts 延迟装载，产物独立成一个
 * chunk（shiki.js）。
 *
 * 语言集是 agent 会话里常见的那一批（v1 的 17 种扩到 53 种）；不在表里的语言
 * 落素代码，不影响正文。要加语言：从 shiki/langs 引进来、加进 LANGUAGES
 * （注意用的是语言 id，不是别名——bash/dockerfile/vim/nu 这类是别名）。
 */
import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import githubDark from "shiki/themes/github-dark.mjs";
import githubLight from "shiki/themes/github-light.mjs";
import c from "shiki/langs/c.mjs";
import cmake from "shiki/langs/cmake.mjs";
import cpp from "shiki/langs/cpp.mjs";
import csharp from "shiki/langs/csharp.mjs";
import css from "shiki/langs/css.mjs";
import dart from "shiki/langs/dart.mjs";
import diff from "shiki/langs/diff.mjs";
import docker from "shiki/langs/docker.mjs";
import elixir from "shiki/langs/elixir.mjs";
import erlang from "shiki/langs/erlang.mjs";
import go from "shiki/langs/go.mjs";
import graphql from "shiki/langs/graphql.mjs";
import groovy from "shiki/langs/groovy.mjs";
import hcl from "shiki/langs/hcl.mjs";
import haskell from "shiki/langs/haskell.mjs";
import html from "shiki/langs/html.mjs";
import ini from "shiki/langs/ini.mjs";
import java from "shiki/langs/java.mjs";
import javascript from "shiki/langs/javascript.mjs";
import json from "shiki/langs/json.mjs";
import jsonc from "shiki/langs/jsonc.mjs";
import jsx from "shiki/langs/jsx.mjs";
import kotlin from "shiki/langs/kotlin.mjs";
import latex from "shiki/langs/latex.mjs";
import lua from "shiki/langs/lua.mjs";
import markdown from "shiki/langs/markdown.mjs";
import matlab from "shiki/langs/matlab.mjs";
import nginx from "shiki/langs/nginx.mjs";
import nushell from "shiki/langs/nushell.mjs";
import objectiveC from "shiki/langs/objective-c.mjs";
import php from "shiki/langs/php.mjs";
import powershell from "shiki/langs/powershell.mjs";
import proto from "shiki/langs/proto.mjs";
import python from "shiki/langs/python.mjs";
import qml from "shiki/langs/qml.mjs";
import r from "shiki/langs/r.mjs";
import ruby from "shiki/langs/ruby.mjs";
import rust from "shiki/langs/rust.mjs";
import scala from "shiki/langs/scala.mjs";
import scss from "shiki/langs/scss.mjs";
import shellscript from "shiki/langs/shellscript.mjs";
import sql from "shiki/langs/sql.mjs";
import svelte from "shiki/langs/svelte.mjs";
import swift from "shiki/langs/swift.mjs";
import systemd from "shiki/langs/systemd.mjs";
import toml from "shiki/langs/toml.mjs";
import tsx from "shiki/langs/tsx.mjs";
import typescript from "shiki/langs/typescript.mjs";
import viml from "shiki/langs/viml.mjs";
import vue from "shiki/langs/vue.mjs";
import xml from "shiki/langs/xml.mjs";
import yaml from "shiki/langs/yaml.mjs";
import zig from "shiki/langs/zig.mjs";

const LANGUAGES = [
  shellscript,
  c,
  cmake,
  cpp,
  csharp,
  css,
  dart,
  diff,
  docker,
  elixir,
  erlang,
  go,
  graphql,
  groovy,
  hcl,
  haskell,
  html,
  ini,
  java,
  javascript,
  json,
  jsonc,
  jsx,
  kotlin,
  latex,
  lua,
  markdown,
  matlab,
  nginx,
  nushell,
  objectiveC,
  php,
  powershell,
  proto,
  python,
  qml,
  r,
  ruby,
  rust,
  scala,
  scss,
  sql,
  svelte,
  swift,
  systemd,
  toml,
  tsx,
  typescript,
  viml,
  vue,
  xml,
  yaml,
  zig,
];

let creating: Promise<HighlighterCore> | null = null;

/** 取高亮器单例（首次调用才建） */
export function createHighlighter(): Promise<HighlighterCore> {
  creating ??= createHighlighterCore({
    themes: [githubLight, githubDark],
    langs: LANGUAGES,
    // forgiving：个别 grammar 的正则 JS 引擎不认，跳过它而不是整门语言装不上
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  });
  return creating;
}
