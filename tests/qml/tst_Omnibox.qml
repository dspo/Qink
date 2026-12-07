// 1207 issue_1（旧批 17）地址栏 omnibox 判定/拼接的 QML 用例（qmltestrunner）：
// Omnibox 是纯字符串单例（零 WebEngine 依赖），照 Chrome 启发式分流 URL 导航
// 与 Google search，AI 模式查询走 udm=50 入口（证据见 Omnibox.qml 常量注释）。
// 地址栏回写/芯片交互属 WebEngine 进程面与目视验收，不在本组。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 200
    height: 120

    TestCase {
        name: "OmniboxResolve"

        // 带 scheme 的输入原样导航（http/https/about/file），两模式同果
        function test_scheme_urls_navigate_verbatim() {
            const urls = ["https://example.com", "http://example.com/x?y=1#z",
                          "about:blank", "file:///tmp/index.html"]
            for (let i = 0; i < urls.length; ++i) {
                compare(Omnibox.resolve(urls[i], false), urls[i])
                compare(Omnibox.resolve(urls[i], true), urls[i])
            }
        }

        // 无 scheme 的域名形补 https://（含路径/查询串）；含点无空格单词同域名道
        function test_bare_domain_gets_https() {
            compare(Omnibox.resolve("example.com", false), "https://example.com")
            compare(Omnibox.resolve("example.com/path?q=1", false), "https://example.com/path?q=1")
            compare(Omnibox.resolve("vue.js", false), "https://vue.js")
            compare(Omnibox.resolve("sub.example.co.uk:8443/x", false), "https://sub.example.co.uk:8443/x")
        }

        // localhost / IPv4 / IPv6 字面量（含端口）识别为 URL，补 http://（Chrome 同语义）
        function test_localhost_and_ip_get_http() {
            compare(Omnibox.resolve("localhost", false), "http://localhost")
            compare(Omnibox.resolve("localhost:3000", false), "http://localhost:3000")
            compare(Omnibox.resolve("127.0.0.1", false), "http://127.0.0.1")
            compare(Omnibox.resolve("127.0.0.1:8080", false), "http://127.0.0.1:8080")
            compare(Omnibox.resolve("192.168.1.100:9000/app", false), "http://192.168.1.100:9000/app")
            compare(Omnibox.resolve("[::1]:8080", false), "http://[::1]:8080")
        }

        // 纯关键词（含中文/多词）→ Google search，查询串 encodeURIComponent
        function test_keywords_go_search() {
            compare(Omnibox.resolve("hello world", false),
                    "https://www.google.com/search?q=hello%20world")
            compare(Omnibox.resolve("天气", false),
                    "https://www.google.com/search?q=" + encodeURIComponent("天气"))
            compare(Omnibox.resolve("qt", false),
                    "https://www.google.com/search?q=qt")
        }

        // 边界：含点但带空格的关键词（「vue.js 教程」）→ search 而非 URL
        function test_dotted_keyword_with_space_searches() {
            compare(Omnibox.isUrlLike("vue.js 教程"), false)
            compare(Omnibox.resolve("vue.js 教程", false),
                    "https://www.google.com/search?q=" + encodeURIComponent("vue.js 教程"))
        }

        // 空输入/纯空白 → ""（不导航，navigate 空串早退现状语义）
        function test_empty_input_resolves_empty() {
            compare(Omnibox.resolve("", false), "")
            compare(Omnibox.resolve("", true), "")
            compare(Omnibox.resolve("   ", false), "")
        }

        // AI 模式：关键词走 udm=50 入口；URL 导航不受模式影响（Chrome 同语义）
        function test_ai_mode_query_uses_udm50() {
            compare(Omnibox.resolve("what is qml", true),
                    "https://www.google.com/search?q=what%20is%20qml&udm=50")
            compare(Omnibox.resolve("example.com", true), "https://example.com")
            compare(Omnibox.resolve("localhost:3000", true), "http://localhost:3000")
            compare(Omnibox.resolve("hello world", false),
                    "https://www.google.com/search?q=hello%20world")
        }

        // 特殊字符编码：& = + # % 等经 encodeURIComponent 不泄漏进查询串结构
        function test_search_query_encoding() {
            const q = "a&b=c d+e#f%g"
            compare(Omnibox.searchUrl(q),
                    "https://www.google.com/search?q=" + encodeURIComponent(q))
            compare(Omnibox.aiModeUrl(q),
                    "https://www.google.com/search?q=" + encodeURIComponent(q) + "&udm=50")
        }

        // 首尾空白修剪后再判定/编码（内部空白保留为查询词分隔）
        function test_trim_outer_whitespace() {
            compare(Omnibox.resolve("  example.com  ", false), "https://example.com")
            compare(Omnibox.resolve(" hello  world ", false),
                    "https://www.google.com/search?q=hello%20%20world")
        }

        // isUrlLike 启发式边界矩阵：scheme/localhost/IP/含点无空格 → true，其余 false
        function test_is_url_like_matrix() {
            const yes = ["https://a.com", "about:blank", "localhost", "localhost:3000",
                         "127.0.0.1:8080", "example.com", "vue.js", "a.b/c"]
            const no = ["hello", "hello world", "vue.js 教程", "什么 是 qml", ""]
            for (let i = 0; i < yes.length; ++i)
                compare(Omnibox.isUrlLike(yes[i]), true)
            for (let j = 0; j < no.length; ++j)
                compare(Omnibox.isUrlLike(no[j]), false)
        }

        // 中段「://」不是 scheme（评审负例）：查询串里出现协议片段落搜索，
        // 不再整串当 URL 导航
        function test_mid_string_scheme_searches() {
            const q1 = "what does file:// mean"
            compare(Omnibox.isUrlLike(q1), false)
            compare(Omnibox.resolve(q1, false),
                    "https://www.google.com/search?q=" + encodeURIComponent(q1))
            const q2 = "java 里怎么用 ftp:// 客户端"
            compare(Omnibox.isUrlLike(q2), false)
            compare(Omnibox.resolve(q2, true),
                    "https://www.google.com/search?q=" + encodeURIComponent(q2) + "&udm=50")
        }

        // 串首 scheme 带空白仍按 URL 尊重用户输入（既定决策，与中段 scheme 区分）
        function test_leading_scheme_with_space_still_url() {
            compare(Omnibox.resolve("https://a.com 说明", false), "https://a.com 说明")
            compare(Omnibox.resolve("file:///tmp/a b.html", false), "file:///tmp/a b.html")
        }

        // about: 大小写不敏感（Chrome 同语义）
        function test_about_case_insensitive() {
            compare(Omnibox.resolve("About:blank", false), "About:blank")
            compare(Omnibox.isUrlLike("ABOUT:CONFIG"), true)
        }

        // IPv6 段数口径：8 段/::压缩识别；9 段、:::、段超 4 hex 落搜索；
        // 端口不限 65535（与 IPv4 道同口径）
        function test_ipv6_literal_strictness() {
            compare(Omnibox.isUrlLike("[a:b:c:d:e:f:1:2]"), true)
            compare(Omnibox.isUrlLike("[1::2:3:4:5:6:7]"), true)
            compare(Omnibox.isUrlLike("[::1]"), true)
            compare(Omnibox.isUrlLike("[::1]:99999"), true)
            compare(Omnibox.isUrlLike("[1:2:3:4:5:6:7:8:9]"), false)
            compare(Omnibox.isUrlLike("[:::]"), false)
            compare(Omnibox.isUrlLike("[12345::]"), false)
            compare(Omnibox.resolve("[1:2:3:4:5:6:7:8:9]", false),
                    "https://www.google.com/search?q=%5B1%3A2%3A3%3A4%3A5%3A6%3A7%3A8%3A9%5D")
        }

        // 常量集中一处：落地页 google.com、search 基址、AI 模式后缀（漂移时单点改）
        function test_constants() {
            compare(Omnibox.homeUrl, "https://google.com")
            compare(Omnibox.searchBase, "https://www.google.com/search?q=")
            compare(Omnibox.aiModeSuffix, "&udm=50")
            compare(Omnibox.searchUrl("x"), "https://www.google.com/search?q=x")
            compare(Omnibox.aiModeUrl("x"), "https://www.google.com/search?q=x&udm=50")
        }
    }
}
