// Task 2: prompt templates.
import test from 'node:test'
import assert from 'node:assert/strict'
import { render } from '../bin/template.mjs'

test('dotted lookup', () => assert.equal(render('#{{issue.number}}', { issue: { number: 7 } }).text, '#7'))
test('tail keeps the last lines', () => assert.equal(render('{{out | tail 2}}', { out: 'a\nb\nc' }).text, 'b\nc'))
test('head keeps the first lines', () => assert.equal(render('{{ out | head 1 }}', { out: 'a\nb\nc' }).text, 'a'))
test('missing path renders empty and is listed', () => {
  const r = render('x{{nope.x}}y', {})
  assert.equal(r.text, 'xy')
  assert.deepEqual(r.missing, ['nope.x'])
})
test('arrays join by newline', () => assert.equal(render('{{l}}', { l: ['a', 'b'] }).text, 'a\nb'))
test('single braces stay literal', () => assert.equal(render('{ x }', {}).text, '{ x }'))
test('zero is not missing', () => assert.equal(render('{{n}}', { n: 0 }).text, '0'))
