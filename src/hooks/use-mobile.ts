import * as React from 'react'

const MOBILE_BREAKPOINT = 768
// Model-picker Dialog ↔ Drawer split:
// below 860px there isn't room for the 480px dialog plus a usable
// flyout gutter, so the picker drops to the drawer earlier than the
// generic mobile threshold.
const PICKER_BREAKPOINT = 860
const LG_BREAKPOINT = 1024

function useIsBelowBreakpoint(breakpoint: number): boolean {
  const [matches, setMatches] = React.useState<boolean | undefined>(undefined)

  React.useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${breakpoint - 1}px)`)
    const onChange = () => {
      setMatches(window.innerWidth < breakpoint)
    }
    mql.addEventListener('change', onChange)
    setMatches(window.innerWidth < breakpoint)
    return () => mql.removeEventListener('change', onChange)
  }, [breakpoint])

  return !!matches
}

export function useIsMobile() {
  return useIsBelowBreakpoint(MOBILE_BREAKPOINT)
}

// Decoupled from `useIsMobile` (768) so the picker's surface split can
// sit at 860 without moving the settings modal or composer centering.
export function useIsBelowPickerBreakpoint() {
  return useIsBelowBreakpoint(PICKER_BREAKPOINT)
}

// Sidebar collapses to a slide-in drawer below `lg`, matching Venice's
// tablet treatment. Decoupled from `useIsMobile` so the model-picker
// (Dialog ↔ Drawer split) and the composer centering on /chat/new keep
// their original 768px threshold.
export function useIsBelowLg() {
  return useIsBelowBreakpoint(LG_BREAKPOINT)
}
