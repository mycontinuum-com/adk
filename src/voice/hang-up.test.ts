import { vi } from 'vitest'

import type { VoiceEvent } from './types'

import { hangUpLiveKitCaller } from './hang-up'

function fixture() {
  const deleteRoom = vi.fn<(room: string) => Promise<void>>().mockResolvedValue(undefined)
  const removeParticipant = vi
    .fn<(room: string, participant: string) => Promise<void>>()
    .mockResolvedValue(undefined)
  const shutdown = vi.fn<(reason?: string) => void>()
  const onVoiceEvent = vi.fn<(event: VoiceEvent) => void>()
  const deps = {
    livekitServer: () => ({
      RoomServiceClient: class {
        deleteRoom = deleteRoom
        removeParticipant = removeParticipant
      },
    }),
  }
  return { deps, shutdown, onVoiceEvent, deleteRoom, removeParticipant }
}

test('hangs up the caller without shutting down the job or deleting the room', async () => {
  const f = fixture()

  await hangUpLiveKitCaller({
    config: undefined,
    deps: f.deps,
    room: { name: 'call-room' },
    participantIdentity: 'caller',
    onVoiceEvent: f.onVoiceEvent,
  })

  expect(f.removeParticipant).toHaveBeenCalledWith('call-room', 'caller')
  expect(f.deleteRoom).not.toHaveBeenCalled()
  expect(f.shutdown).not.toHaveBeenCalled()
  expect(f.onVoiceEvent).not.toHaveBeenCalled()
})

test('a caller who already left is not a hang-up failure', async () => {
  const f = fixture()
  f.removeParticipant.mockRejectedValue(
    Object.assign(new Error('participant not found'), { status: 404 }),
  )

  await hangUpLiveKitCaller({
    config: undefined,
    deps: f.deps,
    room: { name: 'call-room' },
    participantIdentity: 'caller',
    onVoiceEvent: f.onVoiceEvent,
  })

  expect(f.onVoiceEvent).not.toHaveBeenCalled()
})

test('leaves the caller to the deployment when call termination is off', async () => {
  const f = fixture()

  await hangUpLiveKitCaller({
    config: false,
    deps: f.deps,
    room: { name: 'call-room' },
    participantIdentity: 'caller',
    onVoiceEvent: f.onVoiceEvent,
  })

  expect(f.removeParticipant).not.toHaveBeenCalled()
})
