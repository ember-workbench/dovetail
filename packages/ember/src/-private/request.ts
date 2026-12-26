// The HTTP requests of the live objects: each one sends an action to its endpoint of the server.
import type { Resource } from '@dovetail-ts/protocol'

/** The part of the options that each live object with an endpoint has. */
export interface RequestOptions {
  /** Sends the HTTP requests. The default is the global `fetch`. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>
  /** The token of the user. It goes in `Authorization: Bearer <token>`. */
  getToken?: () => string | undefined | Promise<string | undefined>
}

/** The body of an answer of the server. */
export interface Answer {
  data?: Resource | null
  included?: Resource[]
  errors?: { title?: string }[]
}

/** Sends `body` as JSON to `url`, with the token of the user when there is one. */
export async function post(
  url: string,
  options: RequestOptions,
  body: object,
  init: RequestInit = {},
): Promise<Response> {
  const token = await options.getToken?.()
  const fetch = options.fetch ?? globalThis.fetch.bind(globalThis)
  return fetch(url, {
    method: 'POST',
    ...init,
    headers: {
      accept: 'application/vnd.api+json',
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
}

const refusal = (answer: Answer | null, status: number): string =>
  answer?.errors?.[0]?.title || `The server answered ${status}.`

/** Sends an action and gives the answer. An answer that is not 200 is an error with its title. */
export async function postAction(
  url: string,
  options: RequestOptions,
  action: object,
): Promise<Answer | null> {
  const response = await post(url, options, action)
  const answer = (await response.json().catch(() => null)) as Answer | null
  if (response.status !== 200) throw new Error(refusal(answer, response.status))
  return answer
}

/** The message of a value that a request threw. */
export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)
