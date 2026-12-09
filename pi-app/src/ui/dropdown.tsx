/**
 * Facade over @steer/ui/dropdown: Radix-backed non-modal menu with the shared
 * visual spec (steer-menu-* classes in the package's ui.css). Re-exported so
 * consumer import paths stay unchanged; callers may extend items with
 * Tailwind utilities (utilities layer outranks the package's components layer).
 */
export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuSub,
  DropdownMenuGroup,
  DropdownMenuContent,
  DropdownMenuSubContent,
  DropdownMenuItem,
  DropdownMenuSubTrigger,
  DropdownMenuSeparator,
  DropdownMenuLabel,
  DropdownMenuNote,
} from "@steer/ui/dropdown";