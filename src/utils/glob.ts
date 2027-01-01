function matchGlob(value: string, pattern: string, singleCharWildcard: boolean): boolean {
  let valueIndex = 0
  let patternIndex = 0
  let starIndex = -1
  let starMatchIndex = 0

  while (valueIndex < value.length) {
    const patternCharacter = pattern[patternIndex]
    if ((singleCharWildcard && patternCharacter === '?') || patternCharacter === value[valueIndex]) {
      valueIndex++
      patternIndex++
    } else if (patternCharacter === '*') {
      starIndex = patternIndex++
      starMatchIndex = valueIndex
    } else if (starIndex !== -1) {
      patternIndex = starIndex + 1
      starMatchIndex += 1
      valueIndex = starMatchIndex
    } else {
      return false
    }
  }

  while (pattern[patternIndex] === '*') patternIndex++
  return patternIndex === pattern.length
}

export function matchesGlob(value: string, pattern: string): boolean {
  return matchGlob(value, pattern, false)
}

export function matchesGlobWithQuestionMark(value: string, pattern: string): boolean {
  return matchGlob(value, pattern, true)
}
