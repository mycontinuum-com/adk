import type { ClientOptions } from 'openai'

type SdkLogger = NonNullable<ClientOptions['logger']>

const keepMessage =
  (write: (message: string) => void) =>
  (...args: unknown[]): void => {
    const [message] = args
    write(typeof message === 'string' ? message : 'OpenAI client log')
  }

/**
 * The logger for an OpenAI client. The SDK logs a stream event it cannot parse together with the
 * event's text and the raw chunk, which hold model output and so the letter. This keeps each log's
 * message and drops everything after it.
 */
export const payloadFreeLogger: SdkLogger = {
  error: keepMessage((m) => console.error(m)),
  warn: keepMessage((m) => console.warn(m)),
  info: keepMessage((m) => console.info(m)),
  debug: keepMessage((m) => console.debug(m)),
}
