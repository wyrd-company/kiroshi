import type { LucideIcon } from "lucide-react";
import { iconMask } from "../host/composer-buttons.ts";
import { cn } from "../../lib/utils";

/**
 * A contribution's SVG image in one color, or a general icon for a contribution that declares none.
 * It is an `svg` element like the stock icons, so the stock rules give it their size and color.
 */
export function ContributionIcon({ icon, general: General, className }: {
  readonly icon: string | undefined;
  readonly general: LucideIcon;
  readonly className?: string;
}) {
  if (icon === undefined) return <General aria-hidden className={className} />;
  return (
    <svg
      aria-hidden
      className={cn("bg-current mask-contain mask-center mask-no-repeat", className)}
      style={{ maskImage: iconMask(icon) }}
    />
  );
}
