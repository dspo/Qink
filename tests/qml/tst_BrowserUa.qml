// issue_13 Chrome 兼容别名 derive 的 QML 用例（qmltestrunner）：BrowserUa
// 是纯字符串单例（零 WebEngine 依赖），剥 QtWebEngine 令牌、保留平台段与
// Chrome base 版本（truthful）、幂等、版本无关。浏览器 profile 的运行时
// 身份（请求头 / navigator.userAgent / userAgentData / window.chrome shim）
// 由 UA 回声 harness 与 STEER_SELFTEST 承跑，不在本组（WebEngine 进程面）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 200
    height: 120

    TestCase {
        name: "BrowserUaDerive"

        // 三平台引擎默认串（平台段形态各异，令牌位置同构）：剥后逐字符等于
        // 标准 Chrome 形态——平台段与 Chrome base 版本原样保留
        function test_macos_default_derives_chrome_form() {
            const base = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) QtWebEngine/6.140.0 Chrome/140.0.0.0 Safari/537.36"
            compare(BrowserUa.chromeForm(base),
                    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36")
        }

        function test_windows_default_derives_chrome_form() {
            const base = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) QtWebEngine/6.12.0 Chrome/138.0.0.0 Safari/537.36"
            compare(BrowserUa.chromeForm(base),
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36")
        }

        function test_linux_default_derives_chrome_form() {
            const base = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) QtWebEngine/6.12.0 Chrome/138.0.0.0 Safari/537.36"
            compare(BrowserUa.chromeForm(base),
                    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36")
        }

        // 版本无关：正则不锚定 6.x——任意 QtWebEngine 版本同剥，
        // Qt/WebEngine 升级不漂移
        function test_token_version_agnostic() {
            const head = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko)"
            const tail = " Chrome/140.0.0.0 Safari/537.36"
            compare(BrowserUa.chromeForm(head + " QtWebEngine/6.9.1" + tail),
                    head + tail)
            compare(BrowserUa.chromeForm(head + " QtWebEngine/7.0.0" + tail),
                    head + tail)
        }

        // 幂等：已是 Chrome 形态（无令牌）原样返回；二次 derive 不动一次结果
        function test_no_token_idempotent() {
            const chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
            compare(BrowserUa.chromeForm(chrome), chrome)
            const base = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) QtWebEngine/6.140.0 Chrome/140.0.0.0 Safari/537.36"
            const once = BrowserUa.chromeForm(base)
            compare(BrowserUa.chromeForm(once), once)
        }

        // 空串进空串出：profile 侧赋值空串语义＝未设置（仍回落引擎默认），
        // derive 不造串
        function test_empty_stays_empty() {
            compare(BrowserUa.chromeForm(""), "")
        }
    }
}