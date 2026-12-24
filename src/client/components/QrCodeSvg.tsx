/** Zero-dependency local SVG QR Code renderer (always crisp black-on-white with ISO quiet zone). */

import type { ReactNode } from 'react'
import { encodeQrMatrix, qrMatrixToSvgPath } from '../../shared/qrcode.ts'

export interface QrCodeSvgProps {
  readonly value: string
  readonly size?: number
  readonly label?: string
}

export function QrCodeSvg({ value, size = 168, label }: QrCodeSvgProps): ReactNode {
  try {
    const matrix = encodeQrMatrix(value)
    const { viewBoxSize, path } = qrMatrixToSvgPath(matrix, 4)
    return (
      <div className="dw-qr-frame" style={{ width: size, height: size }}>
        <svg
          width={size}
          height={size}
          viewBox={`0 0 ${viewBoxSize} ${viewBoxSize}`}
          shapeRendering="crispEdges"
          role="img"
          aria-label={label || '扫码绑定二维码'}
        >
          <rect width={viewBoxSize} height={viewBoxSize} fill="#ffffff" />
          <path d={path} fill="#000000" />
        </svg>
      </div>
    )
  } catch (err) {
    return (
      <div className="dw-qr-error">
        二维码生成失败：{err instanceof Error ? err.message : String(err)}
      </div>
    )
  }
}
