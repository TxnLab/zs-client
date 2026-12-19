/**
 * A SECOND instance of the real `@radix-ui/react-dismissable-layer` module,
 * standing in for the copy `@unifold/connect-react` inlines into its own bundle.
 *
 * Worth reproducing with the real thing rather than a hand-rolled double: a
 * double can only demonstrate the caching rule its author already believes,
 * where this demonstrates Radix's.
 *
 * The `?sdk-copy` suffix is what guarantees the second instance: Vite keys
 * modules by resolved id, so the query gives this import its own scope — its own
 * `originalBodyPointerEvents`, its own layer set — no matter how the package
 * manager resolves the two specifiers. Dropping it would not fail a test today
 * (the app reaches Radix through the `radix-ui` meta-package, whose nested
 * dependency is a different physical file), but it would quietly make the suite
 * depend on that layout.
 *
 * `@radix-ui/react-dismissable-layer` is therefore a real devDependency of this
 * repo, declared in `package.json` rather than borrowed from `radix-ui`'s
 * transitive tree. It was undeclared at first and typecheck passed locally on a
 * stray hoisted copy, then failed on CI's clean install. Pinned exact, to the
 * version `radix-ui` itself resolves: the point of the double is that the SDK
 * bundles *the same code* in a separate scope, so a range that drifts away from
 * the app's own copy would weaken the reproduction without failing anything.
 */
// @ts-expect-error — the query-suffixed specifier resolves at runtime, not in tsc
import * as sdkRadix from '@radix-ui/react-dismissable-layer?sdk-copy'
import type * as radix from '@radix-ui/react-dismissable-layer'

export const SdkDismissableLayer = (sdkRadix as typeof radix).DismissableLayer

/** A modal layer from the SDK's copy of Radix: it disables outside pointer events. */
export function SdkModalLayer() {
  return <SdkDismissableLayer disableOutsidePointerEvents onDismiss={() => {}} />
}
