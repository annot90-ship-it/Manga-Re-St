import type { OcrLanguage, VoiceMode } from '../types/manga';
import {
  synthesizeOfflineSileroWav,
  type SileroProgressInfo,
  type SileroSpeakerId,
  warmUpSilero,
} from './sileroOffline';
import type { EmotionTone, SpeakerGender } from './voiceAi';
import {
  DEFAULT_VOICE_PROFILES,
  type VoiceProfilesMap,
  type VoiceRoleProfile,
} from './voiceProfiles';

export type TtsProgressInfo = SileroProgressInfo;

let activeSpeechSession = 0;
let activePauseTimer: number | null = null;
let activeBufferSource: AudioBufferSourceNode | null = null;
let activeAbortController: AbortController | null = null;
let sharedAudioCtx: AudioContext | null = null;
let liveRecordDest: MediaStreamAudioDestinationNode | null = null;
let liveKeepAliveOsc: OscillatorNode | null = null;
let liveKeepAliveGain: GainNode | null = null;
let liveTapRefCount = 0;

export function getAudioContext(): AudioContext {
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new AudioContext();
    liveRecordDest = null;
    liveKeepAliveOsc = null;
    liveKeepAliveGain = null;
  }
  return sharedAudioCtx;
}

export function acquireTtsAudioTap(): {
  stream: MediaStream;
  release: () => void;
} {
  const ctx = getAudioContext();
  if (ctx.state === 'suspended') {
    void ctx.resume();
  }
  if (!liveRecordDest) {
    liveRecordDest = ctx.createMediaStreamDestination();
    // Silent keep-alive ensures MediaRecorder receives continuous audio frames before first speech
    liveKeepAliveOsc = ctx.createOscillator();
    liveKeepAliveGain = ctx.createGain();
    liveKeepAliveGain.gain.value = 0;
    liveKeepAliveOsc.connect(liveKeepAliveGain);
    liveKeepAliveGain.connect(liveRecordDest);
    liveKeepAliveOsc.start();
  }
  liveTapRefCount += 1;

  let released = false;
  return {
    stream: liveRecordDest.stream,
    release: () => {
      if (released) return;
      released = true;
      liveTapRefCount = Math.max(0, liveTapRefCount - 1);
      if (liveTapRefCount === 0 && liveRecordDest) {
        try {
          liveKeepAliveOsc?.stop();
          liveKeepAliveOsc?.disconnect();
          liveKeepAliveGain?.disconnect();
        } catch {
          // ignore
        }
        liveKeepAliveOsc = null;
        liveKeepAliveGain = null;
        liveRecordDest = null;
      }
    },
  };
}

function normalizeSileroSpeed(rate: number, profile: VoiceRoleProfile): number {
  const requestedRate = (Number.isFinite(rate) ? rate : 1) *
    (Number.isFinite(profile.speed) ? profile.speed : 1);
  return Math.max(0.85, Math.min(1.25, requestedRate));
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
}): Promise<boolean> {
  const { wavBuffer, gender, rate, profile, isSilero, sessionId } = params;
  if (sessionId !== activeSpeechSession) return false;

  const ctx = getAudioContext();
  if (ctx.state === 'suspended') {
    await ctx.resume();
  }

  const decoded = await ctx.decodeAudioData(wavBuffer);
  if (sessionId !== activeSpeechSession) return false;

  const source = ctx.createBufferSource();
  source.buffer = decoded;
  // Silero applies duration & pitch natively inside acoustic_v5_ru.
  const combinedRate = 1.0;
  source.playbackRate.value = Math.max(0.65, Math.min(1.65, combinedRate));
  activeBufferSource = source;

  // 1. Gentle de-harsh filter for Silero 48 kHz
  const deHarsh = ctx.createBiquadFilter();
  deHarsh.type = 'peaking';
  deHarsh.frequency.value = 3150;
  deHarsh.Q.value = 1.4;
  deHarsh.gain.value = -0.8;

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

  const outputBus = ctx.createGain();
  outputBus.gain.value = 1;

  source.connect(deHarsh);
  deHarsh.connect(bodyEq);
  bodyEq.connect(airEq);
  airEq.connect(compressor);

  compressor.connect(dryGain);
  dryGain.connect(outputBus);

  compressor.connect(convolver);
  convolver.connect(wetGain);
  wetGain.connect(outputBus);

  outputBus.connect(ctx.destination);
  if (liveRecordDest) {
    outputBus.connect(liveRecordDest);
  }

  return await new Promise<boolean>((resolve) => {
    source.onended = () => {
      const completedNaturally = sessionId === activeSpeechSession;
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
        outputBus.disconnect();
      } catch {
        // ignore
      }
      resolve(completedNaturally);
    };
    source.start(0);
  });
}

function prepareSpeechText(text: string): string {
  return text
    .replace(/(\p{L})-\s*\n\s*(?=\p{L})/gu, '$1')
    .replace(/(?<!\p{L})(\p{Lu}{4,})(?!\p{L})/gu, (word) =>
      word[0] + word.slice(1).toLowerCase()
    )
    .split(/\s+/)
    .filter((token) => !/^[\p{P}\p{S}]+$/u.test(token))
    .join(' ')
    .replace(/\s+([,.;:!?…])/g, '$1')
    .trim();
}

export type ResolvedNeuralRoute = { kind: 'silero'; speaker: SileroSpeakerId; cacheTag: string };

export function resolveNeuralRoute(
  text: string,
  _gender: SpeakerGender,
  _lang: OcrLanguage,
  profile: VoiceRoleProfile
): ResolvedNeuralRoute | null {
  if (!text.trim()) return null;
  return { kind: 'silero', speaker: profile.source, cacheTag: `silero-${profile.source}` };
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
      'Офлайн-движок Silero поддерживает только русский язык.'
    );
  }

  const speechText = prepareSpeechText(text);
  if (!speechText) throw new Error('В реплике нет текста для озвучивания.');
  const wavBuffer = await synthesizeOfflineSileroWav({
    speaker: route.speaker, text: speechText, emotion, expressiveMode, speed: normalizeSileroSpeed(rate, profile),
    pitchFactor: profile.pitch, expressiveness: profile.expressiveness, pauseMs: profile.pauseMs,
    signal, onDownloadProgress,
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
  onBlockComplete?: (blockId: number) => void;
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
    onBlockComplete,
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
    blockGender === 'neutral'
      ? 'neutral'
      : voiceMode === 'female'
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

      const speechText = prepareSpeechText(b.text);
      const task = synthesizeOfflineSileroWav({
        speaker: route.speaker, text: speechText, emotion: b.emotion || 'calm', expressiveMode,
        speed: normalizeSileroSpeed(rate, profile), pitchFactor: profile.pitch, expressiveness: profile.expressiveness,
        pauseMs: profile.pauseMs, signal: controller.signal, onDownloadProgress: progressCb,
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
        'Офлайн-движок Silero поддерживает только русский язык.'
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

      // Prefetch the next block using the same loaded Silero model.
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
        if (nextRoute) void synthesizeBlock(idx + 1)?.promise.catch(() => {});
      }

      onBlockStart?.(block.id);
      const completed = await playWavBufferWithTimbre({
        wavBuffer,
        gender: targetGender,
        rate,
        profile,
        isSilero: synthEntry.route.kind === 'silero',
        sessionId,
      });

      if (sessionId !== activeSpeechSession || !completed) return;
      onBlockComplete?.(block.id);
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

export async function speakSingleBlockAwaitable(params: {
  block: {
    id: number;
    text: string;
    gender: SpeakerGender;
    emotion?: EmotionTone;
  };
  lang: OcrLanguage;
  voiceMode: VoiceMode;
  rate: number;
  voiceProfiles?: VoiceProfilesMap;
  expressiveMode?: boolean;
  onSynthesizing?: (active: boolean) => void;
  onDownloadProgress?: (info: TtsProgressInfo | null) => void;
  onStartSpeaking?: () => void;
}): Promise<{ completed: boolean }> {
  const {
    block,
    lang,
    voiceMode,
    rate,
    voiceProfiles = DEFAULT_VOICE_PROFILES,
    expressiveMode = true,
    onSynthesizing,
    onDownloadProgress,
    onStartSpeaking,
  } = params;

  stopAllSpeech();
  const sessionId = activeSpeechSession;
  const controller = new AbortController();
  activeAbortController = controller;

  const targetGender: SpeakerGender =
    block.gender === 'neutral'
      ? 'neutral'
      : voiceMode === 'female'
        ? 'female'
        : voiceMode === 'male'
          ? 'male'
          : block.gender;
  const profile = voiceProfiles[targetGender] || DEFAULT_VOICE_PROFILES[targetGender];

  onSynthesizing?.(true);
  try {
    const { route, wavBuffer } = await synthesizeBlockWav({
      text: block.text,
      gender: targetGender,
      emotion: block.emotion,
      lang,
      rate,
      profile,
      expressiveMode,
      signal: controller.signal,
      onDownloadProgress: (info) => {
        if (sessionId === activeSpeechSession) {
          onDownloadProgress?.(info);
        }
      },
    });
    if (sessionId !== activeSpeechSession) return { completed: false };

    onDownloadProgress?.(null);
    onSynthesizing?.(false);
    onStartSpeaking?.();

    const completed = await playWavBufferWithTimbre({
      wavBuffer,
      gender: targetGender,
      rate,
      profile,
      isSilero: route.kind === 'silero',
      sessionId,
    });
    if (sessionId !== activeSpeechSession || !completed) {
      return { completed: false };
    }
    return { completed: true };
  } catch (err: unknown) {
    onSynthesizing?.(false);
    onDownloadProgress?.(null);
    if (err instanceof DOMException && err.name === 'AbortError') {
      return { completed: false };
    }
    throw err;
  }
}

export function prefetchBlockWav(params: {
  block: {
    text: string;
    gender: SpeakerGender;
    emotion?: EmotionTone;
  };
  lang: OcrLanguage;
  voiceMode: VoiceMode;
  rate: number;
  voiceProfiles?: VoiceProfilesMap;
  expressiveMode?: boolean;
}): void {
  const {
    block,
    lang,
    voiceMode,
    rate,
    voiceProfiles = DEFAULT_VOICE_PROFILES,
    expressiveMode = true,
  } = params;
  const targetGender: SpeakerGender =
    block.gender === 'neutral'
      ? 'neutral'
      : voiceMode === 'female'
        ? 'female'
        : voiceMode === 'male'
          ? 'male'
          : block.gender;
  const profile = voiceProfiles[targetGender] || DEFAULT_VOICE_PROFILES[targetGender];
  void synthesizeBlockWav({
    text: block.text,
    gender: targetGender,
    emotion: block.emotion,
    lang,
    rate,
    profile,
    expressiveMode,
  }).catch(() => {});
}

let activeWarmupPromise: Promise<void> | null = null;
let voicesReadyFlag = false;
let lastWarmedSignature = '';

export function areVoicesWarmedUp(): boolean {
  return voicesReadyFlag;
}

export async function warmUpAllVoices(params: {
  voiceProfiles: VoiceProfilesMap;
  onProgress?: (label: string, percent: number) => void;
}): Promise<void> {
  const { voiceProfiles, onProgress } = params;
  const sig = [
    voiceProfiles.female?.source ?? '',
    voiceProfiles.male?.source ?? '',
    voiceProfiles.neutral?.source ?? '',
  ].join('|');

  if (voicesReadyFlag && lastWarmedSignature === sig) return;
  if (activeWarmupPromise && lastWarmedSignature === sig) return activeWarmupPromise;

  voicesReadyFlag = false;
  lastWarmedSignature = sig;

  const task = (async () => {
    onProgress?.('Инициализация Silero v5 RU...', 10);
    await warmUpSilero((info) => {
      onProgress?.('Подготовка Silero v5 RU...', Math.max(10, Math.round(info.percent * 0.9)));
    });
    voicesReadyFlag = true;
    onProgress?.('Все голоса Silero готовы в памяти', 100);
  })().finally(() => {
    activeWarmupPromise = null;
  });

  activeWarmupPromise = task;
  return task;
}
