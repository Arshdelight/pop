/** Compact display hash: first 12 hex chars of the payload */
export function shortHash(hash: string): string {
  return hash.slice('sha256:'.length, 'sha256:'.length + 12);
}
