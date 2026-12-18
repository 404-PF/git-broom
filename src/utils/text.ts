// Matches C0 controls, DEL, and C1 controls: the characters that can inject terminal escape sequences.
export const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f]/g;

export function pluralize(count: number, singular: string, plural = singular + 's'): string {
  return count === 1 ? singular : plural
}

export function escapeControlChars(text: string): string {
  return text.replace(
    CONTROL_CHAR_PATTERN,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
