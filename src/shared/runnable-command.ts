/**
 * The command a block's Run sends: without a leading `!` (it is already bash
 * mode) or `$ ` prompts when every line carries one.
 */
export function runnableCommand(text: string): string {
  let command = text.trim().replace(/^!\s*/u, '')
  const lines = command.split('\n')
  if (lines.every((line) => !line.trim() || /^\$\s/u.test(line))) {
    command = lines.map((line) => line.replace(/^\$\s+/u, '')).join('\n')
  }
  return command.trim()
}
