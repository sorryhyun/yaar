/**
 * Voice attach slice - recordings made with the palette's microphone, waiting to be sent.
 *
 * Each entry is a `data:audio/<type>;base64,...` URL. `sendMessage` consumes them into
 * `voice` interactions, the same way attached images become `draw` interactions.
 */
import type { SliceCreator } from '../types';

export interface VoiceAttachSliceState {
  attachedAudio: string[];
}

export interface VoiceAttachSliceActions {
  addAttachedAudio: (audio: string) => void;
  removeAttachedAudio: (index: number) => void;
  consumeAttachedAudio: () => string[];
}

export type VoiceAttachSlice = VoiceAttachSliceState & VoiceAttachSliceActions;

export const createVoiceAttachSlice: SliceCreator<VoiceAttachSlice> = (set, get) => ({
  attachedAudio: [],

  addAttachedAudio: (audio) =>
    set((state) => {
      state.attachedAudio.push(audio);
    }),

  removeAttachedAudio: (index) =>
    set((state) => {
      state.attachedAudio.splice(index, 1);
    }),

  consumeAttachedAudio: () => {
    const audio = [...get().attachedAudio];
    if (audio.length > 0) {
      set((state) => {
        state.attachedAudio = [];
      });
    }
    return audio;
  },
});
