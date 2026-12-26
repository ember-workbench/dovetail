import { ByTestId, Harness, testId } from '@harnessed-ts/core'
import type { Query } from '@harnessed-ts/core'
import { DovetailHarness } from '../../dovetail-harness'

const textOf = async (query: Query): Promise<string | null> =>
  (await query.isAbsent()) ? null : (await query.text()).trim()

/**
 * `<Dovetail::RecordLock>`: who edits a record. `state()` is `free`, `mine` (the local user has
 * the lock) or `theirs`.
 */
@Harness({ host: testId('dovetail-record-lock') })
export class RecordLockHarness extends DovetailHarness {
  @ByTestId('dovetail-lock-text') private accessor mainText!: Query
  @ByTestId('dovetail-lock-lost') private accessor lostText!: Query
  @ByTestId('dovetail-lock-error') private accessor errorText!: Query
  @ByTestId('dovetail-lock-edit') private accessor editButton!: Query
  @ByTestId('dovetail-lock-done') private accessor doneButton!: Query
  @ByTestId('dovetail-lock-take-over') private accessor takeOverButton!: Query

  /** Who edits the record, as "Ben edits this record." */
  async message(): Promise<string> {
    return (await this.mainText.text()).trim()
  }

  /**
   * True while a request to the server is in work. The buttons are disabled then, so wait for
   * false before a click that follows another click.
   */
  async isPending(): Promise<boolean> {
    return (await this.self.attribute('data-pending')) === 'true'
  }

  /** The news that another user took the lock, or null. */
  async lost(): Promise<string | null> {
    return textOf(this.lostText)
  }

  /** The text of a request that failed, or null. */
  async error(): Promise<string | null> {
    return textOf(this.errorText)
  }

  /** The button that the lock shows now: `edit`, `done`, `take-over`, or null for none. */
  async action(): Promise<'edit' | 'done' | 'take-over' | null> {
    if (!(await this.editButton.isAbsent())) return 'edit'
    if (!(await this.doneButton.isAbsent())) return 'done'
    if (!(await this.takeOverButton.isAbsent())) return 'take-over'
    return null
  }

  /** Presses "Edit": takes the lock. */
  async edit(): Promise<void> {
    await this.editButton.click()
  }

  /** Presses "Done": gives the lock back. */
  async done(): Promise<void> {
    await this.doneButton.click()
  }

  /** Presses "Take over". */
  async takeOver(): Promise<void> {
    await this.takeOverButton.click()
  }
}

/**
 * `<Dovetail::FieldPresence>`: the other users in a form field. `state()` is `empty` or
 * `present`.
 */
@Harness({ host: testId('dovetail-field-presence') })
export class FieldPresenceHarness extends DovetailHarness {
  @ByTestId('dovetail-field-person') private accessor people!: Query
  @ByTestId('dovetail-field-presence-label') private accessor labelText!: Query

  /** The name of the field. */
  async field(): Promise<string | null> {
    return this.self.attribute('data-field')
  }

  /** The names of the users in the field. */
  async names(): Promise<string[]> {
    return (await this.people.texts()).map(text => text.trim())
  }

  /** The text for a screen reader, as "In this field: Ben". Empty when no user is there. */
  async label(): Promise<string> {
    return (await this.labelText.text()).trim()
  }
}

/**
 * An element with the `presenceField` modifier: a form field that tells the room when the local
 * user is in it.
 */
@Harness({ host: testId('dovetail-presence-field') })
export class PresenceFieldHarness extends DovetailHarness {
  /** The name of the field. */
  async field(): Promise<string | null> {
    return this.self.attribute('data-test-dovetail-presence-field')
  }

  /** Puts the focus in the field. */
  async focus(): Promise<void> {
    await this.self.focus()
  }

  /** Takes the focus out of the field. */
  async blur(): Promise<void> {
    await this.self.blur()
  }
}
