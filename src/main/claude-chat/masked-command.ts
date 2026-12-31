import { runnableCommand } from '../../shared/runnable-command'
import type { ChatItem } from '../../shared/claude-chat'

const placeholder = /\[secret ([\w.-]+)\]/g

// Compare the entire row against the original before trusting any occurrence.
// A literal placeholder in the same row (even for a real name) fails closed.
export function genuineRow(row: ChatItem, original: ChatItem | undefined, values: Map<string, string | null>): boolean {
  if (row.kind !== 'text' || original?.kind !== 'text' || !row.text.includes('[secret ') ||
      original.text.includes('[secret ') || row.id !== original.id) return false
  return row.text.replace(placeholder, (token, name) => values.get(name) ?? token) === original.text
}

export function containsCommand(text: string, command: string): boolean {
  for (const match of text.matchAll(/^```(\w*)[^\S\n]*\n([\s\S]*?)\n```[ \t]*$/gm)) {
    if ((/^(sh|bash|zsh|shell|console|shell-session)$/i.test(match[1]) || match[2].trimStart().startsWith('!')) &&
        runnableCommand(match[2]) === command) return true
  }
  return false
}

// A deliberately small subset of shell syntax. Parse the masked text first,
// then fill whole arguments. Never feed an expanded command back to a shell.
export function maskedCommand(command: string, resolve: (name: string) => string | null) {
  const unsupported = new Error('Use a single executable with simple arguments and each masked value as a separate argument.')
  if (/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(command)) throw unsupported
  const words: string[] = []
  const secrets = new Map<string, string>()
  let source = command.trim()
  while (source) {
    if (source.startsWith('#') && !source.includes('\n') && !source.includes('[secret ')) break
    if (source.startsWith('\\\n')) {
      source = source.slice(2).replace(/^[ \t]+/, '')
      continue
    }
    const match = /^(?:(['"]?)\[secret ([\w.-]+)\]\1|'([^'\n]*)'|"([^"$`\\\n]*)"|([\w./:@%+,=-]+))(?=[ \t]|$)/u.exec(source)
    if (!match) throw unsupported
    const name = match[2]
    if (name) {
      if (!words.length) throw unsupported
      const value = secrets.get(name) ?? resolve(name)
      if (!value || value.includes('\0')) throw new Error('A masked value is unavailable or ambiguous.')
      secrets.set(name, value)
      words.push(value)
    } else {
      const word = match[3] ?? match[4] ?? match[5]
      if (word.includes('[secret ')) throw unsupported
      words.push(word)
    }
    source = source.slice(match[0].length).replace(/^[ \t]+/, '')
  }
  const [file, ...args] = words
  if (!secrets.size || !/^[\w./][\w./+-]*$/.test(file) ||
      /(?:^|\/)(?:ba|da|z|k|c|fi)?sh$|(?:^|\/)(?:cmd|powershell|pwsh)(?:\.exe)?$|\.(?:cmd|bat)$/i.test(file)) throw unsupported
  return { file, args, secrets }
}
