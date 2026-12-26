import { ByTestId, Harness, testId } from '@harnessed-ts/core'
import type { Query } from '@harnessed-ts/core'
import { DovetailHarness } from '../../dovetail-harness'

const textOf = async (query: Query): Promise<string | null> =>
  (await query.isAbsent()) ? null : (await query.text()).trim()

/**
 * `<Dovetail::AiResponse>`: one streamed AI response. `state()` is the state of the response:
 * `streaming`, `done`, `failed` or `cancelled`.
 */
@Harness({ host: testId('dovetail-ai-response') })
export class AiResponseHarness extends DovetailHarness {
  @ByTestId('dovetail-ai-text') private accessor textBlock!: Query
  @ByTestId('dovetail-ai-streaming') private accessor streamingText!: Query
  @ByTestId('dovetail-ai-stop') private accessor stopButton!: Query
  @ByTestId('dovetail-ai-note') private accessor noteText!: Query
  @ByTestId('dovetail-ai-error') private accessor errorText!: Query
  @ByTestId('dovetail-ai-status') private accessor statusRegion!: Query

  /** The text of the response until now, with its line breaks. */
  async content(): Promise<string> {
    return this.textBlock.text()
  }

  /** The name of the response for a screen reader, as "AI response". */
  async label(): Promise<string | null> {
    return this.self.attribute('aria-label')
  }

  /** True while the model writes: the response says "Writing…" and is `aria-busy`. */
  async isStreaming(): Promise<boolean> {
    return !(await this.streamingText.isAbsent())
  }

  /** True when the response is `aria-busy`, so a screen reader waits for the end. */
  async isBusy(): Promise<boolean> {
    return (await this.self.attribute('aria-busy')) === 'true'
  }

  /** The note of the end, as "Stopped". Null when the response has none. */
  async note(): Promise<string | null> {
    return textOf(this.noteText)
  }

  /** The error of a failed response. Null when the response has none. */
  async error(): Promise<string | null> {
    return textOf(this.errorText)
  }

  /** The text of the hidden live region, as "The response is complete". */
  async announcement(): Promise<string> {
    return (await this.statusRegion.text()).trim()
  }

  /** True when the response has a Stop button. */
  async canStop(): Promise<boolean> {
    return !(await this.stopButton.isAbsent())
  }

  /** Clicks the Stop button. */
  async stop(): Promise<void> {
    await this.stopButton.click()
  }
}
