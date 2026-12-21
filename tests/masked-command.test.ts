import { expect, it } from 'vitest'
import { genuineRow, maskedCommand } from '../src/main/claude-chat/masked-command'

it('preserves the arguments of a multiline AWS command without starting it', () => {
  const command = [
    'aws ecs execute-command --profile production --region [secret env.REGION] \\',
    '  --cluster demo --interactive \\',
    '  --command "bundle exec rails runner -"   # paste script'
  ].join('\n')
  expect(maskedCommand(command, () => 'test-region-1')).toMatchObject({
    file: 'aws', args: ['ecs', 'execute-command', '--profile', 'production', '--region', 'test-region-1', '--cluster', 'demo', '--interactive', '--command', 'bundle exec rails runner -']
  })
})

it('rejects shell syntax, embedded values, missing values and forged occurrences', () => {
  for (const command of ['[secret KEY] arg', 'echo [secret KEY] | cat', 'echo [secret KEY]; pwd',
    'echo "prefix [secret KEY]"', 'echo [secret KEY]\nls', 'echo $(pwd) [secret KEY]', 'bash -c [secret KEY]']) {
    expect(() => maskedCommand(command, () => 'dummy-value')).toThrow()
  }
  expect(() => maskedCommand('echo [secret KEY]', () => null)).toThrow()
  const row = { kind: 'text' as const, id: 'a', text: 'echo [secret KEY] [secret KEY]' }
  expect(genuineRow(row, { ...row, text: 'echo dummy-value [secret KEY]' }, new Map([['KEY', 'dummy-value']]))).toBe(false)
})
