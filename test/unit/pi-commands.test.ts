import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseSkillCommand,
  toAvailableCommandsFromPiGetCommands,
  toSkillCommandName
} from '../../src/acp/pi-commands.js'

test('toAvailableCommandsFromPiGetCommands: hides extension commands by default and filters skill commands', () => {
  const data = {
    commands: [
      { name: 'x', description: 'X', source: 'extension' },
      { name: 'skill:foo', description: 'Foo', source: 'skill', location: 'user' },
      { name: 'y', source: 'prompt', location: 'project' }
    ]
  }

  // pi doesn't report which commands take arguments, so every command advertises the hint;
  // without it Zed sends the command before the user can type any.
  const argsHint = { hint: 'optional arguments' }

  const all = toAvailableCommandsFromPiGetCommands(data, { enableSkillCommands: true }).commands
  assert.deepEqual(all, [
    { name: '$foo', description: 'Foo', input: argsHint },
    { name: 'y', description: '(prompt:project)', input: argsHint }
  ])

  const includeExt = toAvailableCommandsFromPiGetCommands(data, {
    enableSkillCommands: true,
    includeExtensionCommands: true
  }).commands
  assert.deepEqual(includeExt, [
    { name: 'x', description: 'X', input: argsHint },
    { name: '$foo', description: 'Foo', input: argsHint },
    { name: 'y', description: '(prompt:project)', input: argsHint }
  ])

  const noSkills = toAvailableCommandsFromPiGetCommands(data, { enableSkillCommands: false }).commands
  assert.deepEqual(noSkills, [{ name: 'y', description: '(prompt:project)', input: argsHint }])
})

test('toSkillCommandName: only skill commands get the $ sigil', () => {
  assert.equal(toSkillCommandName('skill:code-review'), '$code-review')
  assert.equal(toSkillCommandName('skill:'), '$')
  assert.equal(toSkillCommandName('compact'), 'compact')
  assert.equal(toSkillCommandName('prompt:foo'), 'prompt:foo')
})

test('parseSkillCommand: accepts $skill and /$skill, keeps the remaining text', () => {
  assert.deepEqual(parseSkillCommand('$code-review'), { skill: 'code-review', rest: '' })
  assert.deepEqual(parseSkillCommand('$code-review focus on auth'), {
    skill: 'code-review',
    rest: 'focus on auth'
  })
  assert.deepEqual(parseSkillCommand('/$code-review focus on auth'), {
    skill: 'code-review',
    rest: 'focus on auth'
  })
  assert.deepEqual(parseSkillCommand('  $code-review\nsecond line  '), {
    skill: 'code-review',
    rest: 'second line'
  })
})

test('parseSkillCommand: leaves ordinary prompts and slash commands alone', () => {
  assert.equal(parseSkillCommand('/compact'), null)
  assert.equal(parseSkillCommand('/skill:foo'), null)
  assert.equal(parseSkillCommand('explain $PATH'), null)
  assert.equal(parseSkillCommand('hello'), null)
  assert.equal(parseSkillCommand('$'), null)
})
