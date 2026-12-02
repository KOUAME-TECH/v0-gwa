import Image from "next/image"
import { cn } from "@/lib/utils"

const OPTIMIZABLE = "https://frorfexbcyfbydkiwxqv.supabase.co/storage/v1/object/public/"

/** Avatar rond servi par next/image (≈ 2-5 Ko au lieu de ~845 Ko en 1024×1024). */
export function OptimizedAvatar({
  src,
  name,
  size = 40,
  className,
}: {
  src: string | null | undefined
  name: string
  size?: number
  className?: string
}) {
  const initial = (name || "?").trim().charAt(0).toUpperCase() || "?"
  const box = cn("relative inline-flex shrink-0 overflow-hidden rounded-full bg-[#2F7D32] text-white", className)
  if (!src || !src.startsWith(OPTIMIZABLE)) {
    return (
      <span className={box} style={{ width: size, height: size }} aria-hidden="true">
        <span className="m-auto text-sm">{initial}</span>
      </span>
    )
  }
  return (
    <span className={box} style={{ width: size, height: size }}>
      <Image src={src} alt={name} width={size} height={size} sizes={`${size}px`} quality={60} className="h-full w-full object-cover" />
    </span>
  )
}
