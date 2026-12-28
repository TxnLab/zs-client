import { useEffect, useState } from 'react'

import type { Network } from '../../algorand/algod'

/**
 * A dialog a Settings row opened, held by the args it was opened with, and
 * whether that row is still there for it.
 *
 * Matched by account as well as row: the session can change in another tab,
 * and a row read for another account carries that account's figures, not the
 * ones the run was captured for. By network too, though the network is the
 * build's and no setting moves it today: an old account's address is the same
 * on every network. By id, not by object: the list is read again on focus, and
 * a new array under an open dialog must not close it.
 *
 * It closes for good when the section's account or network moves, or when a
 * list read drops its row: kept, it would open again by itself when the
 * session moved back or a later read brought the row back.
 *
 * Network and account are checked twice on purpose. In `gone` they close the
 * dialog for good the moment either moves, before the new list has loaded;
 * without that, moving back before that list loads would open the dialog
 * again. In `open` they keep the dialog from being rendered over the other row
 * for the one commit before that effect runs. Only the first is a rule a test
 * can see; the second costs nothing.
 */
export function useRowDialog<T extends { network: Network; mainAddress: string }>(
  network: Network,
  mainAddress: string,
  /** The rows' ids; undefined while the list has not been read. */
  ids: readonly string[] | undefined,
  idOf: (opened: T) => string,
) {
  const [opened, setOpened] = useState<T | null>(null)
  const moved =
    opened !== null && (opened.network !== network || opened.mainAddress !== mainAddress)
  const index = opened !== null && !moved ? (ids ?? []).indexOf(idOf(opened)) : -1
  const gone = opened !== null && (moved || (ids !== undefined && index < 0))
  useEffect(() => {
    if (gone) setOpened(null)
  }, [gone])
  return { opened, setOpened, index }
}
