/**
 * Facade over @steer/ui/popover: Radix-backed non-modal popover sharing the
 * dropdown's visual language. Re-exported so consumer import paths stay
 * unchanged; width is caller-sized (e.g. Tailwind w-[320px]).
 */
export { Popover, PopoverTrigger, PopoverContent } from "@steer/ui/popover";