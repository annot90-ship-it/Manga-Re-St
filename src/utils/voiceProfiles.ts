import type { SpeakerGender } from './voiceAi';

export type VoiceSourceId =
  | 'baya'
  | 'kseniya'
  | 'eugene'
  | 'aidar'
  | 'xenia';

export interface VoiceRoleProfile {
  /** Fixed speaker ID in the local Silero v5 RU model */
  source: VoiceSourceId;
  /** Playback speed multiplier (0.70 .. 1.40) */
  speed: number;
  /** Vocal pitch multiplier (0.78 .. 1.24) */
  pitch: number;
  /** Low-frequency vocal warmth in dB (-6 .. +8) */
  bassDb: number;
  /** High-frequency clarity/softness in dB (-6 .. +6) */
  airDb: number;
  /** Intonation & cadence expressiveness (0.50 .. 0.88) */
  expressiveness: number;
  /** Pause after phrases in ms (80 .. 500) */
  pauseMs: number;
  /** Close-mic room ambience mix % (0 .. 20) */
  roomMixPct: number;
}

export type VoiceProfilesMap = Record<SpeakerGender, VoiceRoleProfile>;

export const DEFAULT_VOICE_PROFILES: VoiceProfilesMap = {
  female: {
    source: 'baya',
    speed: 1.01,
    pitch: 1.05,
    bassDb: 0.8,
    airDb: 1.4,
    expressiveness: 0.74,
    pauseMs: 170,
    roomMixPct: 5,
  },
  male: {
    source: 'eugene',
    speed: 1.0,
    pitch: 1.0,
    bassDb: 2.2,
    airDb: 0.6,
    expressiveness: 0.72,
    pauseMs: 180,
    roomMixPct: 6,
  },
  neutral: {
    source: 'eugene',
    speed: 0.94,
    pitch: 0.95,
    bassDb: 3.8,
    airDb: -1.5,
    expressiveness: 0.68,
    pauseMs: 280,
    roomMixPct: 8,
  },
};

export interface VoiceRoleMetaInfo {
  gender: SpeakerGender;
  title: string;
  subtitle: string;
  sampleText: string;
}

export const VOICE_ROLE_META: VoiceRoleMetaInfo[] = [
  {
    gender: 'female',
    title: 'Женский голос',
    subtitle: 'Silero v5 RU · Baya / Ksenia',
    sampleText: 'Ты опоздал на пятнадцать минут! Я уже подумала, что ты не придёшь.',
  },
  {
    gender: 'male',
    title: 'Мужской голос',
    subtitle: 'Silero v5 RU · Eugene / Aidar',
    sampleText: 'Дорогу перекрыли у самой башни... Пришлось прорываться через нижний квартал!',
  },
  {
    gender: 'neutral',
    title: 'Рассказчик',
    subtitle: 'Silero v5 RU · Eugene (по умолчанию)',
    sampleText:
      'Глава четырнадцатая. За пять минут до заката над древним городом сгустились сумерки.',
  },
];

export const VOICE_SOURCE_OPTIONS: { value: VoiceSourceId; label: string; gender: SpeakerGender }[] = [
  { value: 'baya', label: 'Baya · женский', gender: 'female' },
  { value: 'kseniya', label: 'Ksenia · женский', gender: 'female' },
  { value: 'eugene', label: 'Eugene · мужской', gender: 'male' },
  { value: 'aidar', label: 'Aidar · мужской', gender: 'male' },
  { value: 'xenia', label: 'Xenia · рассказчик', gender: 'neutral' },
];

const STORAGE_KEY = 'mangareader_voice_profiles_v5';
const LEGACY_STORAGE_KEYS = ['mangareader_voice_profiles_v4', 'mangareader_voice_profiles_v3', 'mangareader_voice_profiles_v2', 'mangareader_voice_profiles_v1'];

function clamp(val: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(val) ? Math.max(min, Math.min(max, val)) : fallback;
}

function sanitizeRoleProfile(
  raw: (Partial<VoiceRoleProfile> & { source?: string }) | undefined,
  fallback: VoiceRoleProfile,
  gender: SpeakerGender
): VoiceRoleProfile {
  if (!raw) return { ...fallback };
  const validSources: Record<SpeakerGender, VoiceSourceId[]> = {
    female: ['baya', 'kseniya'],
    male: ['eugene', 'aidar'],
    neutral: ['baya', 'kseniya', 'eugene', 'aidar', 'xenia'],
  };
  const resolvedSource = validSources[gender].includes(raw.source as VoiceSourceId)
    ? (raw.source as VoiceSourceId)
    : fallback.source;

  return {
    source: resolvedSource,
    speed: clamp(Number(raw.speed), 0.7, 1.4, fallback.speed),
    pitch: clamp(Number(raw.pitch), 0.78, 1.24, fallback.pitch),
    bassDb: clamp(Number(raw.bassDb), -6, 8, fallback.bassDb),
    airDb: clamp(Number(raw.airDb), -6, 6, fallback.airDb),
    expressiveness: clamp(
      Number(raw.expressiveness),
      0.5,
      0.88,
      fallback.expressiveness
    ),
    pauseMs: clamp(Number(raw.pauseMs), 80, 500, fallback.pauseMs),
    roomMixPct: clamp(Number(raw.roomMixPct), 0, 20, fallback.roomMixPct),
  };
}

export function loadVoiceProfiles(): VoiceProfilesMap {
  if (typeof window === 'undefined') {
    return {
      female: { ...DEFAULT_VOICE_PROFILES.female },
      male: { ...DEFAULT_VOICE_PROFILES.male },
      neutral: { ...DEFAULT_VOICE_PROFILES.neutral },
    };
  }
  try {
    const v3Str = window.localStorage.getItem(STORAGE_KEY);
    if (v3Str) {
      const parsed = JSON.parse(v3Str) as Partial<VoiceProfilesMap>;
      return {
        female: sanitizeRoleProfile(parsed.female, DEFAULT_VOICE_PROFILES.female, 'female'),
        male: sanitizeRoleProfile(parsed.male, DEFAULT_VOICE_PROFILES.male, 'male'),
        neutral: sanitizeRoleProfile(parsed.neutral, DEFAULT_VOICE_PROFILES.neutral, 'neutral'),
      };
    }

    const legacyStr =
      window.localStorage.getItem(LEGACY_STORAGE_KEYS[0]) ||
      window.localStorage.getItem(LEGACY_STORAGE_KEYS[1]) ||
      window.localStorage.getItem(LEGACY_STORAGE_KEYS[2]);
    if (!legacyStr) {
      return {
        female: { ...DEFAULT_VOICE_PROFILES.female },
        male: { ...DEFAULT_VOICE_PROFILES.male },
        neutral: { ...DEFAULT_VOICE_PROFILES.neutral },
      };
    }
    const parsed = JSON.parse(legacyStr) as Partial<VoiceProfilesMap>;
    const migratedFemale = sanitizeRoleProfile(parsed.female, DEFAULT_VOICE_PROFILES.female, 'female');
    const migratedNeutral =
      parsed.neutral?.source === 'xenia'
        ? { ...parsed.neutral, source: 'eugene' as const }
        : parsed.neutral;
    const migrated: VoiceProfilesMap = {
      female: migratedFemale,
      male: sanitizeRoleProfile(parsed.male, DEFAULT_VOICE_PROFILES.male, 'male'),
      neutral: sanitizeRoleProfile(migratedNeutral, DEFAULT_VOICE_PROFILES.neutral, 'neutral'),
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated));
    return migrated;
  } catch {
    return {
      female: { ...DEFAULT_VOICE_PROFILES.female },
      male: { ...DEFAULT_VOICE_PROFILES.male },
      neutral: { ...DEFAULT_VOICE_PROFILES.neutral },
    };
  }
}

export function saveVoiceProfiles(profiles: VoiceProfilesMap): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(profiles));
  } catch {
    // ignore storage quota issues
  }
}
