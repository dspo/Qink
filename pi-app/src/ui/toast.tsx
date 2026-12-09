/**
 * Facade over @steer/ui/toast: single-banner toast with an optional action,
 * module-level signal state shared by every consumer (app shell hosts
 * ToastHost; selection-comments undo drives showToast). Labels arrive as
 * props — callers pass their own t() strings.
 */
export { showToast, dismissToast, ToastHost, type ToastOptions } from "@steer/ui/toast";