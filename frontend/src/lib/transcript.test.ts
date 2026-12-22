import { expect, test } from 'vitest'
import { activeIndex, splitMatches, toPlainText } from './transcript'

const segments = [
  { start_sec: 1, end_sec: 3, text: 'one' },
  { start_sec: 4, end_sec: 6, text: 'two' },
  { start_sec: 65, end_sec: 70, text: 'three' },
]

test.each([
  [0, -1],
  [1, 0],
  [3.5, 0],
  [4, 1],
  [999, 2],
])('activeIndex at %ss is %s', (time, index) => {
  expect(activeIndex(segments, time)).toBe(index)
})

test('splitMatches marks every match and ignores case', () => {
  expect(splitMatches('The cat, the dog', 'the')).toEqual([
    { text: 'The', hit: true },
    { text: ' cat, ', hit: false },
    { text: 'the', hit: true },
    { text: ' dog', hit: false },
  ])
})

test('splitMatches treats the query as plain text', () => {
  expect(splitMatches('cost (net)', '(net')).toEqual([
    { text: 'cost ', hit: false },
    { text: '(net', hit: true },
    { text: ')', hit: false },
  ])
  expect(splitMatches('abc', '')).toEqual([{ text: 'abc', hit: false }])
})

test('toPlainText writes one timestamped line per segment', () => {
  expect(toPlainText(segments)).toBe('[00:01] one\n[00:04] two\n[01:05] three')
})
