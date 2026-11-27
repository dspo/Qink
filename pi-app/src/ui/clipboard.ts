/**
 * nsh 的 Clipboard 在 DOM 侧的等价物：copyText 写系统剪贴板，成功与否以
 * boolean 回答。Qt WebEngine 里剪贴板 API 默认会挂起（权限由宿主处理，
 * 另一个任务），这里给超时兜底，绝不永久等待；失败退回 execCommand。
 */

/** 写入超时：超过即视为环境不支持，走回退 */
const WRITE_TIMEOUT_MS = 1000;

function withTimeout(text: string): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), WRITE_TIMEOUT_MS);
    navigator.clipboard
      .writeText(text)
      .then(
        () => {
          clearTimeout(timer);
          resolve(true);
        },
        () => {
          clearTimeout(timer);
          resolve(false);
        },
      );
  });
}

/** 隐藏输入框 + execCommand 的老路：无 clipboard 权限时的兜底 */
function execCommandCopy(text: string): boolean {
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

/** 把文本写进系统剪贴板；写没写成功都给答案 */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard) {
    const ok = await withTimeout(text);
    if (ok) return true;
  }
  return execCommandCopy(text);
}
