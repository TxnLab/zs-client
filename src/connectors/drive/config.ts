// The Google Cloud project Drive runs against: the OAuth client, the Picker's
// API key and the project number the Picker records grants under. All three
// are browser-public by design (Google's web flow ships them to every page
// that uses them), so they are VITE_ values, set per deploy.
//
// Missing any one means Drive can't work, so the Settings row says "Not
// configured" and Drive is never offered. Read behind the literal flag, so a
// build without connectors carries none of them.

export interface DriveConfig {
  clientId: string
  apiKey: string
  /** The Cloud project number. The Picker's `setAppId` needs it for drive.file
   *  to record a grant; without it every picked file later reads as 404. */
  appId: string
}

export function driveConfig(): DriveConfig | null {
  if (!(import.meta.env.VITE_ZS_CONNECTORS === '1')) return null
  const clientId = (import.meta.env.VITE_ZS_GOOGLE_CLIENT_ID ?? '').trim()
  const apiKey = (import.meta.env.VITE_ZS_GOOGLE_API_KEY ?? '').trim()
  const appId = (import.meta.env.VITE_ZS_GOOGLE_PROJECT_NUMBER ?? '').trim()
  return clientId && apiKey && appId ? { clientId, apiKey, appId } : null
}
