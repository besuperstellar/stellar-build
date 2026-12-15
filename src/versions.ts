const NUMERIC_PART = /^\d+$/

/**
 * Orders two versions such as `2.38`, `12.0` or `35.0.0-rc1` part by part, splitting on `.` and
 * `-`, so 2.4 comes before 2.38. Two numeric parts compare as numbers, and any other pair as text.
 * A missing part counts as `0` beside a numeric one, so `12` equals `12.0`, and as an empty string
 * beside text, so `35.0.0` comes before `35.0.0-rc1`.
 */
export function compareVersions(left: string, right: string): number {
  const leftParts = left.split(/[.-]/)
  const rightParts = right.split(/[.-]/)
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = comparePart(leftParts[index], rightParts[index])
    if (difference !== 0) return difference
  }
  return 0
}

function comparePart(left: string | undefined, right: string | undefined): number {
  const leftPart = left ?? (right !== undefined && NUMERIC_PART.test(right) ? '0' : '')
  const rightPart = right ?? (NUMERIC_PART.test(leftPart) ? '0' : '')
  if (NUMERIC_PART.test(leftPart) && NUMERIC_PART.test(rightPart)) {
    return Number(leftPart) - Number(rightPart)
  }
  return leftPart.localeCompare(rightPart)
}
