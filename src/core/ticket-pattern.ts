const MAX_QUANTIFIER_BOUND = 100

// Escapes that span several characters (without the `u` flag): \xNN, \uNNNN, \cX and octal \0NN.
const multiCharacterEscape = /^\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|c[A-Za-z]|0[0-7]*)/

type TicketPatternToken =
  | {
      type: 'atom'
      kind: 'literal' | 'escape' | 'class' | 'dot'
      broad: boolean
      text: string
      // Null when the atom may match non-ASCII text or its ASCII matches cannot be enumerated.
      ascii: Set<string> | null
    }
  | { type: 'hyphen'; escaped: boolean }
  | {
      type: 'quantifier'
      kind: 'star' | 'plus' | 'optional' | 'exact' | 'braced'
      min: number
      max: number | null
    }

// Returns true when a class item list could match '-' (literal or inside a range).
function itemsMayMatchHyphen(items: string[]): boolean {
  for (let i = 0; i < items.length; ) {
    const atom = items[i]
    if (items[i + 1] === '-' && i + 2 < items.length) {
      const high = items[i + 2]
      if (atom.length !== 1 || high.length !== 1) return true
      if (atom <= '-' && '-' <= high) return true
      i += 3
      continue
    }
    if (atom === '-') return true
    i++
  }
  return false
}

// Reads the character class opening at `start` in one linear pass. A class is broad when it
// may match '-', contains an escape other than \d, or contains a negated '[^' item.
function readCharacterClass(value: string, start: number): { end: number; broad: boolean } | null {
  let broad = value[start + 1] === '^'
  const items: string[] = []
  for (let index = start + 1; index < value.length; index++) {
    const character = value[index]
    if (character === ']') return { end: index, broad: broad || itemsMayMatchHyphen(items) }
    if (character === '\\') {
      const escape = value.slice(index, index + 2)
      if (escape.length < 2) return null
      if (escape !== '\\d') broad = true
      items.push(escape)
      index++
      continue
    }
    // A '[' inside a class is literal (the first ']' closes it), but a negated nested class is broad.
    if (character === '[' && value[index + 1] === '^') broad = true
    items.push(character)
  }
  return null
}

// `{n}` yields max = n, `{n,}` yields null (unbounded), `{n,m}` yields m.
function parseBraceMax(bounds: RegExpExecArray): number | null {
  if (bounds[2] === undefined) return Number(bounds[1])
  if (bounds[2] === '') return null
  return Number(bounds[2])
}

function atomToken(kind: AtomToken['kind'], broad: boolean, text: string): AtomToken {
  return { type: 'atom', kind, broad, text, ascii: asciiCharacterSet({ kind, text }) }
}

// Reads the escape starting at `index`. `nextIndex` is the last character it consumed.
function readEscapeToken(
  value: string,
  index: number,
): { token: TicketPatternToken; nextIndex: number } | null {
  const escape = value[index + 1]
  if (escape === undefined) return null
  if (escape === '-') return { token: { type: 'hyphen', escaped: true }, nextIndex: index + 1 }
  const text = multiCharacterEscape.exec(value.slice(index))?.[0] ?? `\\${escape}`
  return {
    token: atomToken('escape', escape !== 'd', text),
    nextIndex: index + text.length - 1,
  }
}

// Reads the `{n}`, `{n,}` or `{n,m}` quantifier starting at `index`. `nextIndex` is the closing brace.
function readBracedQuantifier(
  value: string,
  index: number,
): { token: TicketPatternToken; nextIndex: number } | null {
  const end = value.indexOf('}', index + 1)
  const bounds = end === -1 ? null : /^(\d+)(?:,(\d*))?$/.exec(value.slice(index + 1, end))
  if (!bounds || [bounds[1], bounds[2]].some((bound) => Number(bound) > MAX_QUANTIFIER_BOUND)) {
    return null
  }
  const isFixedWidth =
    bounds[2] === undefined || (bounds[2] !== '' && Number(bounds[1]) === Number(bounds[2]))
  return {
    token: {
      type: 'quantifier',
      kind: isFixedWidth ? 'exact' : 'braced',
      min: Number(bounds[1]),
      max: parseBraceMax(bounds),
    },
    nextIndex: end,
  }
}

// Splits a ticket pattern into atoms, hyphens and quantifiers. Returns null for any
// syntax outside the supported subset.
function tokenizeTicketPattern(value: string): TicketPatternToken[] | null {
  const tokens: TicketPatternToken[] = []
  for (let index = 0; index < value.length; index++) {
    const character = value[index]
    if (character === '\\') {
      const escape = readEscapeToken(value, index)
      if (!escape) return null
      tokens.push(escape.token)
      index = escape.nextIndex
    } else if (character === '[') {
      const characterClass = readCharacterClass(value, index)
      if (!characterClass) return null
      tokens.push(
        atomToken('class', characterClass.broad, value.slice(index, characterClass.end + 1)),
      )
      index = characterClass.end
    } else if (character === '^' || character === '$') {
      // Anchors are zero-width, so they must not act as separators between quantifiers.
      continue
    } else if (character === '.') {
      tokens.push(atomToken('dot', true, '.'))
    } else if (character === '-') {
      tokens.push({ type: 'hyphen', escaped: false })
    } else if (character === '*' || character === '+' || character === '?') {
      tokens.push({
        type: 'quantifier',
        kind: character === '*' ? 'star' : character === '+' ? 'plus' : 'optional',
        min: character === '+' ? 1 : 0,
        max: character === '?' ? 1 : null,
      })
    } else if (character === '{') {
      const quantifier = readBracedQuantifier(value, index)
      if (!quantifier) return null
      tokens.push(quantifier.token)
      index = quantifier.nextIndex
    } else {
      tokens.push(atomToken('literal', false, character))
    }
  }
  return tokens
}

type AtomToken = Extract<TicketPatternToken, { type: 'atom' }>
type HyphenToken = Extract<TicketPatternToken, { type: 'hyphen' }>
type QuantifierToken = Extract<TicketPatternToken, { type: 'quantifier' }>

interface AmbiguityScanState {
  // Variable-quantified atoms that a later variable quantifier can still overlap with without a
  // separator in between. Nullable quantifiers keep earlier entries reachable (`a*b*a*`).
  reachableAtoms: Array<{ atom: AtomToken | null; unbounded: boolean }>
  // ASCII literal characters seen since the last variable quantifier that no atom matches.
  separatorCharacters: Set<string>
  // The character contributed by the most recent atom or hyphen, cleared once a quantifier uses it.
  lastSeparatorCharacter: string | null
  previousAtomIsHyphen: boolean
  lastAtom: AtomToken | null
  atomBeforeVariable: AtomToken | null
}

// A `?` directly after another quantifier (`a*?`, `b{2}?`) only makes that quantifier lazy.
function isLazyModifier(tokens: TicketPatternToken[], index: number): boolean {
  const token = tokens[index]
  return (
    token.type === 'quantifier' &&
    token.kind === 'optional' &&
    tokens[index - 1]?.type === 'quantifier'
  )
}

function hasAmbiguousUnboundedQuantifiers(tokens: TicketPatternToken[]): boolean {
  const state: AmbiguityScanState = {
    reachableAtoms: [],
    separatorCharacters: new Set(),
    lastSeparatorCharacter: null,
    previousAtomIsHyphen: false,
    lastAtom: null,
    atomBeforeVariable: null,
  }

  for (const [index, token] of tokens.entries()) {
    if (isLazyModifier(tokens, index)) continue
    if (token.type === 'hyphen') {
      applyHyphen(state, token)
    } else if (token.type === 'atom') {
      applyAtom(state, token)
    } else if (isVariableQuantifier(token)) {
      const unbounded = token.max === null
      const separated = hasSeparatorBeforeAtom(state)
      if (isAmbiguousVariableQuantifier(state, unbounded, separated)) return true
      applyVariableQuantifier(state, unbounded, token.min, separated)
    } else if (token.kind !== 'exact') {
      applyBoundedQuantifier(state, token.kind === 'optional' || token.kind === 'braced')
    }
  }

  return false
}

function applyHyphen(state: AmbiguityScanState, token: HyphenToken): void {
  state.lastSeparatorCharacter = token.escaped ? null : '-'
  if (!token.escaped) addSeparatorCharacter(state, '-')
  state.previousAtomIsHyphen = true
}

function applyAtom(state: AmbiguityScanState, token: AtomToken): void {
  state.previousAtomIsHyphen = false
  state.lastAtom = token
  // Removes candidates first so a literal does not invalidate itself.
  for (const character of state.separatorCharacters) {
    if (atomMayMatchCharacter(token, character)) state.separatorCharacters.delete(character)
  }
  const single = singleCharacterOf(token)
  state.lastSeparatorCharacter = single
  if (single !== null) addSeparatorCharacter(state, single)
}

// A literal only separates two unbounded quantifiers when the atom before the first one
// and every atom after it cannot consume that character.
function addSeparatorCharacter(state: AmbiguityScanState, character: string): void {
  const before = state.atomBeforeVariable
  if (before !== null && atomMayMatchCharacter(before, character)) return
  state.separatorCharacters.add(character)
}

// Conservative: atoms whose ASCII matches cannot be enumerated are assumed to match. Non-ASCII
// characters are only known to be excluded by a non-broad ASCII class or an exact literal.
function atomMayMatchCharacter(atom: AtomToken, character: string): boolean {
  if (atom.kind === 'literal') return atom.text === character
  if (!/^[\x00-\x7f]$/.test(character)) {
    return !(atom.kind === 'class' && !atom.broad && atom.ascii !== null)
  }
  return atom.ascii === null || atom.ascii.has(character)
}

// Returns the only character an atom can match, e.g. `-`, `_` or `\.`. A negated class such as
// `[^\x00-~]` has a singleton ASCII set but also matches non-ASCII text, so it is rejected.
function singleCharacterOf(atom: AtomToken): string | null {
  if (atom.kind === 'literal') return atom.text
  if (atom.kind === 'class' && atom.text.includes('[^')) return null
  return atom.ascii?.size === 1 ? [...atom.ascii][0] : null
}

// Fixed counts like `{2}` never vary.
function isVariableQuantifier(token: QuantifierToken): boolean {
  return token.kind !== 'exact' && (token.max === null || token.max > 1)
}

// Counts toward the bounded cap, including `?` and `{0,1}`, which ambiguity scanning ignores
// because they match at most one atom and cannot cause combinatorial backtracking alone.
function isCappedVariableQuantifier(token: QuantifierToken): boolean {
  return token.max !== null && token.kind !== 'exact'
}

// Two variable quantifiers only conflict when their atoms can match the same text, unless a
// separator character sits between them that the quantified atom cannot consume. At least one
// of the two must be unbounded: bounded-only pairs such as `\w{0,100}\w{0,100}` stay linear.
// A fixed `{n}` count is never variable, so it may follow a hyphen (e.g. `ABC-{2}\d+`).
function hasSeparatorBeforeAtom(state: AmbiguityScanState): boolean {
  const lastAtom = state.lastAtom
  return (
    lastAtom !== null &&
    [...state.separatorCharacters].some((character) => !atomMayMatchCharacter(lastAtom, character))
  )
}

function isAmbiguousVariableQuantifier(
  state: AmbiguityScanState,
  unbounded: boolean,
  separated: boolean,
): boolean {
  if (state.previousAtomIsHyphen) return true
  return (
    !separated &&
    state.reachableAtoms.some(
      (reachable) =>
        (unbounded || reachable.unbounded) && atomsMayOverlap(reachable.atom, state.lastAtom),
    )
  )
}

// A quantifier with a minimum of one must consume a character from its own atom, so earlier
// atoms that cannot match that character are no longer reachable past it.
function applyVariableQuantifier(
  state: AmbiguityScanState,
  unbounded: boolean,
  min: number,
  separated: boolean,
): void {
  state.separatorCharacters.clear()
  state.lastSeparatorCharacter = null
  state.previousAtomIsHyphen = false
  state.atomBeforeVariable = state.lastAtom
  if (separated) {
    state.reachableAtoms = []
  } else if (min > 0) {
    state.reachableAtoms = state.reachableAtoms.filter((reachable) =>
      atomsMayOverlap(reachable.atom, state.lastAtom),
    )
  }
  state.reachableAtoms.push({ atom: state.lastAtom, unbounded })
}

// A quantifier that may match zero times (`?`, `{0,1}`) can omit the atom before it, so that
// atom's character is no longer a guaranteed separator. Such a quantifier also clears the hyphen state.
function applyBoundedQuantifier(state: AmbiguityScanState, mayBeOmitted: boolean): void {
  state.previousAtomIsHyphen = false
  if (mayBeOmitted && state.lastSeparatorCharacter !== null) {
    state.separatorCharacters.delete(state.lastSeparatorCharacter)
  }
  state.lastSeparatorCharacter = null
}

// Conservative: atoms are only disjoint when their ASCII character sets are provably disjoint.
function atomsMayOverlap(first: AtomToken | null, second: AtomToken | null): boolean {
  if (!first || !second) return true
  if (first.broad || second.broad || first.text === second.text) return true
  if (!first.ascii || !second.ascii) return true
  for (const character of first.ascii) {
    if (second.ascii.has(character)) return true
  }
  return false
}

// Returns null when the atom may match non-ASCII text, since only ASCII is enumerated.
function asciiCharacterSet(atom: Pick<AtomToken, 'kind' | 'text'>): Set<string> | null {
  if (/[^\x00-\x7f]/.test(atom.text)) return null
  if (atom.kind === 'literal') return new Set([atom.text])
  // Multi-character escapes such as \x2d, \u002d or \055 are not single characters.
  // Zero-width \b and \B match no character, so they are treated as the empty set.
  if (atom.kind === 'escape' && !/^\\([bBdDwWsS]|[^a-zA-Z0-9])$/.test(atom.text)) return null
  let matcher: RegExp
  try {
    matcher = new RegExp(`^${atom.text}$`)
  } catch {
    return null
  }
  const characters = new Set<string>()
  for (let code = 0; code < 128; code++) {
    const character = String.fromCharCode(code)
    if (matcher.test(character)) characters.add(character)
  }
  return characters
}

// Ticket patterns are intentionally limited to a small, bounded regex subset so
// malformed repository config cannot stall a Git hook with catastrophic backtracking.
export function isSafeTicketPattern(value: string): boolean {
  if (value.length > 128 || /[()|]/.test(value) || /\\[1-9]/.test(value)) {
    return false
  }

  try {
    new RegExp(value)
  } catch {
    return false
  }

  const tokens = tokenizeTicketPattern(value)
  if (!tokens || hasAmbiguousUnboundedQuantifiers(tokens)) return false

  // Bounded variable quantifiers (`?`, `{n,m}`) over overlapping atoms backtrack combinatorially,
  // which the ambiguity scan does not bound, so they are capped.
  // A lazy `?` after another quantifier (e.g. `a*?`) does not add a variable quantifier.
  const boundedVariable = tokens.filter(
    (token, index) =>
      token.type === 'quantifier' &&
      isCappedVariableQuantifier(token) &&
      !isLazyModifier(tokens, index),
  )
  return boundedVariable.length <= 2
}
