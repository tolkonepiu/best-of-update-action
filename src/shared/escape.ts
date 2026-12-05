export function html(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      })[char]!
  )
}

export function markdown(value: string): string {
  return html(value)
    .replace(/([\\`*_[\]{}()!|#])/g, '\\$1')
    .replace(/[\r\n\t]+/g, ' ')
}

export function httpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\u0000-\u0020]/.test(value))
    return undefined
  try {
    const url = new URL(value)
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !url.hostname ||
      url.username ||
      url.password
    )
      return undefined
    return url.href.replace(/[<>"'\\`]/g, (char) => encodeURIComponent(char))
  } catch {
    return undefined
  }
}

export function validUrl(value: unknown): value is string {
  return httpUrl(value) !== undefined
}
