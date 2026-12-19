import { useEffect, useState } from 'react'
import { useSelector } from 'react-redux'

import { sendBlockingNotice, UNDECIDED } from '../chat/solana-funds-modal'
import { selectAnySettlementWindowOpen } from '../state/conversation/slice'
import { readSolanaFunding } from './solana-funding'

const POLL_MS = 30_000

/**
 * Why a paid message can't open on the Solana rail, or null. The low-balance
 * gate reads only USDC; this reads what it can't see, SOL for the ticket rent
 * pool above all, so a tester holding USDC and no SOL is told to add SOL
 * rather than sent into a failed open.
 *
 * Read on mount, every POLL_MS while the tab is visible, and when it becomes
 * visible again, which is how a deposit made in a wallet or a faucet tab
 * shows up. No read starts while a settlement window is open: the turn's own
 * ticket is settling, and the next verdict is better taken after it. A read
 * that fails, whole or in part, keeps the last verdict, and one read runs at a
 * time, so a slow answer never overwrites a newer one.
 */
export function useSolanaSendBlock(address: string | null, onSolana: boolean): string | null {
  const settlementWindowOpen = useSelector(selectAnySettlementWindowOpen)
  const [verdict, setVerdict] = useState<{ address: string; notice: string | null } | null>(null)
  // Leaving Solana forgets the verdict: the address comes back unchanged
  // when the payer switches back, and a deposit made meanwhile would leave
  // the old notice showing until the next read answered.
  if (!onSolana && verdict !== null) setVerdict(null)

  useEffect(() => {
    if (!onSolana || address === null || settlementWindowOpen) return
    let live = true
    let reading = false
    const read = async () => {
      if (reading || document.visibilityState !== 'visible') return
      reading = true
      try {
        const notice = sendBlockingNotice(await readSolanaFunding(address))
        if (live && notice !== UNDECIDED) setVerdict({ address, notice })
      } catch (err) {
        // A failed read decides nothing; the last verdict stands.
        console.warn('[zs/solana-funding] read failed', err)
      } finally {
        reading = false
      }
    }
    void read()
    const id = window.setInterval(() => void read(), POLL_MS)
    const onVisible = () => void read()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      live = false
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [address, onSolana, settlementWindowOpen])

  if (!onSolana || address === null || verdict?.address !== address) return null
  return verdict.notice
}
