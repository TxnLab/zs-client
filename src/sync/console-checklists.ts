import type { S3FormValues } from '../persistence/mirror/backends/s3/setup'
import { providerById, type S3ProviderId } from '../persistence/mirror/backends/s3/providers'
import { consoleFor } from './provider-notes'

// Screen 5's two lists.
//
// The console route and the terminal route are genuinely different lists, not
// one list plus a card: when `npx @txnlab/zs-sync-setup` runs, the CORS and
// versioning rows are things it *does*, so leaving them on screen would have
// the user perform steps the tool already performed. Hence a toggle that swaps
// the list rather than a second card beside it.
//
// The wording is the shipped guide's, narrowed to one line per row — every
// hazard it explained in a paragraph is either a `detail` here or a check on
// screen 7 that fires only when it actually bites.

/** Which of the two lists screen 5 is showing. */
export type ConsoleRoute = 'console' | 'terminal'

/**
 * The step heading, which names a console only where there is one to name.
 *
 * It used to be `Do these in the {Provider} console` unconditionally, and that
 * is true of exactly one of the six cases below.
 *
 * **The route.** On the terminal side the console is two stops of four for
 * Filebase and R2, and for AWS, Garage, SeaweedFS and Other it is not
 * necessarily a stop at all — their first row reads "Nothing to create — the
 * command makes the bucket", under a heading that had just sent them to a
 * console to make one. That side names the route instead, which is the one
 * heading true of every provider on it.
 *
 * **The provider.** Garage, SeaweedFS and Other have no console: `home` is
 * null, which is also why no "Open X" link renders beside the toggle. Their
 * console-route rows are shell commands — `garage bucket create`, `weed
 * shell`, `aws s3api put-bucket-cors` — headed, until now, by a sentence
 * sending the user to a console the product does not have.
 *
 * Each row still says where its own step happens, which is where the
 * per-provider detail belongs.
 */
export function consoleHeading(providerId: S3ProviderId, route: ConsoleRoute): string {
  if (route === 'terminal') return 'Set this up from a terminal'
  if (consoleFor(providerId).home === null) return 'Set up the bucket'
  return `Do these in the ${providerById(providerId).label} console`
}

export interface ChecklistItem {
  id: string
  /** The instruction. One line. */
  text: string
  /** One more line, only where the row has a hazard the text cannot carry. */
  detail?: string
  /** A value we generated, offered with a Copy pill. */
  copy?: string
  /** A console page this row happens on. */
  open?: { label: string; url: string }
  /**
   * Renders the CORS rule under the row: `shown` where pasting it IS the step,
   * `folded` where the row offers a console preset that does the same job and
   * the rule is only the fallback.
   */
  cors?: 'shown' | 'folded'
  /** A command the user runs, rendered as a code block. */
  code?: string
}

/**
 * The versioning caveat, and only where versioning is real.
 *
 * Deleting a chat has to actually delete it, and a version history quietly
 * keeps the copy the user asked to be rid of — but R2 has no versioning at all
 * and Garage's is a stub that always reports "not enabled". Telling those users
 * to go and check is sending them to look for a setting that is not there.
 *
 * A NOTE rather than a checklist row. As a row it was a step that asks the user
 * to do nothing: this flow generates a new bucket name, a new bucket has
 * versioning off on every provider that has it at all, and Filebase — the
 * default lane — exposes no versioning control in its console for anyone to
 * switch. So the row could be ticked by everybody and acted on by nobody. The
 * fact still earns a line, because it is the one hazard here that no check can
 * catch: `Can delete` passes against a versioned bucket, which answers a DELETE
 * by writing a delete marker over a copy it keeps.
 */
export function versioningNote(providerId: S3ProviderId): string | null {
  if (!consoleFor(providerId).versioning) return null
  return 'Versioning stays off — a version history keeps the copy you asked to be deleted.'
}

export function consoleChecklist(providerId: S3ProviderId, bucket: string): ChecklistItem[] {
  const console_ = consoleFor(providerId)
  const corsRow: ChecklistItem = {
    id: 'cors',
    text: 'Apply the CORS rule to the bucket.',
    detail: 'Or paste this rule:',
    cors: 'shown',
  }

  switch (providerId) {
    case 'filebase':
      return [
        {
          id: 'bucket',
          text: 'Create a bucket named',
          copy: bucket,
          detail: 'Bucket type S3, not IPFS.',
          open: { label: 'Buckets', url: console_.buckets ?? '' },
        },
        {
          id: 'keys',
          // Not "copy the token and the secret": they are two values pasted
          // into two fields on the NEXT screen, so a row that asks for them
          // here describes a gesture the user cannot finish — and the screen
          // that needs them carries its own link back to this page.
          text: 'Find your keys under Access Keys.',
          detail: 'Leave the tab open — the next screen takes them one at a time.',
          open: { label: 'Access Keys', url: console_.keys ?? '' },
        },
        {
          ...corsRow,
          text: 'On the bucket’s CORS tab, choose Public Read-Write and save.',
          detail: 'Read-Only passes the first checks and fails on write.',
          // Filebase is the one provider with a one-click preset for this, and
          // an open JSON block under it hid that preset in plain sight.
          cors: 'folded',
        },
      ]

    case 'r2':
      return [
        {
          id: 'bucket',
          text: 'Create a private bucket named',
          copy: bucket,
          open: { label: 'R2', url: console_.buckets ?? '' },
        },
        {
          id: 'keys',
          text: 'Create an API token with Object Read & Write, scoped to that bucket.',
          // The two tokens are the thing to get right here: the app keeps the
          // narrow one, and it passes every check on screen 7 — but it cannot
          // create the bucket or touch CORS, which is why those two steps
          // happen in the dashboard rather than with this token.
          detail:
            'That is the token this app keeps. Creating the bucket and editing CORS need Admin Read & Write, or the dashboard.',
          open: { label: 'API tokens', url: console_.keys ?? '' },
        },
        {
          ...corsRow,
          text: 'On the bucket’s Settings tab, add the CORS policy.',
        },
      ]

    case 'aws':
      return [
        {
          id: 'bucket',
          text: 'Create a bucket named',
          copy: bucket,
          detail: 'Leave Block Public Access switched on.',
          open: { label: 'S3', url: console_.buckets ?? '' },
        },
        {
          id: 'keys',
          text: 'Create an IAM user allowed only this bucket, and give it an access key.',
          detail:
            's3:ListBucket on the bucket; s3:GetObject, s3:PutObject and s3:DeleteObject on its contents.',
          open: { label: 'IAM', url: console_.keys ?? '' },
        },
        {
          ...corsRow,
          text: 'Under Permissions → Cross-origin resource sharing, paste the rule.',
        },
      ]

    case 'garage':
      return [
        {
          id: 'bucket',
          text: 'Create the bucket and a key, and let the key use the bucket.',
          code: `garage bucket create ${bucket}\ngarage key create zerosignal\ngarage bucket allow --read --write ${bucket} --key zerosignal`,
          detail: 'The command prints a Key ID and a Secret key — those are the two fields next.',
        },
        {
          ...corsRow,
          text: 'Apply the CORS rule. Save it as cors.json, then:',
          code: `aws s3api put-bucket-cors \\\n  --endpoint-url https://storage.example.com \\\n  --bucket ${bucket} \\\n  --cors-configuration file://cors.json`,
        },
        {
          id: 'region',
          text: 'Check the region matches s3_region in garage.toml.',
          // Worth ruling out early: the failure is `AuthorizationHeaderMalformed`,
          // which reads as a credential problem and is not one.
          detail: 'Getting it wrong is refused as a bad signature, not as a bad region.',
        },
      ]

    case 'seaweedfs':
      return [
        {
          id: 'bucket',
          text: 'Create the bucket.',
          code: `aws s3 mb s3://${bucket} --endpoint-url https://storage.example.com`,
        },
        {
          id: 'keys',
          text: 'Make a key in weed shell.',
          code: `s3.configure -user=zerosignal -apply \\\n  -access_key=pick-a-key-name \\\n  -secret_key=pick-a-long-random-secret \\\n  -buckets=${bucket} -actions=Read,Write,List,Tagging`,
          detail: 'Use a created identity rather than an admin one.',
        },
        {
          ...corsRow,
          text: 'Apply the CORS rule. Save it as cors.json, then:',
          code: `aws s3api put-bucket-cors \\\n  --endpoint-url https://storage.example.com \\\n  --bucket ${bucket} \\\n  --cors-configuration file://cors.json`,
        },
      ]

    default:
      return [
        { id: 'bucket', text: 'Create a bucket named', copy: bucket },
        {
          id: 'keys',
          text: 'Make a key that can list the bucket and get, put and delete objects.',
          detail: 'Listing is the one to check — some services allow the other three without it.',
        },
        corsRow,
      ]
  }
}

/**
 * The four terminal rows.
 *
 * Row 1 is the only one that varies, and it varies on the one fact that decides
 * whether the tool can do the whole job: whether it may create the bucket.
 */
export function terminalChecklist(providerId: S3ProviderId, bucket: string): ChecklistItem[] {
  const console_ = consoleFor(providerId)
  const create: ChecklistItem =
    providerId === 'filebase'
      ? {
          id: 'create',
          text: 'Create the bucket in the console first, named',
          copy: bucket,
          detail: 'Buckets made over the S3 API are IPFS. Choose the S3 type.',
          open: { label: 'Buckets', url: console_.buckets ?? '' },
        }
      : providerId === 'r2'
        ? {
            id: 'create',
            text: 'Create the bucket in the dashboard, named',
            copy: bucket,
            detail: 'Or run the command with an Admin Read & Write token.',
            open: { label: 'R2', url: console_.buckets ?? '' },
          }
        : {
            id: 'create',
            text: 'Nothing to create — the command makes the bucket.',
          }

  return [
    create,
    {
      id: 'keys',
      text: 'Copy your access key and secret.',
      ...(console_.keys ? { open: { label: 'Keys', url: console_.keys } } : {}),
      detail: 'The command asks for them; they never go in your shell history.',
    },
    {
      id: 'run',
      // Points down, because the command is a card below rather than anything
      // on this row — and carries a second line like every other row here, the
      // one fact nothing else on screen says: the command already names the
      // bucket this wizard generated, so it is copied rather than typed.
      text: 'Run the command below.',
      detail: 'Already filled in with your bucket name.',
    },
    {
      id: 'link',
      text: 'Open the link it prints.',
      detail: 'It connects this device — you can skip the rest of this wizard.',
    },
  ]
}

/**
 * The command, with only the flags the wizard actually knows the answers to.
 *
 * Endpoint and region come from the preset for every named provider, so passing
 * them would only be repeating what the tool already has. `Other` is the case
 * where the user typed them, and there the tool cannot guess.
 */
export function terminalCommand(providerId: S3ProviderId, bucket: string, draft?: S3FormValues) {
  const parts = ['npx @txnlab/zs-sync-setup', `--provider ${providerId}`, `--bucket ${bucket}`]
  if (providerId === 'other' && draft) {
    if (draft.endpoint.trim()) parts.push(`--endpoint ${draft.endpoint.trim()}`)
    if (draft.region.trim()) parts.push(`--region ${draft.region.trim()}`)
  }
  return parts.join(' ')
}

/** What the command does, said in the order the user will see it happen. */
export function terminalSummary(providerId: S3ProviderId): string {
  if (providerId === 'filebase') {
    return 'Checks the bucket, applies the CORS rule, runs the four checks, and prints a link that connects this device. Keys still come from the console.'
  }
  if (providerId === 'r2') {
    return 'Applies the CORS rule, runs the four checks, and prints a link that connects this device. Keys still come from the dashboard.'
  }
  return 'Creates the bucket, applies the CORS rule, runs the four checks, and prints a link that connects this device. Keys still come from your provider.'
}
