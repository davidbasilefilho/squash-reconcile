/**
 * Renders untrusted text as a Markdown inline code span that cannot introduce a new line or break
 * out of its span with backticks. An invisible character shows as its code, so a name that only
 * looks like another cannot pass for it.
 */
export const inlineCode = (value: string): string => {
  const clean = value
    .replace(/[\r\n\t\p{Cc}]+/gu, " ")
    .replace(/\p{Cf}/gu, (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`)
  const longest = Math.max(0, ...(clean.match(/`+/g) ?? []).map((run) => run.length))
  const fence = "`".repeat(longest + 1)
  const pad = clean.startsWith("`") || clean.endsWith("`") ? " " : ""
  return `${fence}${pad}${clean}${pad}${fence}`
}
