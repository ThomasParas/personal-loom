import { expect, test } from 'vitest'
import { formatBytes, formatTime, parseStartTime } from './format'

test.each([
  [0, '00:00'],
  [42.9, '00:42'],
  [605, '10:05'],
  [3725, '1:02:05'],
  [NaN, '00:00'],
  [Infinity, '00:00'],
])('formatTime(%s) is %s', (seconds, text) => {
  expect(formatTime(seconds)).toBe(text)
})

test.each([
  [512, '512 B'],
  [2048, '2 KB'],
  [5_400_000, '5.1 MB'],
  [3_221_225_472, '3 GB'],
])('formatBytes(%s) is %s', (bytes, text) => {
  expect(formatBytes(bytes)).toBe(text)
})

test.each([
  ['42', 42],
  ['12.5', 12.5],
  [null, 0],
  ['abc', 0],
  ['-5', 0],
  ['Infinity', 0],
])('parseStartTime(%s) is %s', (param, seconds) => {
  expect(parseStartTime(param)).toBe(seconds)
})
