export type WaVersion = [number, number, number]

type VersionResult = { version: number[]; isLatest: boolean }

export type WaVersionSource = 'web.whatsapp.com' | 'baileys-master' | 'bundled'

/**
 * The WhatsApp Web version the socket announces. WhatsApp refuses a version it considers too old with a
 * 405 before any QR is sent, and the version hard-coded in Baileys' master branch lags behind (seen on
 * 2026-12-01: 2.3000.1043857760 → 405, the live 2.3000.1056643362 → QR). So the live revision from
 * web.whatsapp.com comes first, Baileys' master value second, the version bundled in the package last.
 * The Baileys functions are passed in (waSession.ts) so this stays testable without loading Baileys.
 */
export async function resolveWaVersion(deps: {
  fetchWeb: () => Promise<VersionResult>
  fetchBaileys: () => Promise<VersionResult>
  bundled: number[]
}): Promise<{ version: WaVersion; source: WaVersionSource }> {
  const web = await deps.fetchWeb().catch(() => undefined)
  if (web?.isLatest) return { version: web.version as WaVersion, source: 'web.whatsapp.com' }

  const baileys = await deps.fetchBaileys().catch(() => undefined)
  if (baileys?.isLatest) return { version: baileys.version as WaVersion, source: 'baileys-master' }

  return { version: deps.bundled as WaVersion, source: 'bundled' }
}
