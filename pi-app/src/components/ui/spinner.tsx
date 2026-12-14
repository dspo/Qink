import { cn } from "cn"
import { K, t } from "@/ui/i18n"
import { Loader2Icon } from "lucide-react"

function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    <Loader2Icon data-slot="spinner" role="status" aria-label={t(K.ui.loading)} className={cn("size-4 animate-spin", className)} {...props} />
  )
}

export { Spinner }
