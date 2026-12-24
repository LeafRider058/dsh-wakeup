/** Zero-dependency pure SVG sparkline cards for numeric metric series. */

import type { ReactNode } from 'react'
import type { MetricPoint } from '../../shared/types.ts'

function formatNum(v: number): string {
  if (Number.isInteger(v)) return String(v)
  if (Math.abs(v) < 0.001 && v !== 0) return v.toExponential(2)
  return Number(v.toFixed(4)).toString()
}

function SingleSparkline({
  name,
  points,
}: {
  readonly name: string
  readonly points: readonly MetricPoint[]
}): ReactNode {
  const width = 120
  const height = 28
  const pad = 3
  const values = points.map((p) => p.value)
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min || 1
  const first = values[0]
  const last = values[values.length - 1]
  const delta = last - first
  const deltaSign = delta > 0 ? '+' : ''

  const coords = values.map((v, i) => {
    const x =
      values.length === 1
        ? width / 2
        : pad + (i / (values.length - 1)) * (width - pad * 2)
    const y =
      values.length === 1
        ? height / 2
        : pad + (1 - (v - min) / span) * (height - pad * 2)
    return { x, y }
  })

  const polyPoints = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ')
  const lastCoord = coords[coords.length - 1]

  return (
    <div className="dw-spark-card">
      <div className="dw-spark-head">
        <span className="dw-spark-name">{name}</span>
        <span className="dw-spark-val">
          {formatNum(last)}
          {values.length > 1 && (
            <span className="dw-spark-delta"> ({deltaSign}{formatNum(delta)})</span>
          )}
        </span>
      </div>
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="dw-spark-svg">
        {coords.length > 1 && (
          <polyline
            fill="none"
            stroke="var(--accent-color, #3b82f6)"
            strokeWidth="1.6"
            strokeLinejoin="round"
            strokeLinecap="round"
            points={polyPoints}
          />
        )}
        <circle cx={lastCoord.x} cy={lastCoord.y} r="2.4" fill="var(--accent-color, #3b82f6)" />
      </svg>
    </div>
  )
}

export function MetricSparklines({
  series,
}: {
  readonly series: Record<string, readonly MetricPoint[]> | undefined
}): ReactNode {
  if (!series) return null
  const entries = Object.entries(series).filter(([, pts]) => Array.isArray(pts) && pts.length > 0)
  if (entries.length === 0) return null

  return (
    <div className="dw-spark-grid">
      {entries.slice(0, 6).map(([name, points]) => (
        <SingleSparkline key={name} name={name} points={points} />
      ))}
    </div>
  )
}
