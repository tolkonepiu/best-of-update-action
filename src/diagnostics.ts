import { z } from 'zod'

export function responseDiagnostics(response: Response): string {
  const requestId = response.headers.get('x-github-request-id')
  return `status=${response.status}${requestId ? `, requestId=${requestId}` : ''}`
}

// Zod messages describe types and paths, not the offending values.
export function schemaDiagnostics(error: z.ZodError): string {
  return z
    .prettifyError(error)
    .replace(/\s*\n\s*/g, '; ')
    .slice(0, 500)
}
