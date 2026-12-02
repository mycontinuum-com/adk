import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildContext } from '../context'
import { createTestSession, testAgent } from '../testing/context'
import { OpenAIAdapter } from './openai'

const LETTER_TEXT = 'SYNTHETIC-LETTER-TEXT-7f3a'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('OpenAI client logging', () => {
  it('logs no stream payload when an event cannot be parsed', async () => {
    const lines: string[] = []
    for (const level of ['error', 'warn', 'info', 'log', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '))
      })
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(`data: {"type":"response.output_text.delta","delta":"${LETTER_TEXT}\n\n`, {
            headers: { 'content-type': 'text/event-stream' },
          }),
      ),
    )
    const adapter = new OpenAIAdapter([
      { type: 'openai', apiKey: 'synthetic', baseUrl: 'https://synthetic.invalid/v1' },
    ])
    const stream = adapter.step(
      buildContext(createTestSession('Synthetic input'), testAgent(), 'synthetic'),
      { provider: 'openai', name: 'synthetic' },
    )
    await expect(
      (async () => {
        let event = await stream.next()
        while (!event.done) event = await stream.next()
      })(),
    ).rejects.toThrow()
    expect(lines.some((line) => line.includes('Could not parse message into JSON'))).toBe(true)
    expect(lines.join('\n')).not.toContain(LETTER_TEXT)
  })
})
