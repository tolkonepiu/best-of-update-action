export function packageId(value: string, parts = false): string {
  if (
    !value ||
    /[\s?#\\]/.test(value) ||
    value.includes('://') ||
    value.split('/').some((s) => !s || s === '.' || s === '..') ||
    (!parts && value.includes('/'))
  ) {
    throw new Error('Invalid registry package ID')
  }
  return parts
    ? value.split('/').map(encodeURIComponent).join('/')
    : encodeURIComponent(value)
}
