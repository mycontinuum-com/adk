import type { VoiceDeps } from './livekit-types'
import type { CallTerminationConfig } from './types'

/**
 * The LiveKit room service a call is ended through, as `config` selects, or `false` when the
 * deployment owns ending calls. Each request treats a room or participant that is already gone as
 * done, and throws any other failure.
 */
export function liveKitRooms(
  config: false | CallTerminationConfig | undefined,
  deps: Pick<VoiceDeps, 'livekitServer'>,
):
  | false
  | {
      strategy: 'deleteRoom' | 'removeParticipant'
      deleteRoom(roomName: string): Promise<void>
      removeParticipant(roomName: string, identity: string): Promise<void>
    } {
  const termination = resolveCallTermination(config)
  if (!termination) return false
  const client = () => {
    const { RoomServiceClient } = deps.livekitServer()
    return new RoomServiceClient(
      resolveLiveKitHttpUrl(termination.livekitUrl),
      termination.apiKey ?? process.env.LIVEKIT_API_KEY ?? 'devkey',
      termination.apiSecret ?? process.env.LIVEKIT_API_SECRET ?? 'secret',
    )
  }
  return {
    strategy: termination.strategy,
    deleteRoom: (roomName) => ignoringGone(() => client().deleteRoom(roomName)),
    removeParticipant: (roomName, identity) =>
      ignoringGone(() => client().removeParticipant(roomName, identity)),
  }
}

async function ignoringGone(request: () => Promise<void>): Promise<void> {
  try {
    await request()
  } catch (error) {
    if (!isMissingRoomError(error)) throw error
  }
}

type ResolvedCallTermination = Required<Pick<CallTerminationConfig, 'strategy'>> &
  Omit<CallTerminationConfig, 'strategy'>

function resolveCallTermination(
  config: false | CallTerminationConfig | undefined,
): ResolvedCallTermination | false {
  if (config === false) return false
  return {
    ...config,
    strategy: config?.strategy ?? 'deleteRoom',
  }
}

function resolveLiveKitHttpUrl(configuredUrl?: string): string {
  const url = configuredUrl ?? process.env.LIVEKIT_URL ?? 'http://127.0.0.1:7880'
  if (url.startsWith('wss://')) return `https://${url.slice('wss://'.length)}`
  if (url.startsWith('ws://')) return `http://${url.slice('ws://'.length)}`
  return url
}

function isMissingRoomError(error: unknown): boolean {
  const status = getErrorStatus(error)
  if (status === 404) return true
  const message = error instanceof Error ? error.message : String(error)
  return /room.*(not found|does not exist)|not found.*room/i.test(message)
}

function getErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as Record<string, unknown>
  const status = record.status ?? record.statusCode ?? record.code
  if (typeof status === 'number') return status
  if (typeof status === 'string') {
    const parsed = Number(status)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}
