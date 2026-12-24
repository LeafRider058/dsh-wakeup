/** Clean SVG icon for dsh-wakeup sidebar tab, header badge, and settings navigation. */

import type { ReactNode } from 'react'

export function WakeupIcon({ size = 16 }: { readonly size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="13" r="8" />
      <path d="M12 9v4l2.5 2.5" />
      <path d="M5 3 2 6" />
      <path d="m22 6-3-3" />
      <path d="M10 2h4" />
    </svg>
  )
}
