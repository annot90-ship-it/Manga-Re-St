import type { OcrLanguage, VoiceMode } from '../types/manga';
import {
  getLowMemoryMode,
  resolvePiperVoiceForText,
  synthesizeOfflinePiperWav,
  type PiperProgressInfo,
  type PiperVoiceId,
} from './piperOffline';
import {
  synthesizeOfflineSileroWav,
  type SileroProgressInfo,
} from './sileroOffline';
import type { EmotionTone, SpeakerGender } from './voiceAi';
import {
  DEFAULT_VOICE_PROFILES,
  type VoiceProfilesMap,
  type VoiceRoleProfile,
} from './voiceProfiles';

export type TtsProgressInfo = PiperProgressInfo | SileroProgressInfo;

let activeSpeechSession = 0;
let activePauseTimer: number | null = null;
let activeBufferSource: AudioBufferSourceNode | null = null;
let activeAbortController: AbortController | null = null;
let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext {
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new AudioContext();
  }
  return sharedAudioCtx;
}

function clearPendingTimer(): void {
  if (activePauseTimer !== null) {
    window.clearTimeout(activePauseTimer);
    activePauseTimer = null;
  }
}

export function stopAllSpeech(): void {
  activeSpeechSession++;
  clearPendingTimer();
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  if (activeBufferSource) {
    try {
      activeBufferSource.stop();
      activeBufferSource.disconnect();
    } catch {
      // ignore if already stopped
    }
    activeBufferSource = null;
  }
}

let cachedRoomImpulse: AudioBuffer | null = null;

function getStudioRoomImpulse(ctx: AudioContext): AudioBuffer {
  if (cachedRoomImpulse && cachedRoomImpulse.sampleRate === ctx.sampleRate) {
    return cachedRoomImpulse;
  }
  const length = Math.round(ctx.sampleRate * 0.085);
  const impulse = ctx.createBuffer(2, length, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = impulse.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < length; i++) {
      const decay = Math.pow(1 - i / length, 3.2);
      const white = Math.random() * 2 - 1;
      lp = lp * 0.72 + white * 0.28;
      data[i] = lp * decay * 0.24;
    }
  }
  cachedRoomImpulse = impulse;
  return impulse;
}

async function playWavBufferWithTimbre(params: {
  wavBuffer: ArrayBuffer;
  gender: SpeakerGender;
  rate: number;
  profile: VoiceRoleProfile;
  isSilero: boolean;
  sessionId: number;
}): Promise<void> {
  const { wavBuffer, gender, rate, profile, isSilero, sessionId } = params;
  if (sessionId !== activeSpeechSession) return;

  const ctx = getAudioContext();
  if (ctx.state === 'suspended') {
    await ctx.resume();
  }

  const decoded = await ctx.decodeAudioData(wavBuffer);
  if (sessionId !== activeSpeechSession) return;

  const source = ctx.createBufferSource();
  source.buffer = decoded;
  // Silero applies duration & pitch natively inside acoustic_v5_ru; Piper compensates via playbackRate
  const combinedRate = isSilero ? 1.0 : rate * profile.speed * profile.pitch;
  source.playbackRate.value = Math.max(0.65, Math.min(1.65, combinedRate));
  activeBufferSource = source;

  // 1. De-harsh filter (full -2.4 dB for Piper 22 kHz, gentle -0.8 dB for Silero 48 kHz)
  const deHarsh = ctx.createBiquadFilter();
  deHarsh.type = 'peaking';
  deHarsh.frequency.value = 3150;
  deHarsh.Q.value = 1.4;
  deHarsh.gain.value = isSilero ? -0.8 : -2.4;

  // 2. User-tunable vocal bass warmth & high-frequency air/softness EQ
  const bodyEq = ctx.createBiquadFilter();
  bodyEq.type = 'lowshelf';
  bodyEq.frequency.value = gender === 'female' ? 210 : 155;
  bodyEq.gain.value = profile.bassDb;

  const airEq = ctx.createBiquadFilter();
  airEq.type = 'highshelf';
  airEq.frequency.value = gender === 'neutral' ? 4800 : 6200;
  airEq.gain.value = profile.airDb;

  // 3. Soft broadcast compressor
  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -16;
  compressor.knee.value = 14;
  compressor.ratio.value = 2.5;
  compressor.attack.value = 0.008;
  compressor.release.value = 0.16;

  // 4. Adjustable studio room ambience
  const wet = Math.max(0, Math.min(0.25, profile.roomMixPct / 100));
  const dryGain = ctx.createGain();
  dryGain.gain.value = 1 - wet;

  const wetGain = ctx.createGain();
  wetGain.gain.value = wet;

  const convolver = ctx.createConvolver();
  convolver.buffer = getStudioRoomImpulse(ctx);

  source.connect(deHarsh);
  deHarsh.connect(bodyEq);
  bodyEq.connect(airEq);
  airEq.connect(compressor);

  compressor.connect(dryGain);
  dryGain.connect(ctx.destination);

  compressor.connect(convolver);
  convolver.connect(wetGain);
  wetGain.connect(ctx.destination);

  await new Promise<void>((resolve) => {
    source.onended = () => {
      if (activeBufferSource === source) {
        activeBufferSource = null;
      }
      try {
        source.disconnect();
        deHarsh.disconnect();
        bodyEq.disconnect();
        airEq.disconnect();
        compressor.disconnect();
        dryGain.disconnect();
        convolver.disconnect();
        wetGain.disconnect();
      } catch {
        // ignore
      }
      resolve();
    };
    source.start(0);
  });
}

export type ResolvedNeuralRoute =
  | { kind: 'silero'; speaker: 'xenia'; cacheTag: string }
  | { kind: 'piper'; voiceId: PiperVoiceId; cacheTag: string };

export function resolveNeuralRoute(
  text: string,
  gender: SpeakerGender,
  lang: OcrLanguage,
  profile: VoiceRoleProfile
): ResolvedNeuralRoute | null {
  const hasCyrillicOrRus = /[а-яёА-ЯЁ]/.test(text) || lang === 'rus';

  if (hasCyrillicOrRus) {
    if (profile.source === 'silero-xenia') {
      return { kind: 'silero', speaker: 'xenia', cacheTag: 'silero-xenia' };
    }
    return { kind: 'piper', voiceId: profile.source, cacheTag: profile.source };
  }

  const fallbackPiper = resolvePiperVoiceForText(text, gender, lang);
  if (fallbackPiper) {
    return { kind: 'piper', voiceId: fallbackPiper, cacheTag: fallbackPiper };
  }

  return null;
}

export async function synthesizeBlockWav(params: {
  text: string;
  gender: SpeakerGender;
  emotion?: EmotionTone;
  lang: OcrLanguage;
  rate: number;
  profile: VoiceRoleProfile;
  expressiveMode?: boolean;
  signal?: AbortSignal;
  onDownloadProgress?: (info: TtsProgressInfo) => void;
}): Promise<{ route: ResolvedNeuralRoute; wavBuffer: ArrayBuffer }> {
  const {
    text,
    gender,
    emotion = 'calm',
    lang,
    rate,
    profile,
    expressiveMode = true,
    signal,
    onDownloadProgress,
  } = params;

  const route = resolveNeuralRoute(text, gender, lang, profile);
  if (!route) {
    throw new Error(
      'Локальные офлайн-модели (Silero / Piper) поддерживают русский, английский и китайский текст.'
    );
  }

  const wavBuffer =
    route.kind === 'silero'
      ? await synthesizeOfflineSileroWav({
          speaker: route.speaker,
          text,
          emotion,
          expressiveMode,
          speed: rate * profile.speed,
          pitchFactor: profile.pitch,
          expressiveness: profile.expressiveness,
          pauseMs: profile.pauseMs,
          signal,
          onDownloadProgress,
        })
      : await synthesizeOfflinePiperWav({
          voiceId: route.voiceId,
          text,
          gender,
          emotion,
          expressiveMode,
          pitchFactor: profile.pitch,
          expressiveness: profile.expressiveness,
          pauseMs: profile.pauseMs,
          signal,
          onDownloadProgress,
        });

  return { route, wavBuffer };
}

export function speakBlocks(params: {
  blocks: {
    id: number;
    text: string;
    gender: SpeakerGender;
    emotion?: EmotionTone;
  }[];
  lang: OcrLanguage;
  voiceMode: VoiceMode;
  rate: number;
  voiceProfiles?: VoiceProfilesMap;
  expressiveMode?: boolean;
  onBlockStart?: (blockId: number) => void;
  onSynthesizing?: (blockId: number | null) => void;
  onDownloadProgress?: (info: TtsProgressInfo | null) => void;
  onError?: (message: string) => void;
  onFinish?: () => void;
}): void {
  const {
    blocks,
    lang,
    voiceMode,
    rate,
    voiceProfiles = DEFAULT_VOICE_PROFILES,
    expressiveMode = true,
    onBlockStart,
    onSynthesizing,
    onDownloadProgress,
    onError,
    onFinish,
  } = params;

  stopAllSpeech();
  const sessionId = activeSpeechSession;

  if (blocks.length === 0) {
    onFinish?.();
    return;
  }

  const controller = new AbortController();
  activeAbortController = controller;

  const resolveTargetGender = (blockGender: SpeakerGender): SpeakerGender =>
    voiceMode === 'female'
      ? 'female'
      : voiceMode === 'male'
        ? 'male'
        : blockGender;

  const wavCacheMap = new Map<number, Promise<ArrayBuffer>>();

  const getBlockProfile = (gender: SpeakerGender): VoiceRoleProfile =>
    voiceProfiles[gender] || DEFAULT_VOICE_PROFILES[gender];

  const synthesizeBlock = (
    idx: number
  ): { route: ResolvedNeuralRoute; promise: Promise<ArrayBuffer> } | null => {
    const b = blocks[idx];
    const targetGender = resolveTargetGender(b.gender);
    const profile = getBlockProfile(targetGender);
    const route = resolveNeuralRoute(b.text, targetGender, lang, profile);
    if (!route) return null;

    if (!wavCacheMap.has(idx)) {
      const progressCb = (info: TtsProgressInfo) => {
        if (sessionId === activeSpeechSession) {
          onDownloadProgress?.(info);
        }
      };

      const task =
        route.kind === 'silero'
          ? synthesizeOfflineSileroWav({
              speaker: route.speaker,
              text: b.text,
              emotion: b.emotion || 'calm',
              expressiveMode,
              speed: rate * profile.speed,
              pitchFactor: profile.pitch,
              expressiveness: profile.expressiveness,
              pauseMs: profile.pauseMs,
              signal: controller.signal,
              onDownloadProgress: progressCb,
            })
          : synthesizeOfflinePiperWav({
              voiceId: route.voiceId,
              text: b.text,
              gender: targetGender,
              emotion: b.emotion || 'calm',
              expressiveMode,
              pitchFactor: profile.pitch,
              expressiveness: profile.expressiveness,
              pauseMs: profile.pauseMs,
              signal: controller.signal,
              onDownloadProgress: progressCb,
            });

      wavCacheMap.set(idx, task);
    }

    return { route, promise: wavCacheMap.get(idx)! };
  };

  const playIndex = async (idx: number) => {
    if (sessionId !== activeSpeechSession) return;
    if (idx >= blocks.length) {
      onSynthesizing?.(null);
      onDownloadProgress?.(null);
      onFinish?.();
      return;
    }

    const block = blocks[idx];
    const targetGender = resolveTargetGender(block.gender);
    const profile = getBlockProfile(targetGender);
    const synthEntry = synthesizeBlock(idx);

    if (!synthEntry) {
      onError?.(
        'Локальные офлайн-модели (Silero / Piper) поддерживают русский, английский и китайский текст.'
      );
      onFinish?.();
      return;
    }

    onSynthesizing?.(block.id);

    try {
      const wavBuffer = await synthEntry.promise;
      if (sessionId !== activeSpeechSession) return;

      onDownloadProgress?.(null);
      onSynthesizing?.(null);

      // Seamless prefetching across Silero (female) and Piper (male/narrator)
      if (idx + 1 < blocks.length) {
        const nextBlock = blocks[idx + 1];
        const nextGender = resolveTargetGender(nextBlock.gender);
        const nextProfile = getBlockProfile(nextGender);
        const nextRoute = resolveNeuralRoute(
          nextBlock.text,
          nextGender,
          lang,
          nextProfile
        );
        if (
          nextRoute &&
          (!getLowMemoryMode() ||
            nextRoute.cacheTag === synthEntry.route.cacheTag ||
            nextRoute.kind === 'silero')
        ) {
          void synthesizeBlock(idx + 1)?.promise.catch(() => {});
        }
      }

      onBlockStart?.(block.id);
      await playWavBufferWithTimbre({
        wavBuffer,
        gender: targetGender,
        rate,
        profile,
        isSilero: synthEntry.route.kind === 'silero',
        sessionId,
      });

      if (sessionId !== activeSpeechSession) return;
      activePauseTimer = window.setTimeout(() => {
        void playIndex(idx + 1);
      }, profile.pauseMs);
    } catch (err: unknown) {
      if (sessionId !== activeSpeechSession) return;
      onSynthesizing?.(null);
      onDownloadProgress?.(null);
      if (err instanceof DOMException && err.name === 'AbortError') {
        onFinish?.();
        return;
      }
      const msg =
        err instanceof Error
          ? err.message
          : 'Ошибка локального нейросетевого синтеза.';
      onError?.(msg);
      onFinish?.();
    }
  };

  void playIndex(0);
}
