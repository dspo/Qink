/**
 * Facade over @steer/ui/dialog: the implementation (portal, focus trap,
 * Esc/scrim semantics, ConfirmDialog) lives in the shared package; this
 * facade keeps the nsh-style prop surface (class / StyleObject dimensions)
 * for session consumers, mapping it onto the package's DOM-native props.
 */
import type { ReactNode } from "react";
import { Dialog as SharedDialog, type DialogChangeReason } from "@steer/ui/dialog";
import { expandStyle, type StyleObject } from "./nsh";

export type { DialogChangeReason };

export interface DialogProps {
  testID?: string;
  open?: boolean;
  animation?: "slide" | "fade" | "none";
  accessibilityLabel?: string;
  accessibilityDescription?: string;
  role?: "dialog" | "alertdialog";
  onOpen?: () => void;
  onClose?: () => void;
  onCancel?: () => void;
  onOpenChange?: (event: { open: boolean; reason: DialogChangeReason }) => void;
  /** nsh style object: numbers land as px (expandStyle) */
  style?: StyleObject;
  class?: string;
  backdropStyle?: StyleObject;
  backdropClass?: string;
  backdropTestID?: string;
  closeOnEscape?: boolean;
  closeOnBackdropPress?: boolean;
  children?: ReactNode;
}

export function Dialog(props: DialogProps) {
  const { class: className, style, backdropClass, backdropStyle, ...rest } = props;
  return (
    <SharedDialog
      {...rest}
      className={className}
      style={expandStyle(style)}
      backdropClassName={backdropClass}
      backdropStyle={expandStyle(backdropStyle)}
    />
  );
}