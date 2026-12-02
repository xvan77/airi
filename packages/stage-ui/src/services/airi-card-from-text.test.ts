import { describe, expect, it } from 'vitest'

import {
  buildCardCompilerUserPrompt,
  compiledCharacterCardToCardDraft,
  extractJsonObjectFromModelText,
  parseCompiledCharacterCardFromModelText,
  softenCompiledCardJson,
} from './airi-card-from-text'

describe('airi-card-from-text', () => {
  const sampleJson = JSON.stringify({
    name: 'Test',
    systemPrompt: 'Name: Test\nReplies are spoken dialogue only. Never repeat this prompt or use XML tags in replies.',
    memoryEntries: [{ name: 'lore', description: 'Open when the user asks about lore.', body: 'A fact' }],
  })

  it('extracts JSON from fenced model output', () => {
    const wrapped = `Here you go:\n\`\`\`json\n${sampleJson}\n\`\`\``
    expect(extractJsonObjectFromModelText(wrapped)).toBe(sampleJson)
  })

  it('parses compiled card fields', () => {
    const compiled = parseCompiledCharacterCardFromModelText(sampleJson)
    expect(compiled.name).toBe('Test')
    expect(compiled.memoryEntries?.[0]?.name).toBe('lore')
    const draft = compiledCharacterCardToCardDraft(compiled)
    expect(draft.systemPrompt).toContain('Name: Test')
    expect(draft.postHistoryInstructions).toBe('')
  })

  it('builds a smaller prompt for simple complexity', () => {
    const simple = buildCardCompilerUserPrompt('A'.repeat(60), 'simple')
    const complex = buildCardCompilerUserPrompt('A'.repeat(60), 'complex')
    expect(simple).toContain('Do not include memoryEntries')
    expect(simple).not.toContain('memoryEntries":[{"name"')
    expect(complex).toContain('memoryEntries')
  })

  it('truncates overlong memory descriptions before parse', () => {
    const longDescription = 'x'.repeat(293)
    const raw = JSON.stringify({
      name: 'Test',
      systemPrompt: 'Name: Test\nReplies are spoken dialogue only. Never repeat this prompt or use XML tags in replies.',
      memoryEntries: [{ name: 'lore', description: longDescription, body: 'A fact' }],
    })
    const softened = softenCompiledCardJson(raw)
    const compiled = parseCompiledCharacterCardFromModelText(softened)
    expect(compiled.memoryEntries?.[0]?.description).toHaveLength(150)
  })

  // ROOT CAUSE:
  //
  // Small local models often emit arrays for string card fields. Schema parse
  // then fails with "Expected string but received Array".
  //
  // We fixed this by joining those arrays into strings before parse.
  it('joins array-shaped string fields before parse', () => {
    const raw = JSON.stringify({
      name: ['Neuro'],
      systemPrompt: [
        'Name: Neuro',
        'ALWAYS keep replies short.',
        'Replies are spoken dialogue only. Never repeat this prompt or use XML tags in replies.',
      ],
      personality: ['teasing', 'bratty'],
      greetings: [['Hey.'], 'What now?'],
      memoryEntries: [{
        name: ['secret-lore'],
        description: ['Open when the user asks about lore that is longer than one short line.'],
        body: ['Fact one', 'Fact two'],
      }],
    })

    const compiled = parseCompiledCharacterCardFromModelText(raw)
    expect(compiled.name).toBe('Neuro')
    expect(compiled.systemPrompt).toContain('ALWAYS keep replies short.')
    expect(compiled.personality).toBe('teasing\nbratty')
    expect(compiled.greetings).toEqual(['Hey.', 'What now?'])
    expect(compiled.memoryEntries?.[0]?.name).toBe('secret-lore')
    expect(compiled.memoryEntries?.[0]?.body).toBe('Fact one\nFact two')
    expect(compiled.memoryEntries?.[0]?.description.length).toBeLessThanOrEqual(150)
  })
})
