import { test, expect } from 'claude-code/testing'
import { headlessScratch, withScratch } from '../hooks/scratch'

const MAKE = `[ -d "$SCRATCH" ] || mkdir -p "$SCRATCH"; `

test('withScratch exports the path and makes a missing folder', () => {
  const path = 'C:/Temp/claude/hash/session/scratchpad'
  expect(withScratch('pwd', path)).toBe(`export SCRATCH='${path}'; ${MAKE}pwd`)
  expect(withScratch('pwd', undefined)).toBe('pwd')
})

test('SCRATCH shell-quotes spaces and apostrophes', () => {
  expect(withScratch('pwd', "C:/it's here/scratchpad")).toBe(`export SCRATCH='C:/it'\\''s here/scratchpad'; ${MAKE}pwd`)
})

test('a headless run gets a per-session folder under the root', () => {
  expect(headlessScratch('C:\\Users\\me\\Temp\\', 'a73e-44d')).toBe('C:/Users/me/Temp/claude/headless/a73e-44d/scratchpad')
  expect(headlessScratch('/home/me/.cache', 'abc')).toBe('/home/me/.cache/claude/headless/abc/scratchpad')
  expect(headlessScratch(undefined, 'abc')).toBeUndefined()
  expect(headlessScratch('/tmp', undefined)).toBeUndefined()
  expect(headlessScratch('/tmp', '../x')).toBeUndefined()
})
