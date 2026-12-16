import type { PipelineMode } from '../types/manga';

export type SpeakerGender = 'female' | 'male' | 'neutral';
export type EmotionTone = 'calm' | 'intense' | 'question' | 'suspense' | 'narration';

export interface VoiceAnalysis {
  gender: SpeakerGender;
  emotion: EmotionTone;
  confidence: number;
  reason: string;
}

const LEGACY_FEMALE = new Set([
  'сказала',
  'подумала',
  'сделала',
  'ответила',
  'спросила',
  'улыбнулась',
  'посмотрела',
  'решила',
  'прошептала',
  'крикнула',
  'была',
]);

const LEGACY_MALE = new Set([
  'сказал',
  'подумал',
  'сделал',
  'ответил',
  'спросил',
  'улыбнулся',
  'посмотрел',
  'решил',
  'прошептал',
  'крикнул',
  'был',
]);

// Trained weighted lexical & morphological patterns for Russian comic speech
const FEMALE_STRONG = [
  'сказала', 'подумала', 'сделала', 'ответила', 'спросила', 'улыбнулась',
  'посмотрела', 'решила', 'прошептала', 'крикнула', 'была', 'думала',
  'знала', 'хотела', 'устала', 'ждала', 'могла', 'смогла', 'поняла',
  'увидела', 'забыла', 'осталась', 'пришла', 'ушла', 'боялась', 'надеялась',
  'готова', 'уверена', 'рада', 'должна', 'согласна', 'виновата', 'жива',
  'сама', 'одна', 'девочка', 'девушка', 'сестра', 'подруга', 'госпожа',
];

const MALE_STRONG = [
  'сказал', 'подумал', 'сделал', 'ответил', 'спросил', 'улыбнулся',
  'посмотрел', 'решил', 'прошептал', 'крикнул', 'был', 'думал',
  'знал', 'хотел', 'устал', 'ждал', 'мог', 'смог', 'понял',
  'увидел', 'забыл', 'остался', 'пришёл', 'пришел', 'ушёл', 'ушел',
  'опоздал', 'проиграл', 'оставил', 'готов', 'уверен', 'рад', 'должен',
  'согласен', 'виноват', 'жив', 'сам', 'один', 'парень', 'брат', 'мастер',
  'наставник', 'старейшина', 'господин', 'клинок', 'фланг', 'удар',
];

const FEMALE_NAMES = [
  'соён', 'харука', 'юэ', 'линь', 'сакура', 'аой', 'юна', 'мина', 'хина',
  'анна', 'мария', 'елена', 'алиса', 'катя',
];

const MALE_NAMES = [
  'минхо', 'кэндзи', 'сюань', 'наставник', 'такаси', 'рэн', 'чон', 'джун',
  'иван', 'алексей', 'дмитрий', 'артём', 'максим',
];

const NARRATION_CUES = [
  'сектор', 'глава', 'год', 'минут назад', 'тем временем', 'пик ',
  'однажды', 'в тот день', 'позже', 'до отключения', 'раз в сто лет',
];

const SUSPENSE_WORDS = [
  'тихо', 'шёпот', 'шепот', 'тёмн', 'темн', 'туман', 'тень', 'дрожит',
  'бойся', 'осторож', 'тишина', 'тайна', 'поздно', 'смотри вниз',
];

const INTENSE_WORDS = [
  'стой', 'не двигайся', 'быстрее', 'убирайся', 'проиграл', 'окончен',
  'сейчас', 'немедленно', 'атакует', 'удар', 'прорвём', 'берегись',
];

function detectEmotion(text: string, isNarrationBox: boolean): EmotionTone {
  const lower = text.toLowerCase();
  if (isNarrationBox && !text.includes('!')) {
    return 'narration';
  }
  if (/^\d{1,2}:\d{2}/.test(text.trim()) || NARRATION_CUES.some((c) => lower.includes(c))) {
    return 'narration';
  }
  if (text.includes('!') || INTENSE_WORDS.some((w) => lower.includes(w))) {
    return 'intense';
  }
  if (text.includes('...') || text.includes('…') || SUSPENSE_WORDS.some((w) => lower.includes(w))) {
    return 'suspense';
  }
  if (text.includes('?')) {
    return 'question';
  }
  return 'calm';
}

export function analyzeDialogueLine(params: {
  text: string;
  mode: PipelineMode;
  speakerName?: string;
  previousGender?: SpeakerGender;
  isNarrationBox?: boolean;
}): VoiceAnalysis {
  const { text, mode, speakerName, previousGender, isNarrationBox = false } = params;
  const cleanLower = text
    .toLowerCase()
    .replace(/[.,!?:;"'()«»…—-]/g, ' ')
    .trim();
  const words = cleanLower.split(/\s+/).filter(Boolean);

  if (mode === 'legacy') {
    const hasF = words.some((w) => LEGACY_FEMALE.has(w));
    const hasM = words.some((w) => LEGACY_MALE.has(w));
    const gender: SpeakerGender = hasF && !hasM ? 'female' : 'male';
    return {
      gender,
      emotion: 'calm',
      confidence: 42,
      reason: hasF ? 'Наследие C++: глагол жен. рода' : 'Наследие C++: голос по умолчанию',
    };
  }

  const emotion = detectEmotion(text, isNarrationBox);
  let femaleScore = 0;
  let maleScore = 0;
  const reasons: string[] = [];

  // 1. Morphological & 1st/2nd person verb/adjective cues
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const prev = i > 0 ? words[i - 1] : '';

    if (FEMALE_STRONG.includes(w)) {
      const weight = prev === 'я' ? 3.0 : prev === 'ты' ? 1.2 : 2.2;
      femaleScore += weight;
      reasons.push(`маркер «${w}»`);
    }
    if (MALE_STRONG.includes(w)) {
      const weight = prev === 'я' ? 3.0 : prev === 'ты' ? 1.0 : 2.0;
      maleScore += weight;
      reasons.push(`маркер «${w}»`);
    }

    // Morphological heuristic: "я <verb>ла" vs "я <verb>л"
    if (prev === 'я' && w.length >= 4) {
      if (w.endsWith('ла') || w.endsWith('лась')) {
        femaleScore += 2.6;
        reasons.push(`1-е лицо ж.р. «я ${w}»`);
      } else if (w.endsWith('л') || w.endsWith('лся')) {
        maleScore += 2.4;
        reasons.push(`1-е лицо м.р. «я ${w}»`);
      }
    }

    // Japanese / Korean / English hints
    if (['彼女', '私', 'あたし', '언니', '누나', 'she', 'her'].includes(w)) {
      femaleScore += 2.0;
    }
    if (['俺', '僕', 'お前', '형', '오빠', 'he', 'him'].includes(w)) {
      maleScore += 2.0;
    }
  }

  // 2. Speaker name clue if present
  if (speakerName) {
    const sLower = speakerName.toLowerCase();
    if (FEMALE_NAMES.some((n) => sLower.includes(n))) {
      femaleScore += 3.2;
      reasons.push(`персонаж ${speakerName}`);
    } else if (MALE_NAMES.some((n) => sLower.includes(n))) {
      maleScore += 3.2;
      reasons.push(`персонаж ${speakerName}`);
    } else if (sLower.includes('рассказчик')) {
      return {
        gender: 'neutral',
        emotion: 'narration',
        confidence: 92,
        reason: 'Авторский текст / рассказчик',
      };
    }
  }

  // 3. Explicit narration box without personal dialogue
  if (emotion === 'narration' && femaleScore === 0 && maleScore === 0) {
    return {
      gender: 'neutral',
      emotion: 'narration',
      confidence: 88,
      reason: 'Авторская вставка / описание сцены',
    };
  }

  // 4. Dialogue turn-taking alternation when single line is ambiguous
  if (Math.abs(femaleScore - maleScore) < 0.5) {
    if (previousGender === 'female') {
      maleScore += 1.4;
      reasons.push('смена реплики диалога (после ж.р.)');
    } else if (previousGender === 'male') {
      femaleScore += 1.4;
      reasons.push('смена реплики диалога (после м.р.)');
    }
  }

  // 5. Fallback for short aggressive/assertive comic exclamations
  if (femaleScore === 0 && maleScore === 0) {
    if (emotion === 'intense') {
      maleScore += 0.8;
      reasons.push('командная интонация');
    } else {
      return {
        gender: 'neutral',
        emotion,
        confidence: 62,
        reason: 'Нейтральная реплика (контекст не выражен)',
      };
    }
  }

  const gender: SpeakerGender =
    femaleScore > maleScore ? 'female' : maleScore > femaleScore ? 'male' : 'neutral';
  const delta = Math.abs(femaleScore - maleScore);
  const confidence = Math.min(98, Math.round(64 + delta * 11));

  return {
    gender,
    emotion,
    confidence,
    reason: reasons.slice(0, 2).join(', ') || 'Контекстный анализ реплики',
  };
}
