import type { PipelineMode } from '../types/manga';

export type SpeakerGender = 'female' | 'male' | 'neutral';
export type EmotionTone = 'calm' | 'intense' | 'question' | 'suspense' | 'narration';
export type BubbleFrameKind =
  | 'speech'
  | 'spiky'
  | 'rect_box'
  | 'dark_box'
  | 'title_banner';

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

// Strong 1st/2nd-person & character lexical markers for Russian comic dialogue
const FEMALE_STRONG = [
  'сказала', 'подумала', 'сделала', 'ответила', 'спросила', 'улыбнулась',
  'посмотрела', 'решила', 'прошептала', 'крикнула', 'была', 'думала',
  'знала', 'хотела', 'устала', 'ждала', 'могла', 'смогла', 'поняла',
  'увидела', 'забыла', 'осталась', 'пришла', 'ушла', 'боялась', 'надеялась',
  'готова', 'уверена', 'рада', 'должна', 'согласна', 'виновата', 'жива',
  'сама', 'одна', 'моя', 'девочка', 'девушка', 'подруга', 'госпожа',
];

const FEMALE_VERB_ENDING_RE = /(?:лась|ала|яла|ила|ела|ыла|ула|шла|рла|зла|жла|кла|бла|вла|гла|пла|дла|мла|нла|сла|фла|хла|чла|щла)$/u;

const MALE_STRONG = [
  'сказал', 'подумал', 'сделал', 'ответил', 'спросил', 'улыбнулся',
  'посмотрел', 'решил', 'прошептал', 'крикнул', 'был', 'думал',
  'знал', 'хотел', 'устал', 'ждал', 'мог', 'смог', 'понял',
  'увидел', 'забыл', 'остался', 'пришёл', 'пришел', 'ушёл', 'ушел',
  'опоздал', 'проиграл', 'оставил', 'готов', 'уверен', 'рад', 'должен',
  'согласен', 'виноват', 'жив', 'сам', 'один', 'парень', 'наставник',
  'старейшина', 'господин', 'клинок', 'фланг',
];

const FEMALE_NAMES = [
  'соён', 'харука', 'юэ', 'линь', 'сакура', 'аой', 'юна', 'мина', 'хина',
  'анна', 'мария', 'елена', 'алиса', 'катя',
];

const MALE_NAMES = [
  'минхо', 'кэндзи', 'сюань', 'наставник', 'такаси', 'рэн', 'чон', 'джун',
  'иван', 'алексей', 'дмитрий', 'артём', 'максим',
];

const HEADER_START_RE =
  /^(глава|пролог|эпилог|том|часть|акт|сцена|интерлюдия|экстра|бонус|конец|продолжение|день|ночь|утро|вечер|спустя|позже|тем временем|в это время|между тем|ранее|накануне|локация|место|система|уведомление|после пролога|предисловие|финал)\b/i;

const TIME_MARKER_RE =
  /^(\d{1,2}:\d{2}\b|\d+\s+(?:лет|года|год|месяц(?:а|ев)?|недел[яиь]|дн(?:ей|я)|день|час(?:а|ов)?|минут(?:ы)?|секунд(?:ы)?)\s+(?:спустя|назад|позже|ранее|до)\b|#?\d+\s*[-–.]\s*)/i;

const NARRATION_CUES = [
  'сектор', 'глава', 'пролог', 'эпилог', 'спустя', 'назад', 'тем временем',
  'в тот день', 'однажды', 'в это время', 'до отключения', 'раз в сто лет',
  'после пролога', 'уведомление', 'системное сообщение', 'продолжение следует',
  'конец главы', 'часть ', 'том ',
];

const FIRST_SECOND_PERSON_RE =
  /(^|\s)(я|мне|меня|мной|мною|мой|моя|моё|мое|мои|мы|нам|нас|наш|наша|ты|тебе|тебя|тобой|тобою|твой|твоя|вы|вам|вас|ваш|ваша|привет|эй|слушай|постой|прости|извини|спасибо|пожалуйста|помоги|стой|убирайся|молчи|скажи|ответь|смотри|подожди)(?=\s|$|[.,!?;:])/i;

const FIRST_PERSON_PRONOUN_RE =
  /(^|\s)(я|мне|меня|мной|мною|мой|моя|моё|мое|мои)(?=\s|$|[.,!?;:])/i;

const THIRD_PERSON_PROSE_RE =
  /(^|\s)(он|она|они|его|её|их|история|легенда|прошло|прошёл|прошла|наступила|наступил|случилось|казалось|находился|находилась|жил|жила|существовал|существовала|оставался|оставалась)(?=\s|$|[.,!?;:])/i;

const SUSPENSE_WORDS = [
  'тихо', 'шёпот', 'шепот', 'тёмн', 'темн', 'туман', 'тень', 'дрожит',
  'бойся', 'осторож', 'тишина', 'тайна', 'поздно', 'смотри вниз',
];

const INTENSE_WORDS = [
  'стой', 'не двигайся', 'быстрее', 'убирайся', 'проиграл', 'окончен',
  'сейчас', 'немедленно', 'атакует', 'удар', 'прорвём', 'берегись',
];

function detectEmotion(text: string, isNarration: boolean): EmotionTone {
  const lower = text.toLowerCase();
  if (isNarration && !text.includes('!')) {
    return 'narration';
  }
  if (
    HEADER_START_RE.test(text.trim()) ||
    TIME_MARKER_RE.test(text.trim()) ||
    NARRATION_CUES.some((c) => lower.includes(c))
  ) {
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
  frameKind?: BubbleFrameKind;
  isHeaderCandidate?: boolean;
}): VoiceAnalysis {
  const {
    text,
    mode,
    speakerName,
    previousGender,
    isNarrationBox = false,
    frameKind = 'speech',
    isHeaderCandidate = false,
  } = params;

  const trimmed = text.trim();
  const cleanLower = text
    .toLowerCase()
    .replace(/[.,!?:;"'()«»…—–-]/g, ' ')
    .trim();
  const words = cleanLower.split(/\s+/).filter(Boolean);
  const hasFirstPersonPronoun = FIRST_PERSON_PRONOUN_RE.test(cleanLower);

  if (mode === 'legacy') {
    if (
      isNarrationBox ||
      frameKind === 'rect_box' ||
      frameKind === 'dark_box' ||
      frameKind === 'title_banner' ||
      isHeaderCandidate
    ) {
      return {
        gender: 'neutral',
        emotion: 'narration',
        confidence: 92,
        reason: 'Текст вне облачка (диктор)',
      };
    }
    const hasF = words.some((w) =>
      LEGACY_FEMALE.has(w) ||
      FEMALE_STRONG.includes(w) ||
      FEMALE_NAMES.includes(w) ||
      (w.length >= 6 && FEMALE_VERB_ENDING_RE.test(w))
    );
    const hasM =
      words.some((w) => LEGACY_MALE.has(w) || MALE_STRONG.includes(w)) ||
      (hasFirstPersonPronoun && words.some((w) => w.endsWith('л') || w.endsWith('лся')));
    const gender: SpeakerGender = hasF && !hasM ? 'female' : 'male';
    return {
      gender,
      emotion: 'calm',
      confidence: 42,
      reason: hasF ? 'Наследие C++: глагол жен. рода' : 'Наследие C++: голос по умолчанию',
    };
  }

  const isExplicitNarrationFrame =
    isNarrationBox ||
    frameKind === 'rect_box' ||
    frameKind === 'dark_box' ||
    frameKind === 'title_banner' ||
    isHeaderCandidate;

  const emotion = detectEmotion(text, isExplicitNarrationFrame);
  const hasPersonalSpeech =
    FIRST_SECOND_PERSON_RE.test(cleanLower) || /[«"„]/.test(trimmed);
  const hasThirdPersonProse = THIRD_PERSON_PROSE_RE.test(cleanLower);
  const isCharacterBubble = frameKind === 'speech' || frameKind === 'spiky';

  // 1. Explicit speaker name clue if annotated
  if (speakerName) {
    const sLower = speakerName.toLowerCase();
    if (sLower.includes('рассказчик') || sLower.includes('автор') || sLower.includes('система')) {
      return {
        gender: 'neutral',
        emotion: 'narration',
        confidence: 95,
        reason: 'Авторский текст / рассказчик',
      };
    }
    if (FEMALE_NAMES.some((n) => sLower.includes(n))) {
      return {
        gender: 'female',
        emotion,
        confidence: 94,
        reason: `персонаж ${speakerName}`,
      };
    }
    if (MALE_NAMES.some((n) => sLower.includes(n))) {
      return {
        gender: 'male',
        emotion,
        confidence: 94,
        reason: `персонаж ${speakerName}`,
      };
    }
  }

  // 2. Chapter titles, prologues, timestamps, system captions -> ALWAYS Narrator
  if (
    HEADER_START_RE.test(trimmed) ||
    TIME_MARKER_RE.test(trimmed) ||
    NARRATION_CUES.some((c) => cleanLower.includes(c))
  ) {
    return {
      gender: 'neutral',
      emotion: 'narration',
      confidence: 95,
      reason: 'Заголовок / временная метка (рассказчик)',
    };
  }

  // 3. Any text outside a speech bubble is read by the narrator, including first-person captions.
  if (isExplicitNarrationFrame) {
    const frameReason =
      frameKind === 'dark_box'
        ? 'Тёмная плашка повествования (рассказчик)'
        : frameKind === 'rect_box'
          ? 'Прямоугольная рамка автора (рассказчик)'
          : frameKind === 'title_banner' || isHeaderCandidate
            ? 'Заголовок / подпись сцены (рассказчик)'
            : 'Авторская вставка / рассказчик';
    return {
      gender: 'neutral',
      emotion: 'narration',
      confidence: 92,
      reason: frameReason,
    };
  }

  // 4. Narrative 3rd-person prose without 1st/2nd person dialogue markers -> Narrator
  if (!isCharacterBubble && !hasPersonalSpeech && hasThirdPersonProse && !trimmed.includes('?')) {
    return {
      gender: 'neutral',
      emotion: 'narration',
      confidence: 86,
      reason: 'Повествование от 3-го лица (рассказчик)',
    };
  }

  // 5. Morphological & 1st/2nd person verb/adjective cues for character speech
  let femaleScore = 0;
  let maleScore = 0;
  const reasons: string[] = [];

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const prev = i > 0 ? words[i - 1] : '';

    if (FEMALE_STRONG.includes(w) || FEMALE_NAMES.includes(w) ||
      (w.length >= 6 && FEMALE_VERB_ENDING_RE.test(w))) {
      const weight = hasFirstPersonPronoun ? 3.5 : prev === 'я' ? 3.5 : prev === 'ты' ? 1.0 : 2.1;
      femaleScore += weight;
      reasons.push(`маркер «${w}»`);
    }
    if (MALE_STRONG.includes(w)) {
      const weight = hasFirstPersonPronoun ? 3.5 : prev === 'я' ? 3.5 : prev === 'ты' ? 1.0 : 2.0;
      maleScore += weight;
      reasons.push(`маркер «${w}»`);
    }

    // Morphological heuristic scans the whole first-person phrase, not only the word after "я".
    if (hasFirstPersonPronoun && w.length >= 4) {
      if (w.endsWith('лась') || w.endsWith('ла')) {
        femaleScore += 2.8;
        reasons.push(`1-е лицо ж.р. «${w}»`);
      } else if (w.endsWith('лся') || w.endsWith('л')) {
        maleScore += 2.6;
        reasons.push(`1-е лицо м.р. «${w}»`);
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

  // 6. Only infer female from an explicit previous male->female turn change.
  if (isCharacterBubble && femaleScore === 0 && maleScore === 0 &&
    previousGender === 'male' && !hasFirstPersonPronoun) {
    femaleScore += 1.2;
    reasons.push('чередование после мужской реплики');
  }

  // 7. A character with no gender markers defaults to male; narration stays neutral.
  if (femaleScore === 0 && maleScore === 0) {
    return {
      gender: isCharacterBubble ? 'male' : 'neutral',
      emotion: isCharacterBubble ? emotion : 'narration',
      confidence: 70,
      reason: isCharacterBubble
        ? 'Нет женских маркеров — мужской голос по умолчанию'
        : 'Описание / заголовок (рассказчик)',
    };
  }

  const gender: SpeakerGender = femaleScore > maleScore ? 'female' : 'male';
  const delta = Math.abs(femaleScore - maleScore);
  const confidence = Math.min(98, Math.round(64 + delta * 11));

  return {
    gender,
    emotion,
    confidence,
    reason: reasons.slice(0, 2).join(', ') || 'Контекстный анализ реплики',
  };
}
