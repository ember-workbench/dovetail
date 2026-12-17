/**
 * The base protocol version, which each server speaks. Version 2 adds the `signal` frame, and a
 * server speaks it only when its host turns signals on (ADR 0033).
 */
export const PROTOCOL_VERSION = 1

/** The protocol versions that this package can speak, newest last. */
export const SUPPORTED_VERSIONS: readonly number[] = Object.freeze([1, 2])

/** The first version with the `signal` frame and `welcome.iceServers`. */
export const SIGNAL_VERSION = 2

/**
 * The version for a connection: the highest version in both lists, or null. The server sends
 * it in `welcome`. With null, the server sends an `unsupported-version` error and closes.
 */
export function negotiateVersion(
  clientVersions: readonly number[],
  serverVersions: readonly number[],
): number | null {
  const common = clientVersions.filter(version => serverVersions.includes(version))
  return common.length === 0 ? null : Math.max(...common)
}
