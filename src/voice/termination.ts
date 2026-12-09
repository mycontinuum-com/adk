import type { JobContext, VoiceDeps } from './livekit-types'
import type { CallTerminationConfig, VoiceEvent } from './types'

import { liveKitRooms } from './livekit-rooms'

interface TerminateLiveKitCallOptions {
  config: false | CallTerminationConfig | undefined
  deps: Pick<VoiceDeps, 'livekitServer'>
  ctx: Pick<JobContext, 'shutdown'> & { room: Pick<JobContext['room'], 'name'> }
  participantIdentity?: string
  onVoiceEvent?: (event: VoiceEvent) => void
}

/**
 * Shuts down the LiveKit job and then deletes the room or removes the caller, as `config` selects.
 * Does nothing when `config` is `false`. Reports failures through `onVoiceEvent` instead of
 * throwing; a room that is already gone is not a failure.
 */
export async function terminateLiveKitCall(opts: TerminateLiveKitCallOptions): Promise<void> {
  const rooms = liveKitRooms(opts.config, opts.deps)
  if (!rooms) return

  try {
    opts.ctx.shutdown?.('Session ended')
  } catch (error) {
    opts.onVoiceEvent?.({ type: 'voice_error', error })
  }

  const roomName = opts.ctx.room.name
  if (!roomName) {
    opts.onVoiceEvent?.({
      type: 'voice_error',
      error: new Error('Cannot terminate LiveKit call: room name is unavailable.'),
    })
    return
  }

  if (rooms.strategy === 'removeParticipant' && !opts.participantIdentity) {
    opts.onVoiceEvent?.({
      type: 'voice_error',
      error: new Error('Cannot remove LiveKit participant: participant identity is unavailable.'),
    })
    return
  }

  try {
    if (rooms.strategy === 'removeParticipant') {
      await rooms.removeParticipant(roomName, opts.participantIdentity!)
    } else {
      await rooms.deleteRoom(roomName)
    }
  } catch (error) {
    opts.onVoiceEvent?.({ type: 'voice_error', error })
  }
}
