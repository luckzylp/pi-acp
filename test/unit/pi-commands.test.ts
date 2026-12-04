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

  const all = toAvailableCommandsFromPiGetCommands(data, { enableSkillCommands: true }).commands
  assert.deepEqual(all, [
    { name: '$foo', description: 'Foo' },
    { name: 'y', description: '(prompt:project)' }
  ])

  const includeExt = toAvailableCommandsFromPiGetCommands(data, {
    enableSkillCommands: true,
    includeExtensionCommands: true
  }).commands
  assert.deepEqual(includeExt, [
    { name: 'x', description: 'X' },
    { name: '$foo', description: 'Foo' },
    { name: 'y', description: '(prompt:project)' }
  ])

  const noSkills = toAvailableCommandsFromPiGetCommands(data, { enableSkillCommands: false }).commands
  assert.deepEqual(noSkills, [{ name: 'y', description: '(prompt:project)' }])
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
