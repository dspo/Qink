; QuickMirror 的 C++ 高亮查询（M2 语法层自研）。
;
; 这是本项目的查询数据，不是从别处拷贝的代码；节点名取自
; tree-sitter-cpp v0.23.4 的 src/node-types.json。
;
; 约定：
; - 捕获顺序即覆盖顺序：通用捕获在前、专门捕获在后；同一起点按跨度从外到内，
;   同范围时靠后的模式覆盖靠前的模式（视图按返回顺序写 QTextLayout 格式）。
; - 只用 #match? 一条谓词（全大写标识符当常量），其余尽量不用谓词：客户端
;   只实现 #eq? / #match? / #any-of? 及 not 版本，多用谓词会让查询不可移植。
; - 关键字/运算符用匿名 token 名（语法树里的词法叶子），不用正则。

; ---------------- 注释 / 字符串 / 字符 ----------------

(comment) @comment

(string_literal) @string
(raw_string_literal) @string
(char_literal) @character
(system_lib_string) @string.special
(escape_sequence) @string.escape

; ---------------- 数字 ----------------

(number_literal) @number

; ---------------- 通用标识符 ----------------
;
; 必须排在专门捕获之前：同范围时模式序靠后的覆盖靠前的（宏名 / 函数名 /
; 字段名在下面会被更专门的模式重新着色）。

(identifier) @variable
(field_identifier) @property

; 全大写标识符按常量处理（宏、常量命名约定）。谓词是本查询唯一的谓词使用。
((identifier) @constant
 (#match? @constant "^[A-Z][A-Z0-9_]*$"))

; ---------------- 预处理器 ----------------

(preproc_directive) @keyword.directive
; #include 等指令在 grammar 里是匿名 token（preproc_directive 仅用于部分指令）。
[
    "#include"
    "#define"
    "#if"
    "#ifdef"
    "#ifndef"
    "#else"
    "#elif"
    "#elifdef"
    "#elifndef"
    "#endif"
] @keyword.directive
(preproc_include path: (string_literal) @string.special.path)
(preproc_include path: (system_lib_string) @string.special.path)
(preproc_def name: (identifier) @constant.macro)
(preproc_function_def name: (identifier) @constant.macro)
(preproc_params) @variable.parameter
(preproc_ifdef name: (identifier) @constant.macro)
(preproc_arg) @string.special

; ---------------- 关键字 ----------------
;
; 只列匿名 token；primitive_type / type_identifier 等具名节点单独捕获，
; 避免同一范围被两次着色（long/short/signed/unsigned 归 primitive_type）。
[
    "alignas"
    "alignof"
    "asm"
    "break"
    "case"
    "catch"
    "class"
    "concept"
    "const"
    "consteval"
    "constexpr"
    "constinit"
    "continue"
    "decltype"
    "default"
    "delete"
    "do"
    "else"
    "enum"
    "explicit"
    "extern"
    "final"
    "for"
    "friend"
    "goto"
    "if"
    "inline"
    "mutable"
    "namespace"
    "new"
    "noexcept"
    "noreturn"
    "override"
    "private"
    "protected"
    "public"
    "register"
    "requires"
    "return"
    "sizeof"
    "static"
    "static_assert"
    "struct"
    "switch"
    "template"
    "thread_local"
    "throw"
    "try"
    "typedef"
    "typename"
    "union"
    "using"
    "virtual"
    "volatile"
    "while"
    "xor"
    "xor_eq"
    "and"
    "and_eq"
    "or"
    "or_eq"
    "not"
    "not_eq"
    "bitand"
    "bitor"
    "compl"
    "offsetof"
    "defined"
] @keyword

; ---------------- 类型 / 命名空间 ----------------

(primitive_type) @type.builtin
(sized_type_specifier) @type.builtin
(auto) @type.builtin
(type_identifier) @type
(namespace_identifier) @namespace

; ---------------- 常量 ----------------

(true) @constant.builtin
(false) @constant.builtin
(null) @constant.builtin
(this) @variable.builtin

; ---------------- 函数 ----------------

(function_declarator declarator: (identifier) @function)
(function_declarator declarator: (field_identifier) @function)
(function_declarator declarator: (qualified_identifier name: (identifier) @function))
(function_declarator declarator: (qualified_identifier name: (field_identifier) @function))
(template_function name: (identifier) @function)
(template_method name: (field_identifier) @function)
(operator_name) @function

(call_expression function: (identifier) @function.call)
(call_expression function: (qualified_identifier name: (identifier) @function.call))
(call_expression function: (template_function name: (identifier) @function.call))
(call_expression function: (field_expression field: (field_identifier) @function.call))
(call_expression function: (field_expression field: (template_method name: (field_identifier) @function.call)))

; ---------------- 运算符 ----------------

[
    "+"
    "-"
    "*"
    "/"
    "%"
    "="
    "=="
    "!="
    "<"
    ">"
    "<="
    ">="
    "<=>"
    "&&"
    "||"
    "!"
    "&"
    "|"
    "^"
    "~"
    "<<"
    ">>"
    "+="
    "-="
    "*="
    "/="
    "%="
    "&="
    "|="
    "^="
    "<<="
    ">>="
    "++"
    "--"
    "->*"
    ".*"
    "?"
] @operator

; ---------------- 标点 ----------------

[
    "("
    ")"
    "["
    "]"
    "{"
    "}"
] @punctuation.bracket

[
    ";"
    ","
    "."
    "::"
    "->"
    ":"
] @punctuation.delimiter