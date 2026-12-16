import type { SpeakerGender } from './voiceAi';

export type VoiceSourceId =
  | 'silero-xenia'
  | 'ru_RU-irina-medium'
  | 'ru_RU-dmitri-medium'
  | 'ru_RU-ruslan-medium';

export interface VoiceRoleProfile {
  /** 'silero-xenia' runs local Silero v5_ru ONNX; Piper IDs run local Piper VITS ONNX */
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
    source: 'ru_RU-irina-medium',
    speed: 1.01,
    pitch: 1.05,
    bassDb: 0.8,
    airDb: 1.4,
    expressiveness: 0.74,
    pauseMs: 170,
    roomMixPct: 5,
  },
  male: {
    source: 'ru_RU-dmitri-medium',
    speed: 1.0,
    pitch: 1.0,
    bassDb: 2.2,
    airDb: 0.6,
    expressiveness: 0.72,
    pauseMs: 180,
    roomMixPct: 6,
  },
  neutral: {
    source: 'ru_RU-ruslan-medium',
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
    subtitle: 'Ирина (Piper VITS) · единый встроенный женский тембр',
    sampleText: 'Ты опоздал на пятнадцать минут! Я уже подумала, что ты не придёшь.',
  },
  {
    gender: 'male',
    title: 'Мужской голос',
    subtitle: 'Дмитрий (Piper VITS) · персонажи средних лет и бойцы',
    sampleText: 'Дорогу перекрыли у самой башни... Пришлось прорываться через нижний квартал!',
  },
  {
    gender: 'neutral',
    title: 'Старец-рассказчик',
    subtitle: 'Руслан (Piper VITS) · заголовки, рамки автора и прологи',
    sampleText:
      'Глава четырнадцатая. За пять минут до заката над древним городом сгустились сумерки.',
  },
];

export const VOICE_SOURCE_OPTIONS: { value: VoiceSourceId; label: string }[] = [
  { value: 'ru_RU-irina-medium', label: 'Ирина · Piper VITS (женский, быстрый единый движок)' },
  { value: 'ru_RU-dmitri-medium', label: 'Дмитрий · Piper VITS (мужской, быстрый единый движок)' },
  { value: 'ru_RU-ruslan-medium', label: 'Руслан · Piper VITS (рассказчик, быстрый единый движок)' },
  { value: 'silero-xenia', label: 'Ксения · Silero v5 (отдельный движок 97 МБ)' },
];

const STORAGE_KEY = 'mangareader_voice_profiles_v3';
const LEGACY_STORAGE_KEYS = ['mangareader_voice_profiles_v2', 'mangareader_voice_profiles_v1'];

function clamp(val: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(val) ? Math.max(min, Math.min(max, val)) : fallback;
}

function sanitizeRoleProfile(
  raw: (Partial<VoiceRoleProfile> & { source?: string }) | undefined,
  fallback: VoiceRoleProfile
): VoiceRoleProfile {
  if (!raw) return { ...fallback };
  const validSources: VoiceSourceId[] = [
    'silero-xenia',
    'ru_RU-irina-medium',
    'ru_RU-dmitri-medium',
    'ru_RU-ruslan-medium',
  ];
  const resolvedSource = validSources.includes(raw.source as VoiceSourceId)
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
        female: sanitizeRoleProfile(parsed.female, DEFAULT_VOICE_PROFILES.female),
        male: sanitizeRoleProfile(parsed.male, DEFAULT_VOICE_PROFILES.male),
        neutral: sanitizeRoleProfile(parsed.neutral, DEFAULT_VOICE_PROFILES.neutral),
      };
    }

    const legacyStr =
      window.localStorage.getItem(LEGACY_STORAGE_KEYS[0]) ||
      window.localStorage.getItem(LEGACY_STORAGE_KEYS[1]);
    if (!legacyStr) {
      return {
        female: { ...DEFAULT_VOICE_PROFILES.female },
        male: { ...DEFAULT_VOICE_PROFILES.male },
        neutral: { ...DEFAULT_VOICE_PROFILES.neutral },
      };
    }
    const parsed = JSON.parse(legacyStr) as Partial<VoiceProfilesMap>;
    // Migrate v1/v2 users off heavy silero-xenia default onto unified fast Piper VITS Irina
    const migratedFemale = sanitizeRoleProfile(parsed.female, DEFAULT_VOICE_PROFILES.female);
    if (migratedFemale.source === 'silero-xenia') {
      migratedFemale.source = 'ru_RU-irina-medium';
    }
    const migrated: VoiceProfilesMap = {
      female: migratedFemale,
      male: sanitizeRoleProfile(parsed.male, DEFAULT_VOICE_PROFILES.male),
      neutral: sanitizeRoleProfile(parsed.neutral, DEFAULT_VOICE_PROFILES.neutral),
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
