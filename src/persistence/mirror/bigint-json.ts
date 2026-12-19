// BigInt-safe JSON for record serialisation.
//
// `MessageRecord.model.operatorId` is a uint64 operator id carried as a
// `bigint`, and `JSON.stringify` throws outright on one:
//
//     TypeError: Do not know how to serialize a BigInt
//
// So every path that stringifies a record — sealing an envelope, fingerprinting
// for change detection — has to go through these. A single owner, because the
// failure mode is a plain `JSON.stringify` that looks completely ordinary and
// blows up only on the messages that happen to carry model attribution. That
// is a narrow enough slice of any archive to survive a whole test suite whose
// fixtures never set the field.
//
// Coercion is not an option: above 2^53 a uint64 operator id does not survive
// a round-trip through a JS number, so it is tagged and revived instead. The
// tag is namespaced to avoid colliding with any real string field.
//
// (`persistence/history-backup.ts` carries its own copy of this trick for the
// backup envelope. It predates this module and is deliberately left alone —
// it is shipped and stable — but the two must agree if either changes.)

export function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? { $bigint: value.toString() } : value
}

function isBigintTag(value: unknown): value is { $bigint: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    '$bigint' in value &&
    typeof (value as { $bigint: unknown }).$bigint === 'string'
  )
}

export function bigintReviver(_key: string, value: unknown): unknown {
  return isBigintTag(value) ? BigInt(value.$bigint) : value
}

/** `JSON.stringify` that survives a uint64 operator id. */
export function stringifyWithBigint(value: unknown): string {
  return JSON.stringify(value, bigintReplacer)
}

/** `JSON.parse` that restores tagged bigints. */
export function parseWithBigint(text: string): unknown {
  return JSON.parse(text, bigintReviver)
}
