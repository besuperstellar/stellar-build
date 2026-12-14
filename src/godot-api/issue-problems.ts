import type { z } from 'zod'

/** Returns each issue of a failed parse as `<path>: <message>`, such as `classes[3].hash: …`. */
export function issueProblems(error: z.ZodError): string[] {
  return error.issues.map(issue => {
    const path = issue.path
      .map((part, index) =>
        typeof part === 'number' ? `[${part}]` : `${index === 0 ? '' : '.'}${String(part)}`,
      )
      .join('')
    return path === '' ? issue.message : `${path}: ${issue.message}`
  })
}
