import { RotateCw } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { useDangerousStaleness } from '../../lib/staleness-store'
import { bakedSha, useVersionStatus } from '../../lib/version-check'
import { SettingRow } from './setting-row'

// The running build's short commit SHA with its update status, plus an Update
// action once the version check has seen a newer deploy — either tier: a newer
// SHA (the toast's state) or a changed compat fingerprint (the composer
// notice's state). Reads what the one running poller last saw; Settings
// requests a fresh check on open. When the check can't compare (preview, DEV,
// missing baked value, null response) the sub-line is just the SHA — never an
// "Up to date" the check didn't establish. Also the on-device readout for "is
// this home-screen app on the latest build?".
export function VersionRow() {
  const status = useVersionStatus()
  const dangerous = useDangerousStaleness()
  const sha = bakedSha()
  const shortSha = sha ? sha.slice(0, 7) : 'unknown'
  const updateAvailable = status === 'newer' || dangerous

  const statusText = updateAvailable
    ? 'Update available'
    : status === 'current'
      ? 'Up to date'
      : null

  return (
    <SettingRow
      inline
      centerControl
      label="Version"
      description={
        <span data-testid="settings-version-value">
          {statusText ? `${shortSha} · ${statusText}` : shortSha}
        </span>
      }
      data-testid="settings-version-row"
    >
      {updateAvailable ? (
        <Button
          type="button"
          variant="outline"
          onClick={() => window.location.reload()}
          data-testid="settings-version-update"
        >
          <RotateCw data-icon="inline-start" aria-hidden="true" />
          Update
        </Button>
      ) : null}
    </SettingRow>
  )
}
