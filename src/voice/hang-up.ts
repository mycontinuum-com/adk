import type { JobContext, VoiceDeps } from './livekit-types'
import type { CallTerminationConfig, VoiceEvent } from './types'

import { liveKitRooms } from './livekit-rooms'

interface HangUpLiveKitCallerOptions {
  config: false | CallTerminationConfig | undefined
  deps: Pick<VoiceDeps, 'livekitServer'>
  room: Pick<JobContext['room'], 'name'>
  participantIdentity?: string
  onVoiceEvent?: (event: VoiceEvent) => void
}

/**
 * Removes the caller from the room, leaving the job and room running for the closing work. Reports
 * failures through `onVoiceEvent` instead of throwing.
 */
export async function hangUpLiveKitCaller(opts: HangUpLiveKitCallerOptions): Promise<void> {
  const rooms = liveKitRooms(opts.config, opts.deps)
  const roomName = opts.room.name
  if (!rooms || !roomName || !opts.participantIdentity) return
  try {
    await rooms.removeParticipant(roomName, opts.participantIdentity)
  } catch (error) {
    opts.onVoiceEvent?.({ type: 'voice_error', error })
  }
}
