import { modifier } from 'ember-modifier'
import type { PresenceSource } from '../live.ts'

/**
 * Tells the room that the local user is in a form field, while the focus is in the element:
 *
 *     <input {{presenceField this.presence "title"}} />
 *
 * `<Dovetail::FieldPresence @presence={{this.presence}} @field="title" />` of the other users
 * then shows the user. The field of a user is the `field` of the presence state. The element
 * gets the attribute `data-test-dovetail-presence-field`, for `PresenceFieldHarness`.
 */
const presenceField = modifier<{
  Element: HTMLElement
  Args: { Positional: [presence: PresenceSource, field: string] }
}>((element, [presence, field]) => {
  const enter = () => presence.set?.({ field })
  const leave = () => presence.set?.({ field: null })
  element.setAttribute('data-test-dovetail-presence-field', field)
  element.addEventListener('focusin', enter)
  element.addEventListener('focusout', leave)
  if (element.matches(':focus-within')) enter()
  return () => {
    element.removeEventListener('focusin', enter)
    element.removeEventListener('focusout', leave)
    if (element.matches(':focus-within')) leave()
  }
})

export default presenceField
