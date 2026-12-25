/*
 * From SubSyncer (github.com/0-nj/SubSyncer, src/shift/ads.ts at f17299798b55),
 * MIT License, Copyright (c) 2026 Arham Anwaar: see LICENSE beside this file.
 * Copied as it is.
 */
/**
 * Advertising-cue removal: provider banners (OpenSubtitles, osdb.link) and, near the edges, promotions
 * and credits. The Wyzie banner goes wherever it is. Mixed cues keep their dialogue.
 */
import { createHash } from 'node:crypto';
import { isAssContent } from './timestamps.js';
import { adMemory, isSoundOrRecap, normaliseLine } from './ad-memory.js';
import { aiMarkerLine } from './ai-markers.js';

/** First words after "by" / "ترجمة" that make a sentence, not a name ("Synced by tomorrow", "Ripped by a bear",
 *  "Subtitles by default", "ترجمة هذه الرسالة صعبة"). Text after plainText() (no diacritics, أإآ → ا). */
/** A word in any letter case, for patterns that must stay case-sensitive elsewhere ("Synced" / "SYNCED"). */
const anyCase=(word:string)=>word.replace(/[a-z]/g,c=>`[${c}${c.toUpperCase()}]`);
/** Stop words count only in lowercase: in a sentence the word after "by" is lowercase ("Translated by someone"),
 *  a capitalised one is a name or handle ("Subtitles by Someone"). */
const LATIN_STOP=String.raw`(?:the|a|an|this|that|these|those|my|your|his|her|our|their|its|me|you|him|us|them|it|one|someone|somebody|anyone|anybody|everyone|everybody|nobody|no|none|people|men|women|experts|professionals|volunteers|hand|default|force|accident|mistake|design|law|god|far|nature|machine|computer|phone|satellite|radio|now|then|tomorrow|tonight|today|yesterday|noon|midnight|morning|evening|night|next|last|end|time|myself|yourself|himself|herself|itself|ourselves|themselves|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|July|September|October|November|December|surprise|google|Google|committee|[Dd]ad|[Dd]addy|[Mm]om|[Mm]ommy|[Mm]um|[Mm]ummy|[Mm]a|[Pp]a|[Pp]apa|[Mm]ama|[Gg]randpa|[Gg]randma|[Gg]ranny|[Gg]randmother|[Gg]randfather|[Mm]other|[Ff]ather|[Uu]ncle|[Aa]unt|[Aa]untie|[Ss]ir|[Mm]adam|[Mm]a'am|[Dd]octor|[Cc]aptain|[Cc]oach|[Ss]arge|[Ss]ergeant|[Cc]olonel|[Gg]eneral|[Mm]aster|[Bb]oss|[Hh]oney|[Bb]aby|[Ss]on|[Gg]od|[Ll]ord|[Jj]esus)\b`;
const ARABIC_STOP=String.raw`(?:هذه|هذا|هذي|ذلك|تلك|هؤلاء|كل|بعض|غير|من|في|فى|على|عن|الى|ما|لا|لم|لن|هي|هو|انا|انت|نحن|هم|كان|كانت|الرسال\S*|الكلام|النص\S*|الكتاب|الجمل\S*|الكلم\S*|اللغ\S*|الاسم|لاحقا|غدا|الان|اليوم|قريبا)(?:\s|$)`;
/** After a card label's colon: what follows is no name when a particle or pronoun is in it. */
const LABEL_NOT_SPEECH=String.raw`(?![^\n]*(?:^|\s|[:：])(?:هذه|هذا|ذلك|تلك|بعض|كل|من|في|فى|على|عن|الى|ما|لا|لم|لن|لي|لك|له|لها|لنا|معي|معك|انا|انت|نحن|هو|هي|هم)(?:\s|$))`;
/** Ambiguous credit and promotion cues are only stripped near the opening or ending. */
const INTRO_WINDOW_SECONDS = 30;
const OUTRO_WINDOW_SECONDS = 90;
/** Credit cards sit later than ads: after a cold open (40-120 s in a scan of 3,978 cached files, 2026-11-13) and before
 *  a post-credit scene. A tenth of the runtime, at least the ad windows and at most 150 s / 300 s. */
const CREDIT_INTRO_MAX_SECONDS = 150;
const CREDIT_OUTRO_MAX_SECONDS = 300;

const AD_PATTERNS: RegExp[] = [
  /opensubtitles/i,
  /osdb\.link/i,
  /subscene/i,
  /subdl\.com/i,
  /addic7ed/i,
  /yifysubtitles/i,
  /\bsubtitles?\s+(from|downloaded)\b/i,
  /watch\s+online\s+movies/i,
  /\bapi\.OpenSubtitles\.org\b/i,
  /support\s+us\s+and\s+become/i,
  /advertise\s+your\s+product/i,
  /\b(?:www\.)?(?:fb|facebook|instagram|twitter|x)\.(com|net|org|link|io)\b/i,
  /\bwww\.[a-z0-9-]+\.(com|net|org|link|io)\b/i,
  /premium\s+member/i,
  /\bencoded?\s+by\b/i,
];

const WYZIE_AD_PATTERNS = [
  /\b(?:store|www)\.wyzie\.io\b/i,
  /\byou['’]re on the free plan\..{0,160}unlock every source/i,
];
/** Download-site banners, removed wherever they are (YTS/YIFY put them in the first seconds). Text after plainText(). */
const SITE_AD_LINES = [
  /^(?:[-–—*|=~•·]\s*)*(?:https?:\/\/)?(?:www\.)?addic7ed\.com\/?(?:\s*[-–—*|=~•·])*$/i,
  // OpenSubtitles' Arabic VIP banner: the line above its URL ("ادعمنا وكن عضوا VIP") stayed in 18 files (2026-11-15).
  /^ادعمنا\s+وكن\s+عضو[اي]?\s*vip\b/i,
  /\bopensubtitles\.(?:org|com)\b/i,
  /\byts\.(?:mx|bz|am|lt|ag|rs|do|pm|ms)\b/i,
  /(?:الموقع\s+الرسمي\s+لافلام|موقع\s+افلام)\s+yify/i,
  /\bdigi\s*movies\b/i,
  /^للحصول\s+على\s+معلومات\s+حول\s+احدث\s+عنوان\s+الموقع/,
  // tvsubtitles.net appends its banner as cue 9999 with a damaged time ("00:00:0,500"); Podnapisi signs its files.
  /\btvsubtitles\.net\b/i,
  /\bpodnapisi\.net\b/i,
  /^original\s+by\s+\S+.*addic7ed\.com/i,
  /^for\s+www\.addic7ed\.com\.?$/i,
  // OpenSubtitles' own banners, which it also injects mid-file (they used to go only near the edges).
  /\bosdb\.link\b/i,
  /^advertise\s+your\s+product\s+or\s+brand\s+here\b/i,
  /^support\s+us\s+and\s+become\s+vip\s+member\b/i,
  /^help\s+other\s+users\s+to\s+choose\s+the\s+best\s+subtitles\b/i,
  /^please\s+rate\s+this\s+subtitle\s+at\b/i,
  /^watch\s+online\s+movies\s+and\s+series\s+for\s+free\b/i,
  ...SITE_LINES_20261204(),
  // Left in stored files (replay of 4,026 files, 2026-12-20): download sites, spaced banners, rip groups' pages.
  /\b(?:moviesmod\.[a-z]{2,5}|msmoviesbd\.com|bird-hd\.info|upasirasi\.com|sharepirate\.com|napiprojekt\.pl|napisy\.info|y2flix\.\w+)\b/i,
  /\bo\s+p\s+e\s+n\s+s\s+u\s+b\s+t\s+i\s+t\s+l\s+e\s+s\b/i,
  /\bsubscene\b/i,
  /^captions?\s+by\s+vitac\b/i,
  // "Visit bird-hd.info for more 720p Movies", "Official Movie downloading site: x.com": a site that offers films.
  /(?:visit|acesse|check\s+out|download|apoie|support)\b.{0,40}\b[\w-]+\.(?:com|net|org|info|lol|plus|cc|to|me|in|xyz|site|bz|mx)\b.{0,60}\b(?:movies?|series|films?|flicks?|subs|subtitles|torrents?|\d{3,4}p|encoded)\b/i,
  /\b(?:movies?|films?)\s+(?:downloading|download)\s+site\s*[:：]?\s*[\w-]+\.[a-z]{2,5}\b/i,
  // Arabic forum pages: "لا تنس زيارة قسمنا في منتديات سهم الغرام", a lone ": زورونا في"
  /(?:زيار[ةه]|زورونا).{0,30}(?:قسمنا|موقعنا|منتدانا|منتديات|صفحتنا|قناتنا)/,
  /^[:：]?\s*زورونا\s*(?:في|على)?\s*[:：]?$/,
  // A betting brand alone on its line ("1XBET!" in the middle of a film)
  /^[\s!.*~-]*(?:1\s?x\s?bet|melbet|mostbet|betwinner|linebet|22bet|parimatch)[\s!.*~-]*$/i,
];
/** Credit lines no character says, removed wherever they are (seen mid-file in 2,413 cached Arabic files, 2026-10-31):
 *  rip/sync/quote credits, team pages, handles, rights notices and decorated sign-offs. Text after plainText(). */
const CREDIT_ANYWHERE_LINES = [
  /^retail\s+by\s*[:：]/i,
  /سحب\s*و\s*تعديل|سحب\s+الترجمة\s*[:：]/,
  /\bosn\+?\s*ترجمة|ترجمة\s*[|:：]*\s*osn\b/i,
  /^(?=.*[@A-Za-z0-9_]{3,}).*حسابي\s+(?:في|على)\s+(?:اكس|تويتر|انستا\S*|تيك\s*توك|تلجرام|تيليجرام)/,
  /^(?=.*(?:[©@]|www\.|[A-Za-z]{3,})).*جميع\s+الحقوق\s+محفوظة/,
  /^ترجمة\s+فريق\s+\S+(?:\s+\S+)?\s*\(|\bt\.me\/\w+/i,
  /مقدمة\s+لكم\s+من\s+فريق/,
  // The combined card "NETFLIX : الترجمة  D.LUFFY :تعديل التوقيت"; a lone timing line mid-film stays.
  /^(?=.*الترجمة\s*[:：]|.*[:：]\s*الترجمة)(?=.*تعديل\s+التوقيت).*$/,
  /^(?:تمت\s+)?(?:ال)?مزامنة\s+و\s*(?:ال)?تصحيح(?:ات)?\s+(?:بواسطة|من\s+قبل)/,
  /الاقتباس\s*[|،,و]\s*(?:ال)?مراجعة/,
  /من\s+السهل\s+ترجمات\s+المزامن|easy\s+subtitles\s+synchroni[sz]er/i,
  /^[=*×~-]*\s*ترجمة\s*و\s*تدقيق\s*[=*×~-]/,
  /^[*~=]+\s*(?:مع\s+تمنيات[يى]\s+ب)?مشاهدة\s+ممتعة\s*[*~=]+$|مع\s+تمنيات[يى]\s+بمشاهدة\s+ممتعة|^(?=.*[A-Za-z]{3,})[\w\s.@-]*مشاهدة\s+ممتعة[\w\s.@-]*$/,
];
/** A name wrapped in decoration (=حيدر المدني-د.شذى=) that sits in a cue with one of those credits. */
const DECORATED_NAME = /^[=*×~|#\s-]+[^=*×~|#\n]{2,60}[=*×~|#\s-]+$/;
const SOCIAL_CREDIT = /^(?:(?:my|our)\s+(?:facebook|instagram|telegram|youtube|tiktok|twitter)\s+(?:page|profile|channel)|(?:follow|subscribe to|visit|like)\s+(?:me|us|my page|our page)\s+on\s+(?:facebook|instagram|telegram|youtube|tiktok|twitter)|(?:صفحتي|صفحتى|صفحتنا|قناتي|قناتنا)\s+(?:الرسمية\s*)?(?:على\s+)?(?:الفيس\s?بوك|فيس\s?بوك|فيسبوك|تليجرام|تيليجرام|يوتيوب|انستغرام|انستجرام)|(?:صفحتي|صفحتى|صفحتنا)\s+الرسمية)(?:\s*[:：|.\-]|\s*$)/i;
const SOCIAL_ATTRIBUTION = /^[\p{L}\p{M} .’'&-]{2,100}\s+(?:subtitles|translations)\s*[.!]?$/iu;
const TIMING_CREDIT = /^تعديل\s+(?:التوقيت|و\s*توقيت)(?:\s*[:：|\-]|\r?\n|\s*$|\s+(?:بواسطة|من\s+قبل))/;

/** Outside the opening and closing minutes a credit is removed only when it is signed like one. */
// ® too: "T R O J A N® زياد إبراهيم" under ": ترجمة" mid-film (prod 2026-12-18).
const CREDIT_SIGNATURE = /\|\||[@©®#]|<font[^<>]*color/i;
/** A heading that ends in "من قبل" ("تمت هذه الترجمة من قبل"); text after plainText(). */
const MIN_QABL_HEADING = /^(?!.*(?:^|\s)(?:لم|لا|لن|ما)\s)(?:تمت?\s+)?(?:اعاد[ةه]\s+)?(?:هذه\s+)?(?:ال)?(?:ترجم|تعديل|توقيت|مزامن|تدقيق|مراجع|تترات|ضبط)\S*(?:\s+\S+){0,3}?\s+من\s+قبل\s*[:：]?$/m;
/** "من قبل" alone is "before" in speech: a signature only with a colon or closing a credit heading. */
const CREDIT_SIGNATURE_WORDS = { test: (plain: string) => /بواسطة|من\s+قبل\s*[:：]/.test(plain) || /من\s+قبل/.test(plain) && MIN_QABL_HEADING.test(plain) };
const RELEASE_TIMING_CREDIT = /^syn(?:c|ch)(?:ed|roni[sz]ed)\s+for\s+(?:(?:the|a)\s+)?(?:[\w.-]+\s+){0,4}version\s*[:：-]/i;

/** Site, provider and channel promotions in every language that got through a scan of 8,625 cached downloads
 *  (2026-12-04): subtitle sites, social links, IPTV and download-site banners, forum and Telegram pages. Text after
 *  plainText(); removed wherever they are. */
function SITE_LINES_20261204():RegExp[] {
  const social=String.raw`(?:تلي?[جغق]رام|تيلي?[جغق]رام|انستغرام|انستقرام|انستجرام|انستا|تويتر|فيس\s?بوك|الفيس|يوتيوب|تيك\s?توك|ديسكورد)`;
  return [
    // A subtitle or release site named with its domain ("== https://subscene.com ==", "Subtitrari-noi Team/www.subtitrari-noi.ro").
    /\b(?:subscene|subdl|yifysubtitles|yts-subs|subsource|subf2m|subtitr[aă]ri-noi|subdivx|argenteam|legendas\.tv|legendei|napiprojekt|titlovi|subs4free|subs4series|subtitulamos|tusubtitulo|subtitlecat|isubtitles|moviesubtitles|subtitlist|subscenter|ktuvit|wizdom|feliratok|titulky|undertexter|greeksubtitles|planetdp|turkcealtyazi|united4ever|rophim|phimmoi|xem\d*)\s*\.\s*(?:com|net|org|ro|info|tv|eu|se|gr|to|cc|io|me|vn|xyz)\b/i,
    /\bsubtitr[aă]ri-noi\b|^legende\s+conosco\b/i,
    // A line that is only a social, video or donation page link ("youtube.com/lorezika"); story screen text is a sentence.
    /^[-=~.:\s>|*«»]*(?:https?:\/\/)?(?:www\.)?(?:youtube\.com|youtu\.be|facebook\.com|fb\.com|fb\.me|instagram\.com|twitter\.com|x\.com|tiktok\.com|t\.me|telegram\.me|vk\.com|patreon\.com|ko-fi\.com|discord\.gg|discord\.com\/invite|boosty\.to|buymeacoffee\.com)\/\S+[-=~.:\s<|*«»]*$/i,
    // What is left of a cut link ("http://" on its own line).
    /^(?:https?:\/\/|www\.)\s*$/i,
    /^©\s*[\w-]+\.(?:com|net|org|tv|info)\b/i,
    // YIFY's banner in other languages ("Sitio oficial de películas de YIFY:", "Trang web phim YIFY chính thức:").
    /(?:sitio\s+oficial|site\s+oficial|site\s+officiel|offizielle\s+(?:web)?seite|sito\s+ufficiale|oficjalna\s+strona|trang\s+web)[^\n]{0,40}\byify\b|\byify\b[^\n]{0,40}(?:oficial|officiel|offiziell|ufficiale|chính\s+thức)/i,
    /\biptv\b[^\n]{0,60}(?:www\.|https?:\/\/|\b[\w-]+\.(?:com|net|cat|bz|tv|me|io)\b)|(?:best|top|cheap(?:est)?)\s+iptv\s+(?:provider|service|subscription)/i,
    // Vietnamese voice-over and translation-service banners.
    /thuyết\s+minh\s+(?:được\s+)?thực\s+hiện\s+bởi|nhu\s+cầu\s+dịch\s+thuật|vui\s+lòng\s+liên\s+hệ[^\n]{0,80}(?:@|\+\d)/i,
    // "Follow us on Twitter" in other languages.
    /^(?:e\s+|y\s+|et\s+|und\s+)?(?:siga-?nos|sigam-?nos|s[ií]ganos|s[ií]guenos|suivez-?nous|folgt\s+uns|folge\s+uns|seguici|seguiteci|obserwuj(?:cie)?\s+nas|bizi\s+takip\s+edin|takip\s+edin|подписывайтесь|следите\s+за\s+нами|volg\s+ons|følg\s+os|följ\s+oss|theo\s+dõi\s+chúng\s+tôi|ikuti\s+kami)\b[^\n]{0,40}(?:twitter|facebook|instagram|telegram|youtube|tiktok|discord|vk\b|x\b|sitio|site|página|pagina|page|seite|canal|channel|kanal|канал|телеграм|ВК)/i,
    // Arabic forum pages ("منتديات الإقلاع", "فريق منتديات ستار تايمز للترجمة", "عمل حصري لمنتديات مسومس").
    /^(?:فريق\s+)?منتديات\s+[\p{L}\s]{2,30}?(?:\s+لل?ترجم[ةه])?$/u,
    /^["“«]?\s*(?:فريق\s+)?["“«]?\s*منتديات\s+[\p{L}\s]{2,30}?\s+لل?ترجم[ةه]\s*["”»]?$/u,
    /منتديات\s+[^\n]{2,40}\s+-?\s*قس[ـ]*م\s|(?:تابعوا|تفضلوا\s+ب?\s*زيار[ةه])\s+تغطي(?:ت|ة|ه)|حصري\s+ل\s*(?:منتديات|موقع)|مقدم[ةه]\s+لجميع\s+اصدقائنا(?:\s+من\s+كل\s+المنتديات)?/,
    // Telegram, Instagram and blog promos ("للمزيد من الأعمال تابعوا قناة التليغرام", "تابعونا عبر مواقع التواصل").
    // Speech says "تابعوني على تيك توك" too: only a channel or "social media" makes it the translator's promo.
    new RegExp(String.raw`(?:تابعو(?:نا|ا)|زورو(?:نا|ا))\s+(?:(?:عبر|على|في)\s+)?(?:مواقع\s+التواصل|قنا(?:ة|ه|تنا)\s+(?:ال)?${social})`),
    /^(?:لل|ل)مزيد\s+من\s+(?:ال)?(?:اعمال|حلقات|افلام|مسلسلات|انميات|انمي|ترجمات)\s+(?:تابعو(?:نا|ا)|زورو(?:نا|ا))/,
    new RegExp(String.raw`(?:روبوت|بوت)\s+(?:ال)?${social}\s+(?:ال)?خاص\s+بنا|زورو(?:ا|نا)\s+مدونت(?:ي|نا)|لا\s+تنسوا\s+زيارتنا`),
    // Persian subtitle-site and channel banners ("« زیرنویس پارسی اختصاصی مارول ریپورتر »").
    /زیرنویس\s+(?:فارسی|پارسی)\s+(?:اختصاصی|از|توسط)|زیرنویس\s+اختصاصی|(?:ترجمه|زیرنویس)\s+(?:و\s+(?:زیرنویس|ترجمه)\s+)?توسط\s*[:：]?|کانال\s+تلگرام|(?:سایت|کانال)\s+ما\s+(?:را\s+)?(?:دنبال|عضو)/,
  ];
}
/** Credit words in other languages (pt, es, fr, de, it, pl, tr, ru, nl, nordic, cs/sk, hu, el, ro, sr/hr, bg/uk, he,
 *  fa, zh, ko, vi, id/ms), from the same 2026-12-04 scan. */
const FOREIGN_CREDIT_WORD=String.raw`(?:legendas?|legendado|legendagem|tradu[cç][aã]o(?:\s+e\s+(?:revis[aã]o|adapta[cç][aã]o|sincronia|legendas?))?|traducci[oó]n(?:\s+y\s+(?:subt[ií]tulos|adaptaci[oó]n|sincronizaci[oó]n))?|subt[ií]tulos|subtitulado|subtitulaci[oó]n|sous-titres|sous-titrage|traduction(?:\s*,\s*adaptation)?|untertitel|[üu]bersetzung|napisy|t[łl]umaczenie|przek[łl]ad|[çc]eviri(?:\s+ve\s+alt\s*yaz[ıi])?|alt\s*yaz[ıi]|terc[üu]me|перевод|субтитры|sottotitoli|traduzione|ondertiteling|vertaling|undertekster|[öo]vers[äa]ttning|k[äa][äa]nn[öo]s|tekstitys|titulky|p[řr]eklad|feliratok?|ford[ií]t[aá]s|υποτιτλισμ[οό]ς|μετ[αά]φραση|subtitrare|traducerea|traducere|prijevod(?:\s+titlova)?|prevod|превод|переклад|תרגום|כתוביות|زیرنویس|字幕|翻[译譯]|자막|번역|phụ\s+đề|biên\s+dịch|terjemahan|alih\s+bahasa|sarikata)`;
/** Past forms that take "by" ("Traducido por", "Übersetzt von", "Prevod by"). */
const FOREIGN_CREDIT_VERB=String.raw`(?:legendad[oa]|traduzid[oa]|traducid[oa](?:\s+y\s+sincronizad[oa])?|subtitulad[oa]|tradu(?:it|ite)|sous-titr[ée]e?|[üu]bersetzt|untertitelt|tradott[oa]|przet[łl]umaczy[łl]\w*|[çc]eviren|переведено|перевел[аи]?|vertaald|[öo]versatt|oversat|p[řr]elo[žz]il[aio]?|preveo|prevela|prevod|ford[ií]totta)`;
const FOREIGN_BY=String.raw`(?:por|pelo|pela|par|von|by|a\s+cura\s+di|door|bởi|oleh|توسط)`;
const FOREIGN_NAME=String.raw`[\p{L}\p{M}\p{N}_.@&'’()\-]+(?:[ \t]*[,/&|][ \t]*|[ \t]+)?(?:[\p{L}\p{M}\p{N}_.@&'’()\-:]+(?:[ \t]*[,/&|][ \t]*|[ \t]+)?){0,7}`;
/** A label in another language whose names follow on the next line ("Legenda:", "Tradução e Revisão:"). */
const FOREIGN_LABEL=new RegExp(String.raw`^(?:${FOREIGN_CREDIT_WORD}|${FOREIGN_CREDIT_VERB})(?:\s+${FOREIGN_BY})?\s*[:：]$`,'iu');
function CREDIT_LINES_20261204():RegExp[] {
  return [
    // "Tradução: Mário Menezes", "Çeviri: Cem İltir / twitter: @cemiltir", "Legenda - pia", "Tradução by: A, B, C!!"
    new RegExp(String.raw`^(?:${FOREIGN_CREDIT_WORD}|${FOREIGN_CREDIT_VERB})(?:\s+${FOREIGN_BY})?\s*[:：–-]\s*${FOREIGN_NAME}[,!]*$`,'iu'),
    // "Subtítulos por aRGENTeaM", "Prevod by Skajler", "LEGENDADO por stén, sincronia por MorettoJR"; a sentence stays.
    new RegExp(String.raw`^(?:${FOREIGN_CREDIT_WORD}|${FOREIGN_CREDIT_VERB})\s+${FOREIGN_BY}\s*[:：]?\s*(?!(?:favor|ejemplo|exemplo|exemple|beispiel|esempio|que|qu[eé]|mi|me|you)\b)${FOREIGN_NAME}[,!]*$`,'iu'),
    FOREIGN_LABEL,
    // "(Legenda: dannyfields da internet brasileira)", "[Tradução: X]"
    new RegExp(String.raw`^[([]\s*(?:${FOREIGN_CREDIT_WORD}|${FOREIGN_CREDIT_VERB})(?:\s+${FOREIGN_BY})?\s*[:：]\s*[^()[\]\n]{2,60}[)\]]$`,'iu'),
    /^phụ\s+đề(?:\s+tiếng\s+việt)?\s+(?:được\s+)?(?:thực\s+hiện|dịch)\s+bởi\s+\S/i,
    /^legendas?\s+brasileiras?$|^legenda\s+pelo\s+acesso\b/i,
    // A line of two or more handles ("@thetuunz // @Maubri84").
    /^(?:@[A-Za-z0-9_.]{3,30}[ \t]*(?:\/\/|[/|,&]|and|e|y|et|und)?[ \t]*){2,}$/,
    // An e-mail address of a free provider, with a name after it ("hussamroshan@gmail.com : حسام روشن",
    // "fuisaru @ HotMail.CoM", "npdv.indoheroes[at]yahoo.com").
    /^[^\s@]*[\w.+-]+\s*(?:@|\[at\])\s*(?:gmail|hotmail|yahoo|outlook|live|ymail|aol|icloud)\s*\.\s*(?:com|net|fr|co\.uk)\s*(?:[:：(|-][^.?!؟\n]{0,40})?$/i,
  ];
}
/** Addresses that are screen text in a story, not a release's signature: government, school and army sites and a few
 *  household names. A lookahead placed after a whole-line address pattern has seen "www" (so speech never scans it). */
const STORY_SITE=String.raw`(?![^\n]*\.(?:gov|mil|edu|int)(?:\.[a-z]{2})?\b)(?![^\n]*\b(?:google|wikipedia|amazon|apple|microsoft|youtube|nasa|fbi|cia|whitehouse|bbc|cnn|nytimes)\.(?:com|org|gov|co)\b)`;
/** Explicit attribution lines observed in the November 9 audit. These are removed line by line,
 * even outside the edge windows; a credit must never consume dialogue elsewhere in its cue. */
const EXPLICIT_CREDIT_LINES = [
  /^(?:re-)?sync(?:ed|hroni[sz]ed)?\s+(?:and\s+)?correct(?:ed|ions)?\s+by\s+\S/i,
  /^(?:ال)?ترجمة(?:\s*و\s*(?:ال)?مراجعة)?\s+بواسطة\s+\S/,
  /^تمت\s+الترجمة(?:\s+الى\s+\S+)?\s+بواسطة\s+\S/,
  /^ترجمة\s+الحوار\s+بواسطة\s*[:：]\s*$/,
  /^تم\s+تعديل\s+ترجمة\s+هذه\s+الحلقة\s+بواسطة\s+مستخدم\s+يوتيوب\s+\S/,
  // A colon and a short attribution, rather than arbitrary dialogue containing "translation".
  /^ترجمة\s*[:：]\s*[\p{L}\p{M}\p{N}_.@-]+(?:\s+[\p{L}\p{M}\p{N}_.@-]+){0,4}$/u,
  /^رجاء\s+دعمي\s+عل[ىي]\s+اليوتيوب\s+لاجل\s+استمراري\s+في\s+الترجمة(?:\s|$)/,
  ...CREDIT_LINES_20261111(),
  ...CREDIT_LINES_20261204(),
];
/** Credit shapes that still got through in a scan of 3,600 cached downloads (2026-11-11). Each is a whole line
 *  in a shape dialogue does not take ("Let's sync up.", "a Twitter panty-flasher" and "ترجمة" in speech stay). */
function CREDIT_LINES_20261111():RegExp[] {
  const mail=String.raw`[\w.+-]+@(?:yahoo|hotmail|gmail|outlook|live|msn|aol|ymail|windowslive|masrawy|icloud|rocketmail)\.[a-z.]{2,8}`;
  const handle=String.raw`[\w.@-]+`;
  return [
    // 1. sync and correction credits: "&", commas, "Sync by", "Synchro:", "Extracted & Re-sync By:"
    /^(?:re-?)?sync(?:ed|hro(?:ni[sz]ed)?)?\s*(?:&|and|,)\s*(?:(?:re-?)?correct(?:ed|ions?)|transcript)\s*(?:by\b|[:：])\s*[:：]?\s*\S/i,
    new RegExp(String.raw`^(?:${anyCase('re')}-?)?${anyCase('sync')}(?:${anyCase('ed')})?\s+${anyCase('by')}\s*[:：]?\s*(?!${LATIN_STOP})${handle}(?:\s+${handle})?(?:\s*,\s*${anyCase('correct')}(?:${anyCase('ed')}|${anyCase('ions')})\s+${anyCase('by')}\s+${handle}(?:\s+${handle})?)?[\s=~*-]*$`),
    /^synchro\s*[:：]\s*\S/i,
    /^extracted\s+(?:(?:&|and)\s*re-?sync(?:ed)?\s+)?by\s*[:：]\s*\S/i,
    /^ripped\s+(?:&|and)\s+synced\s+by\s+\S/i,
    /^translat(?:ed|ing)\s*(?:&|and)\s*(?:edited|synced|time\s+modifying)\s+by\s*[:：]?\s*\S/i,
    // 2. English caption-house cards
    /^closed[- ]captioned\s+by\s+\S/i,
    /^subtitles?\s*\((?:english\s*)?(?:sdh|cc)\)\s*[:：]\s*\S/i,
    /^visiontext\s+subtitles?\s*[:：]\s*\S/i,
    /^original\s+subtitles?\s+by\s+\S/i,
    /^subtitles?\s+translation\s+by\s*[:：]?\s*\S/i,
    new RegExp(String.raw`^subtitles?\s*[:：]\s*${handle}$`,'i'),
    /^english\s+sdh$/i,
    /\benglish\s+srt\s+subtitles\b/i,
    // 3. handles, mail addresses and profile links on a line of their own
    /^twitter(?:\s*x)?\s*[:：]\s*@?[\w.]+(?:\s+facebook\s*[:：]\s*[\w.]+)?$/i,
    new RegExp(String.raw`(?:^|\s)e-?mail\s*[:：]\s*[\w.+-]+@[\w-]+\.[\w.]+$`,'i'),
    new RegExp(String.raw`^(?=.{0,160}$)(?!.*\b(?:is|my|your|me|send|write|at|it's)\b)(?:\S+\s+){0,6}${mail}[\s*$A-Za-z_-]*$`,'i'),
    /^(?:https?:\/\/)?(?:www\.)?(?:facebook|fb|twitter|x|instagram)\.com\/[\w.-]+\/?$/i,
    /^(?=.{0,200}$).*\b[\w-]+\.blogspot\.com\b/i,
    /^https?:\/\/[\w.-]+\.[a-z]{2,6}\/?\s*=-/i,
    /^(?=.*(?:https?:\/\/|www\.|\.com\b)).*\bproudly\s+presents\s*$/i,
    // 4. site and forum banners
    new RegExp(String.raw`^(?:https?:\/\/)?(?=www\.)${STORY_SITE}www\.[\w-]+\.(?:com|net|org|co|tv|cc|info)\/?$`,'i'),
    /^morehdmovies\b/i,
    /\b(?:eqla3|arbcinema|cimaclub|awafim|arbwarez|my-subs)\.(?:com|tv|co|net)\b/i,
    /منتد[ىي]\s.{0,60}ستار\s*تايمز/,
    /^تم\s+(?:التنزيل|التحميل)\s+من(?:\s+(?:موقع\s+)?\S*(?:www\.|\.[a-z]{2,4}\b|rarbg|yify|yts)\S*.*)?$/i,
    // 5. Arabic translator cards
    /^ترجم[ةه]\s*و\s*(?:تعديل|تدقيق|مراجعة|تنفيذ|اعداد)\s*(?:[:：=|]\s*\S|["“«])/,
    /^ترجم[ةه]\s*\|\s*\S/,
    /^تمت\s+الترجم[ةه]\s+(?:في|فى)\s+معامل(?:\s|$)/,
    /^[A-Za-z0-9_.@-]+(?:\s+[A-Za-z0-9_.@-]+){0,2}\s*[:：,،]*\s*(?:ترجم[ةه](?:\s*و\s*(?:تنفيذ|اعداد|تعديل|تدقيق))?|تعديل\s+(?:ال)?توقيت|تمت\s+الترجم[ةه]\s+بواسطة)(?:\s*[:：]|\s*$|\s+[A-Za-z0-9_.@:\/-])/,
    /^قام\s+ب(?:الترجم[ةه]|التعديل|ضبط\s+(?:ال)?توقيت)\s*(?:[:：]|لهذه\s+النسخ[ةه])/,
    /^(?:ال)?اصلاح\s*و\s*(?:ال)?مزامن[ةه]\s+(?:بواسطة|من\s+قبل)/,
    /^ترجم[ةه]\s+الشارت(?:ين|ات|[ةه])(?:\s*[:：].*)?$/,
    /^ترجم[ةه]\s*\([^()\n]{2,40}\)\.?$/,
    /\(\(\s*ترجم[ةه]\s*[:：]/,
    /^\(?ترجم[ةه]\s*[:：]\s*\(/,
    /^ترجم[ةه]\s+حصري[ةه]\s+(?:ل|من(?:\s|$))/,
    /^تم\s+تعديل\s+(?:ال)?ترجم[ةه]\s+بواسطة/,
    /^(?:ال)?ترجم[ةه]\s*و\s*ضبط\s+(?:ال)?توقيت\s*[:：]/,
    /^فريق\s+\S+(?:\s+\S+)?\s+للترجم[ةه]\s*[:：]?\s*(?:يقدم(?:\s+لكم)?(?:\s.*)?)?$/,
    // official dubbing houses
    /^(?:تمت\s+)?(?:ال)?ترجم[ةه]\s+(?:بواسطة\s+)?(?:المؤسس[ةه]\s+العربي[ةه]\s+للانتاج|كابتيفيت\s+ارابيا|استوديو\s+\S+)/,
    // 6. the Netflix series card
    /^(?:مسلسلات|مسلسل|افلام|فيلم)\s+netflix(?:\s+(?:ال)?اصلي[ةه]?)?$/i,
  ];
}
const LINES_20261113=CREDIT_LINES_20261113();
const LINES_20261115=CREDIT_LINES_20261115();
/** Every 2026-11-15 shape needs one of these. */
const LINES_20261115_TOKEN=/\bby\b|تزامن|بواسطة|من\s+قبل|fb\s*\/|facebook\s*\/|edited|ترجم|تدقيق|مراجع|مزامن|توقيت|تعديل|زورون|مدون|شكر|sync|subs?\b|subs|fansub|anime|manga|blog|wordpress|translat|caption|modification|yyets|dvd4arab|\.info\b|[:：]/i;
/** A "<verbs> by <names>" credit. With only verbs speech uses too, the line also needs a credit's shape: "By" in
 *  capitals, a colon, two names joined, a handle ("ThreeSixes", "AL-Saied", "Milan_97") or one lowercase word that is not
 *  a plural ("actumaxime", "moob"; "Corrected by teachers" stays). "Corrected by Dad" and "Edited by Maxwell Perkins" stay. */
function byCredit(shape:RegExp,creditVerb:RegExp,join:RegExp):{test(text:string):boolean} {
  return {test(text){
    const m=shape.exec(text);
    if(!m)return false;
    const [,verbs,by,colon,names]=m as unknown as [string,string,string,string,string];
    if(creditVerb.test(verbs)||by!=='by'||colon||join.test(names))return true;
    return /[\d_@]|\p{L}[-.]\p{L}|\p{Ll}\p{Lu}|\p{Lu}{2}/u.test(names)||/^\p{Ll}{4,}$/u.test(names)&&!/s$/.test(names);
  }};
}
/** Shapes that still got through in a scan of 3,633 cached downloads (2026-11-15), each one a line no character says. */
function CREDIT_LINES_20261115():Array<{test(text:string):boolean}> {
  const latin=String.raw`[A-Za-z0-9_.@'-]+(?:\s+[A-Za-z0-9_.@'()-]+){0,3}`;
  const arabicName=String.raw`[\u0621-\u064a]+(?:\s+[\u0621-\u064a.]+){0,3}`;
  const domain=String.raw`(?:https?:\/\/)?(?:www\.)?[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|info|tv|me|cc|co|fr|tr|io)\b`;
  // One shape for every credit verb: "<verb(s)> by[:] <up to 4 names of up to 4 words, joined by & and , / +>".
  // Not when the first word after "by" makes a sentence (LATIN_STOP) or the line ends like one.
  // Verbs only a credit uses ("Synced by", "Subtitles by"), and verbs speech uses too ("Corrected by Dad",
  // "Edited by Maxwell Perkins", "Translated by Grandpa"): those need a credit's shape as well (see byCredit).
  const creditVerbs=['synchronised','synchronized','synched','synced','sync','synchro','ripped','subtitled','subtitles','subtitle','subs','corrections','captioned','captions','transcripts','transcript','retimed'];
  const speechVerbs=['translated','corrected','correction','edited','encoded','transcribed'];
  const verb=String.raw`(?:${anyCase('re')}-?)?(?:${[...creditVerbs,...speechVerbs].sort((a,b)=>b.length-a.length).map(anyCase).join('|')}|${anyCase('colored')}\s+${anyCase('hi')}|${anyCase('coloured')}\s+${anyCase('hi')})`;
  const token=String.raw`[\p{L}\p{N}_.@'’()\[\]-]+`,name=String.raw`(?!${LATIN_STOP})${token}(?:\s+${token}){0,3}`;
  const join=String.raw`\s*(?:&|\b${anyCase('and')}\b|,|\+|\/|\|)\s*`;
  const arabicVerb=String.raw`(?:ال)?(?:ترجم[ةه]|مزامن[ةه]|تدقيق|مراجع[ةه]|تنسيق|(?:تعديل|ضبط)\s+(?:ال)?توقيت)`;
  const arabicCardName=String.raw`(?!${ARABIC_STOP})(?:(?:د|م)\s*\.\s*|(?:ال)?(?:دكتور|مهندس)\s+)?(?!ال)[\p{L}\p{N}_.@'-]+(?:\s+(?![&!-])[\p{L}\p{N}_.@'-]+){0,3}`;
  const arabicCardJoin=String.raw`\s*(?:&|!|،|,|\+|\/|\||-|\sو\s*)\s*`;
  const creditName=String.raw`(?!${ARABIC_STOP})${token}(?:\s+${token}){0,3}`,arabicJoin=String.raw`\s*(?:&|،|,|\+|\/|\||-|\sو\s*)\s*`;
  return [
    byCredit(new RegExp(String.raw`^(?=.{0,100}$)(?![^\n]*[.?!؟…,،;]$)(${verb}(?:\s*(?:,|&|${anyCase('and')}|\+|\/)\s*${verb}){0,3})\s+(${anyCase('by')})\s*([:：]?)\s*(${name}(?:${join}${name}){0,3})\s*$`,'u'),
      new RegExp(String.raw`(?:^|[^\p{L}])(?:${anyCase('re')}-?)?(?:${creditVerbs.map(anyCase).join('|')}|${anyCase('colored')}|${anyCase('coloured')})(?!\p{L})`,'u'),new RegExp(join)),
    // Arabic: "مزامنة: محمد علي", "تدقيق: محمد علي", "ترجمة: محمد & علي", "مزامنة بواسطة محمد و علي". "من قبل" needs a
    // colon: without one it is "by" in speech too ("مراجعة من قبل الطبيب").
    new RegExp(String.raw`^(?=.{0,100}$)(?![^\n]*[.?!؟…]$)${arabicVerb}(?:\s*و\s*${arabicVerb}|\s*و\s*(?:ال)?تعديل){0,3}\s*(?:[:：]|\sبواسطة\s*[:：]?|\sمن\s+قبل\s*[:：])\s*${creditName}(?:${arabicJoin}${creditName}){0,4}\s*$`,'u'),
    // Card labels that are words in speech too ("إعداد: محمد علي", "توقيت: محمد علي", "تحرير: محمد"): a colon only, and
    // no particle or pronoun after it ("تصحيح: وجدت بعض الادلة الجديدة" is said, prod 2026-12-22).
    new RegExp(String.raw`^(?=.{0,100}$)(?![^\n]*[.?!؟…]$)(?:ال)?(?:اعداد|توقيت|تعديل|تصحيح|تحرير|تنقيح|استخراج|سحب)(?:\s*و\s*(?:${arabicVerb}|(?:ال)?(?:اعداد|توقيت|تعديل|تصحيح|تحرير|تنقيح|استخراج|سحب))){0,3}\s*[:：]\s*(?![\p{N}])${LABEL_NOT_SPEECH}${creditName}(?:${arabicJoin}${creditName}){0,4}\s*$`,'u'),
    // "ترجمة وتعديل محمد النعيمي & د.علي طلال & فؤاد الخفاجي": the double heading followed straight by names (unsigned,
    // mid-film). A name does not start with "ال" ("ترجمة وتعديل النصوص"), except a title ("الدكتور علي").
    new RegExp(String.raw`^(?=.{0,120}$)(?![^\n]*[.?!؟…،,]$)ترجم[ةه]\s*و\s*(?:ال)?(?:تعديل|تدقيق|مراجع[ةه]|تنسيق|توقيت|اعداد|تنفيذ)\s+${arabicCardName}(?:${arabicCardJoin}${arabicCardName}){0,4}\s*$`,'u'),
    // A translation-language card and its sync line: "ترجمة إلى اللغة التركية و" / "التزامن ufukbaba"
    /^ترجم[ةه]\s+(?:الى|ل)\s*(?:ال)?لغ[ةه]\s+\S+(?:\s+و)?$/,
    /^(?:ال)?تزامن\s+[A-Za-z0-9_.@-]+$/,
    // 1. sync credits with a colon and a longer name: "Synced by: George Samir Gerges"; release resyncs
    new RegExp(String.raw`^(?:re-?)?synced\s+by\s*[:：]\s*${latin}\s*$`,'i'),
    /^(?:web[-\s]?dl|web[-\s]?rip|blu-?ray|hdtv)\s+(?:re-?)?sync(?:ed)?\s+(?:by\s+)?[\w.@-]+$/i,
    /^synced\s+with\s+subcake\b/i,
    /^captioning\s+(?:sponsored|provided|made\s+possible)\s+by\b/i,
    /^time\s+modification\s*[:：]/i,
    /^translated\s+by\s*[:：]\s*\S/i,
    /^(?:edited|re-?synced|edited\s*(?:&|and)\s*re-?synced)\s+by\s*[:：]\s*\S/i,
    /^(?:fb|facebook)\s*\/\s*[\w.]+(?:\s|$)/i,
    /^ترجم[ةه]\s*@\s*translated\s+by\s*@?$/i,
    /\byyets\.net\b|\bdvd4arab\b|\bover-blog\.com\b|\b[\w-]+\.wordpress\.com\b/i,
    // 2. fansub and subtitle-site domains ("ArabicSubs.com", "H-fansubs.com", "manga-sekai.com", "www.sub-way.fr")
    new RegExp(String.raw`(?:^|[\s(\[|~=-])(?:https?:\/\/)?(?:www\.)?[\w-]*(?:subs?|fansubs?|anime|manga)[\w-]*\.(?:com|net|org|info|tv|me|cc|fr|tr)\b`,'i'),
    // 3. "visit us" lines with a site or page: "Www.Suzaku-V.Info :زورونا للمزيد من اعمالنا", "زوروني بالمدونة الخاصة بترجماتي"
    /زورون[يا]\s+(?:ب|على\s+|في\s+)?(?:ال)?(?:مدون|صفح|قنا|موقع)|زورونا\s+للمزيد|^blog\s*[:：]/,
    new RegExp(String.raw`${domain}\s*[:：]\s*(?:مدونت[يا]|مدونتنا|موقعنا|موقعي|صفحتي|صفحتنا|قناتي|قناتنا)\s*$`,'i'),
    /^(?:النص|السكربت)\s*[:：]\s*[\w.-]+\.(?:net|com|org)$/,
    // 4. right-to-left cards that put the label last: "Sato :تدقيق", "@Shadow95subs :تويتر", "CAPA & جوج :ترجمة وتدقيق"
    new RegExp(String.raw`^@?${latin}\s*[:：]\s*(?:تدقيق|مراجع[ةه]|تعديل|تويتر|انستقرام|انستغرام|انستا|فيسبوك|فيس\s?بوك|تليجرام|تلجرام)$`),
    /[:：]\s*ترجم[ةه]\s*و\s*(?:تدقيق|تعديل|مراجع[ةه])$/,
    // 5. Arabic card lines: headings that end in "بواسطة", thanks to the translator, "presented by" team lines
    // "من قبل" is also "before" ("عند مراجعة ملفات قضاياهم من قبل", "لم أرَ هذا التعديل من قبل"): there the credit
    // word must open the line, and a negation means speech.
    /^(?!.*(?:^|\s)(?:لم|لا|لن|ما)\s)(?=.*(?:ترجم|تعديل|توقيت|مزامن|تدقيق|مراجع|تترات))[^.?!؟…،,]{0,80}\sبواسطة\s*[:：]?$/,
    MIN_QABL_HEADING,
    /^مع\s+(?:جزيل\s+)?الشكر\s+(?:لل|الى\s+(?:ال)?)مترجم/,
    /(?:ال)?ترجم[ةه]\s+مقدم[ةه]\s+(?:لكم\s+)?(?:من|بواسطة)|(?:ال)?ترجم[ةه]\s+لصالح\s+(?:ال)?فريق/,
    /ترجم[ةه]\s*\(?\s*copyright\b/i,
    /(?:التدقيق|المراجع[ةه])\s+لل?ترجم[ةه]/,
    /^(?:تدقيق|مراجع[ةه](?:\s+نهائي[ةه])?(?:\s*و\s*تعديل)?)\s*[:：]\s*[A-Za-z0-9_.@-]+(?:\s+[A-Za-z0-9_.@-]+){0,2}$/,
    /^تعديل\s+و\s*مزامن[ةه]\s+(?:ال)?توقيت\s*[:：]/,
    /مزامن[ةه]\s*[،,]?\s*تم\s+تصحيحها\s+بواسطة/,
    // 6. a Latin signature before the credit: "MAX PAiN .قام بالترجمة: …", "Aimad Beddouza ترجمة عماد بدوزة"
    new RegExp(String.raw`^${latin}\s*[.:：,،]*\s*قام\s+ب(?:الترجم[ةه]|التعديل|المراجع[ةه]|ضبط\s+(?:ال)?توقيت)\s*[:：]`),
    new RegExp(String.raw`^[A-Za-z]+(?:\s+[A-Za-z]+){0,2}\s+ترجم[ةه]\s+${arabicName}$`),
  ];
}
const LINES_20261116=CREDIT_LINES_20261116();
/** Every 2026-11-16 shape needs one of these. */
const LINES_20261116_TOKEN=/heat\s*down|pepars|egy\s*translator|titrafilm|transperfect|fast\s+titles|visiontext|captionmax|sky\s*access|subtit|translat|sync|correct|encode|repair|extract|ripped|preuzeto|gabung|cardroom|filetranslator|donate|viki\.com|irc\.|www|@|©|ترجم|مترجم|توقيت|مزامن|تايبست|استخراج|سحب|المستخدمين|استمتعت|مشاهد|متابع|حقوق|حصر|لمزيد|احدث|لطلب|تنزيل|تحميل|موقع|منتد|قنا[ةه]|زور|اهداء|انتظرونا|تلگرام|اینستاگرام|ترجمه|بررسی|west\w*\s+art|[:：]/i;
/** Shapes that still got through in a scan of 3,573 prod downloads fetched since the 95f3074 deploy (2026-11-16),
 *  English ones included: those are AI sources, and a credit left in one comes back translated into Arabic. */
function CREDIT_LINES_20261116():RegExp[] {
  const latin=String.raw`[A-Za-z0-9_.@'-]+(?:\s+[A-Za-z0-9_.@'()-]+){0,3}`;
  const deco=String.raw`[™»«☆★✦⟡♥|\s]`;
  return [
    // 1. download sites, apps and gambling ads, wherever they are
    // HeatDown is a download site; "turn the heat down" is speech: only the name alone on its line, or its address.
    /^[-=~.:\s>]*heat\s*down(?:\.com)?[-=~.:\s<]*$|\bheatdown\.com\b|^pepars\b|\begy\s*translator\b/i,
    /\banimanga\.gen\.tr\b|\bmovieddl\b|\bforom\.com\b|\bsous-titres\.eu\b|\buksubtitles\.ru\b|\bmissax\.com\b|\bfilmkio\b|\b4us\.tv\b/i,
    /^[-=~.:\s>]*(?:for\s+)?(?:www\s*\.\s*)?addic7ed\s*\.\s*com[-=~.:\s<]*$|\bopen-subtitles\b|simplefiletranslator|support\s+us\s+and\s+donate|^gabung\s+sekarang\b|\bamericascardroom\b|\bwest\w*\s+art\s+tv\b|@\s*viki\.com\b|@irc\.[\w-]+\.net\b|^[-=~.:\s>*]*preuzeto\b[^?؟]*$/i,
    // a line that is only a web address ("www. addic7ed .com", "-=www.ydy.com/bbs=-", ".:: FilmKio.Com ::."), not
    // screen text in the story ("www.fbi.gov")
    new RegExp(String.raw`^[-=~.:\s>]*(?=www)${STORY_SITE}(?:www\s*\.\s*)[\w-]+(?:\s*\.\s*[\w-]+)+(?:\/\S*)?[-=~.:\s<]*$`,'i'),
    // a line that is only an e-mail address, decoration allowed ("::nlsinh@gmail.com::", "[r3mi_mk@wp.pl]")
    /^[^\s@]*[\w.+-]+@(?:gmail|hotmail|yahoo|outlook|live|ymail|aol|icloud|protonmail|proton|skype|wp|iboon|mail)\.(?:com|net|pl|me|ru)[\])}:<>=~|]*$/i,
    // OpenSubtitles' banner after machine translation; site promos in Arabic
    /(?:ساعد|مساعد[ةه])\s+(?:ال)?مستخدمين\s+(?:ال)?اخرين\s+(?:في\s+|على\s+|ل)?اختيار\s+افضل\s+(?:ال)?ترجمات/,
    /^لتحميل\s+(?:ال)?ترجمات\s*[،,]?\s*يرجى|^هل\s+تريد\s+ترجمات\s+لاي\s+فيديو|^قم\s+بتنزيل\s+(?:ال)?افلام/,
    /^للحصول\s+على\s+احدث\s+(?:ال)?(?:اصدارات|افلام|مسلسلات)|^لمشاهد[ةه]\s+احدث\s+(?:ال)?(?:افلام|مسلسلات)|^لمزيد\s+من\s+(?:ال)?ترجمات|^لطلب\s+(?:ال)?ترجمات/,
    /زور(?:وا|ا|و|ونا)\s+صفحت(?:ي|نا)|لا\s+تنس[ىي]?\s+زيارتنا|^مقدم[ةه]\s+من\s+موقع\s+\S|قنا[ةه]\s+(?:ال)?ترجم[ةه]\s*[:：]?\s*\S|^\S+\.(?:team|com|net)\s+من\s+موقع$|(?:ال)?ترجم[ةه]\s+تقديم\s+موقع/i,
    // 2. studio and fansub credits in English
    /^subtitling\s*[:：]\s*\S|^subtitling\s+[A-Z][A-Z0-9 .&-]+$|^visiontext\s+subtit|\bcaptionmax\b|\bsky\s+access\s+services\b|\btitrafilm\b|\btransperfect\s+media\b|\bfast\s+titles\s+media\b/i,
    /^[Ss]ubtitles\s*[:：]\s*[A-Z][\w.'-]*(?:\s+[A-Z][\w.'-]*){0,3}$/,
    /^\S+\s+ل\s+addic7ed\.com\.?$|مزامن[ةه]\s*[،,]\s*صححها\s+\S|^حصري[اً]?\s+(?:على|علي|ل)\s*(?:موقع|منتد)/i,
    /ان\s+(?:تكون\s+)?(?:ال)?ترجم\S*\s+(?:قد\s+)?(?:حازت|نالت)/,
    /^translation\s*[:：]\s*\p{Lu}[\p{L}.'-]*(?:\s+\p{Lu}[\p{L}.'-]*){1,3}$/u,
    /^(?:original\s+)?(?:re-?)?sync(?:ed)?\s+by\s+\S+(?:\s+\S+)?\s*[-–|]\s*correct(?:ed|ions?)\s+by\s+\S+$/i,
    /^original\s+(?:re-?)?sync(?:ed)?\s+by\s+[\w.@-]+$/i,
    /^\(?re-?sync(?:ed)?\s+by\s*[:：]?\s*["“]?[\w.@-]+["”]?\)?$/i,
    /^(?:tl|tlc|encode|encoding|typeset|ts|timing|kfx|qc)(?:\s*(?:,|&|and)\s*(?:tl|tlc|encode|encoding|typeset|ts|timing|kfx|qc))+\s*[:：]\s*\S+$/i,
    /^translated\s+into\s+\w+\s+by\s*[:：]?|^repair\s+and\s+synchroni[sz]ation\s+by\b|^sync\s*(?:&|and)\s*corrections?\b|^extracted\s*(?:&|and)\s*re-?sync(?:ed)?\s+by\b|^subtitles\s*[-–]\s*ripped\b/i,
    /^(?=.*©).*\bsync(?:ed)?\s+for\b/i,
    /^all\s+rights?\s+reserved\s*©/i,
    // 3. Arabic credit cards that put the name first or in decoration
    new RegExp(String.raw`[:：]\s*(?:ترجم[ةه]\s*و\s*(?:انتاج|تنفيذ)(?:\s*و\s*\S+)?|استخراج\s*و\s*(?:مزامن[ةه]|تعديل))$`),
    new RegExp(String.raw`^${deco}*(?:بترجم[ةه]\s*و\s*(?:تدقيق|مراجع[ةه])|ترجم[ةه]\s*و\s*(?:تنفيذ|انتاج))${deco}*$`),
    // "|| Blayzie-Bone & CheeTaH ترجمة||", "||| DISNEY+ ترجمة |||", "☆ ترجمة - محمد الدليمي ☆", "⟡ مترجم : احسان ⟡"
    new RegExp(String.raw`^[™»«☆★✦⟡♥|]{1,3}\s*[^™»«☆★✦⟡♥|]{0,50}(?:ترجم|مترجم|توقيت|مزامن)[^™»«☆★✦⟡♥|]{0,50}\s*[™»«☆★✦⟡♥|]{1,3}$`),
    /^(?:disney\+?|netflix|osn)\s*ترجم[ةه]$/i,
    /^[A-Za-z][\w.&+-]*(?:\s+[\w.&+-]+){0,4}\s+ترجم[ةه]$/,
    new RegExp(String.raw`^${latin}\s*[:：]?\s*(?:(?:ضبط|تعديل)\s+)?(?:ال)?توقيت(?:\s+لهذه\s+النسخ[ةه]|\s+الكارا\S*)?$`),
    /^[A-Za-z0-9_.@ -]{1,30}\s*[:：]\s*(?:(?:op|ed)\s+)?ترجم[ةه]$/i,
    /^(?:توقيت(?:\s*و\s*\S+)?|ترجم[ةه]\s+نهاي[ةه]\s+(?:ال)?حلقات|ترجم[ةه]\s+(?:ال)?شار[ةه])\s*[:：]\s*[A-Za-z0-9_.@-]+$/,
    // "((ترجمة: عماد عبدالله))", "((M-EnC :اعادة ضبط التوقيت))"; a sign in the story ("((مكتب الترجمة))") has no colon.
    /^\(\((?=.*[:：]).*(?:توقيت|ترجم).*\)\)$/,
    /تايبست/,
    /^(?:تقسيم|اعداد|ضبط)\s+و\s*.{0,30}(?:ال)?ترجم[ةه]\s*[:：]/,
    /^تعديل\s+(?:ال)?وقت\s+و\s*(?:ال)?ترجم[ةه]$/,
    /^@?من\s+قبل\s*[:：]\s*[A-Za-z0-9_.@-]+$/,
    /^\(?ترجم[ةه]\s*[:：]\s*\(?\s*د\s*\./,
    /^ترجم[ةه]\s*و\s*(?:تعديل|دبلج[ةه])\s*[:：]?\s*(?:د\.?\s*|دكتور\s+)\S/,
    /^ترجم[ةه]\s*[-–]\s*[A-Za-z]/,
    /^ترجم[ةه]\s*"\s*[A-Za-z][\w .]+"\s*ترجم[ةه]$/,
    /^ترجم[ةه]\s+"?اسم"?\s+\S/,
    // machine-translated studio credits: "ترجمة الترجمة بواسطة: …", "ترجمة العنوان الفرعي: …", "الترجمة الاصلية: …"
    /^ترجم[ةه]\s+(?:ال)?(?:ترجم[ةه](?:\s+(?:ال)?نصي[ةه])?|عنوان\s+(?:ال)?فرعي|افلام)\s*(?:بواسطة)?\s*[:：]/,
    /^ترجم[ةه]\s+(?:ال)?نص\s+(?:الى|ل)\s*\S+\s*[:：]/,
    /^(?:ال)?ترجم[ةه]\s+(?:ال)?اصلي[ةه]\s*[:：]\s*\S/,
    /^العنوان\s+الفرعي\s+(?:هو\s+ترجم[ةه]|(?:ال)?مزامن[ةه])/,
    /^ترجمات\s+(?:بواسطة\s+\S|من\s+شرك[ةه])|^[*\s]*ترجمات\s+بواسطة\s+\S/,
    /^(?:طبعت\s+)?(?:ال)?ترجم[ةه]\s+(?:في\s+)?استو?د[يو]|^تمت\s+(?:ال)?ترجم[ةه]\s+في\s+استو?ديو/,
    // "المترجم: name", not a speaker label ("المترجم: اه ،", an interpreter in the film) or a translator's note
    // ("المترجم: (ريكو) تعني قضايا الجريمة المنظمة"): a name of up to four words, no sentence or bracket (prod 2026-12-20).
    new RegExp(String.raw`^"?(?:ال)?مترجم\s*[:：]\s*(?!${ARABIC_STOP}|(?:اه|اوه|ايه|امم?|هاه|حسنا|نعم|كلا|لا|انه|انها)(?:\s|$|[،,.!?؟…]))[^\s.،,?!؟…()]+(?:\s+[^\s.،,?!؟…()]+){0,3}\s*["”»]?$|^مترجم\s+(?:ال)?(?:فيلم|مسلسل|حلق[ةه])\s+\S|^[\w.@ -]+[:：]\s*مترجم$`),
    /^قام\s+ب(?:ترجم[ةه]|سحب)\s+(?:هذا\s+(?:ال)?(?:فيلم|مسلسل)|(?:ال)?ترجم[ةه])$|^سحب\s+(?:ال)?ترجم[ةه]\s+[A-Za-z0-9_.@-]+$/,
    /^تمت?\s+تعديل\s+(?:ال)?ترجم[ةه]\s+(?:بوسط[ةه]|بواسط[ةه])|^تم\s+تعديل\s+(?:ال)?ترجم[ةه]\s+لتتناسب|^تم\s+تحسين\s+توقيت\s+هذه\s+(?:ال)?ترجم|^تم\s+استخراج\s+و\s*تعديل\s+(?:ال)?ترجم/,
    /تمت\s+(?:ال)?ترجم[ةه]\s+من\s+طرف|^\(?\s*تمت\s+(?:ال)?ترجم[ةه]\s+بواسط[ةه]/,
    /^(?:==\s*)?تمت\s+(?:ال)?مزامن[ةه]\s+و\s*تصحيح\S*\s+(?:بواسطة|من\s+قبل)|^تمت\s+مزامنتها\s+و\s*تصحيحها\s+(?:بواسطة|من\s+قبل)|^(?:ال)?مزامن[ةه]\s+و\s*(?:ال)?تصحيحات\s+(?:ال)?اصلي[ةه]\s+(?:بواسطة|من\s+قبل)/,
    /^اعاد[ةه]\s+(?:ال)?مزامن[ةه]\s+و\s*(?:ال)?تحرير/,
    /ترجم[ةه]\s+انمي\s+ويب|^فريق\s+\S+(?:\s+\S+)?\s+لترجم[ةه]\s+(?:ال)?انمي|^ترجمات\s+سمك[ةه]\s+بابل$|ترجم[ةه]\s+احترافي[ةه]\)?$/,
    // 4. sign-offs about the translation itself (a plain "I hope you enjoyed it" is dialogue and stays)
    /(?:تكون|تنال)\s+(?:ال)?ترجم\S*\s+(?:قد\s+)?(?:حازت|نالت|موفق|اعجاب|رضا)|تنال\s+ترجمت[يى]|استمتعت(?:م|وا)\s+ب(?:ال)?ترجم|استمتعتم\s+بمشاهد[ةه]\s+ممتع[ةه]/,
    /^تمنيات[يى]\s+لكم\s+بمشاهد[ةه]\s+ممتع[ةه]|^\(\s*مشاهد[ةه]\s+ممتع[ةه]\s*\)$|^اتمنى\s+لكم\s+متابع[ةه]\s+ممتع[ةه]/,
    /^نرجو\s+ان\s+تكونوا\s+قد\s+استمتع\S*\s+ب(?:ال)?موسم|^انتظرونا\s+(?:في|فى)\s+(?:ال)?موسم/,
    /^صاحب\s+هذه\s+(?:ال)?ترجم[ةه]|حقوق\s+(?:هذه\s+)?(?:ال)?ترجم[ةه]\s+محفوظ|جميع\s+الحقوق\s+محفوظ[ةه]\s+لموقع|الحقوق\s+المتعلق[ةه]\s+ب(?:ال)?ترجم/,
    /ترجم[ةه]\s+حصر\S*\s+(?:فقط\s+)?(?:لصالح|ل|على|لمنتد)|بالترجم[ةه]\s+(?:ال)?حصري[ةه]|وبترجمتنا|^اهداء\s+(?:الى\s+)?(?:ال)?مترجم/,
    // 5. Persian fansub cards (AI sources): team, Telegram and Instagram lines
    // ("عکسهاتون همه جای اینستاگرامه" and "در اینستاگرام خود؟" are speech: the app name alone is not enough)
    /(?:تلگرام|اینستاگرام)(?=[^?؟]*$).*?(?:کانال|ای\s*دی|آی\s*دی|پیج|دنبال\s+کنید|فالو|عضو|جوین|@|[:：]|\.com|t\.me)|(?:کانال|ای\s*دی|آی\s*دی|پیج|دنبال\s+کنید|فالو|عضو|جوین|@)[^?؟]*(?:تلگرام|اینستاگرام)[^?؟]*$|کاری\s+از\s+تیم|^بررسی\s+ترجمه/,
  ];
}
/** Every 2026-11-13 shape needs one of these: dialogue lines without them skip the group (a 40,000-cue file stays fast). */
const LINES_20261113_TOKEN=/ترجم|اصدار|انجليزي|بيكسلوجيك|بكسلي|pixelogic|iyuno|\bsdi\b|ميدل\s+ايست|ميديا|توقيت|سينمانا|[:：@©]|piratebay|t\.me\/|sub-text|https?:/i;
/** Shapes that still got through in a scan of 3,978 cached downloads (2026-11-13), after conversion as served. */
function CREDIT_LINES_20261113():RegExp[] {
  return [
    // 1. official vendor cards (Netflix/Prime): "ترجمات: وسائل الإعلام بيكسلوجيك", "الإنجليزية إس دي إتش", "أس.دي.آي ميدل إيست، لبنان"
    /^(?:ال)?ترجمات(?:\s*\((?:ال)?انجليزي[ةه]\s*(?:sdh|cc)\))?\s*[:：]\s*\S/i,
    /^(?:ال)?انجليزي[ةه]\s+(?:اس\s+دي\s+اتش|sdh)$/i,
    /^(?:وسائل\s+(?:ال)?اعلام\s+بيكسلوجيك|(?:ال)?وسائط\s+(?:ال)?بكسلي[ةه]|pixelogic(?:\s+media)?|iyuno(?:[-\s]sdi)?(?:\s+group)?|sdi\s+media(?:\s+\S+){0,2}|اس\.?\s*دي\.?\s*اي\.?\s+(?:ميدل\s+ايست|ميديا).*)[.\s]*$/i,
    // 2. half a split card: "NETFLIX : الترجمة", "OSN : الترجمة" (the timing half is removed elsewhere)
    /^[A-Za-z0-9+&. ]{2,24}\s*[:：]\s*(?:ال)?ترجم[ةه]$/,
    // 3. Arabic translator lines in other spellings
    /^(?:ال)?ترجم[ةه]\s+مستخرج[ةه]\s+من\s+\S/,
    /^استخرج(?:ت)?\s+(?:ال)?ترجم[ةه]\s+(?:بواسطة|من\s+قبل)/,
    /^تمت?\s+(?:ال)?ترجم[ةه](?:\s+الى\s+\S+)?\s+بواسطة\s*[:：]?\s*[^\s:：]/,
    /^(?:ال)?ترجم[ةه]?(?:\s+(?:ال)?اصلي[ةه])?\s+من\s+قبل\s*(?:[:：].*)?$/,
    /^ترجم(?:ها|ه)\s+لكم\s+\S/,
    /^(?:ال)?ترجم[ةه]\s*و\s*(?:ال)?انتاج\s*[:：]/,
    /تعديل\s+(?:ال)?توقيت\s+لي?تناسب\s+(?:ال)?ترجم[ةه]/,
    /^[\w.@-]+\s*\*\s*تعديل\s+(?:ال)?توقيت\s*\*/,
    /^سينمانا\s+شبكتي/,
    // 4. social handles, pages and channel links on a line of their own
    /^(?:l{1,2}\s*)?(?:twitter|x|facebook|fb|instagram|insta|telegram|tiktok|youtube|snapchat)\s*[:：]\s*@?[\w.]+(?:\s+@?[\w.]+){0,2}(?:\s*l{1,2})?$/i,
    /^ترجم[ةه]\s*[:：]?\s*@\w+(?:\s*(?:و|&)\s*@\w+)*$/,
    /هذا\s+(?:ال)?اصدار\s+مقدم\s+لكم/,
    /^[:：]?\s*ترجم[ةه]\s+(?:ال)?شار[ةه]\s+(?:ال)?(?:بداي[ةه]|نهاي[ةه])\s*[:：]?$/,
    /^(?:like|follow|join|subscribe\s+to)\s+(?:me|us|my|our)\b.{0,40}@\w/i,
    /^تابع(?:وني|ونا|وا|ي)?\s+(?:قناتي|قناتنا)\s+على\s+.{0,30}@\w/,
    /^@{2,}.*@{2,}$/,
    /^[[(\s]*©\s*(?:by\s*[:：]?\s*)?[A-Za-z][\w.-]*\s*$/i,
    /thepiratebay\.|\bt\.me\/|\bsub-text\.me\b/i,
    // 5. sync credits with a colon, shareware banners and links that open a line
    /^(?:re-?)?sync(?:ed|hro)?\s*[:：]\s*\S/i,
    /^synchroni[sz]ation\s*[:：]\s*\S/i,
    /^subtitles?\s*[:：]\s*[\w.-]+\.(?:com|net|org|tv)\b/i,
    /^script\s*[:：].*\([\w.-]+\.(?:com|net|org)\)\s*$/i,
    // a link alone on its line, or the old shareware shape "http://x.sf.net - what it does"
    /^[-=\s]*https?:\/\/\S+(?:\s+-\s+.*)?$/i,
    /^e-?\s*mail\s*[:：]?\s*[\w.+-]+@[\w-]+\.[\w.]+$/i,
  ];
}
/** Inside the credit windows only. Shapes left over in a scan of 3,293 cached downloads on 2026-12-02 (after stripAds):
 *  signatures written name-first ("Mr-Tea :سحب وتعيدل"), role lists ("ترجمة، توقيت، تدقيق، مراجعة: iTesla"),
 *  sign-offs, social pages, spaced links and machine-translated credits. Text is plainText() (no diacritics/tatweel). */
const LEAD=String.raw`^[\s:：.،,"“«(\[*~=|-]*`;
const ROLE=String.raw`(?:ال)?(?:ترجم[ةه]|تعريب|تعديل|تعيدل|توقيت|تدقيق|مراجع[ةه]|تنقيح|استخراج|سحب|ضبط|مزامن[ةه]|تحرير|تنسيق|توفير)`;
const ROLE_TAIL=String.raw`(?:\s+(?:ال)?(?:خام|ترجم[ةه]|توقيت|وقت|اصلي[ةه]|لغوي[ةه]|نهائي[ةه]|شار[ةه]|بداي[ةه]|نهاي[ةه]|للنسخ[ةه]|سلسل[ةه]|مستخرج[ةه]))*`;
const ROLES=String.raw`(?:تمت?\s+)?${ROLE}${ROLE_TAIL}(?:\s*(?:[،,]|و)\s*${ROLE}${ROLE_TAIL})*`;
/** One everyday verbal noun with nothing after it is speech ("تمّ الضبط" = "Set." in Interstellar's last minutes, prod
 *  2026-12-20): as a credit it has a colon, a second job, "التوقيت" after it or a name. */
const BARE_JOB_WORD=/^(?:تمت?\s+)?(?:ال)?(?:ضبط|سحب|تحرير|تنسيق|استخراج|توفير|تعديل|تدقيق|مراجع[ةه]|تنقيح)\.?$/;
const EDGE_LINES_20261202:Array<{test(text:string):boolean}>=[
  // a Latin signature, then the work it did: "Mr-Tea سحب", "ilovetv :ترجمة وتنقيح", "b r k a n :تدقيق", "\"B-KING\" تم تعديل الوقت"
  new RegExp(String.raw`${LEAD}(?:[A-Za-z](?:\s[A-Za-z]){2,11}|[A-Za-z0-9][\w.!$@/'-]*(?:\s+[A-Za-z0-9][\w.!$@/'-]*){0,3})["”»]?\s*[:：/|.]*\s*(?:تم\s+)?${ROLE}(?=\s|$|[:：،,/.]|و)(?![^\n]*[?؟!]$)`),
  // the work, then a name after a mark: "ترجمة، توقيت، تدقيق، مراجعة: iTesla", "ضبط التوقيت/ Alsharif", "ترجمه :: فهم", ": تعديل وتوقيت \N|| X ||"
  new RegExp(String.raw`${LEAD}${ROLES}\s*(?:[:：/|]+|\.{2,}|\\N|بواسطة|عن\s+طريق|بمعرف[ةه]\s*[:：]?|ل\s*[:：])\s*(?!${ARABIC_STOP})\S(?![^\n]*[?؟!.]$)`),
  // the work, then a Latin or @ name (maybe after an Arabic one): "تعديل الترجمة Zery3a", "ترجمة شريف @sharifUTD", "(ترجمة (سائد smcopra"
  new RegExp(String.raw`${LEAD}${ROLES}(?:\s+[("“«]?[ء-ي]+[)"”»]?){0,3}\s+[("“«]?[A-Za-z@][\w.@!$'-]*(?![^\n]*[?؟!]$)`),
  // only the work: ":تعديل", "مراجعة لغوية وضبط التوقيت", "تعديل توقيت ترجمة شبيه توم كروز الثاني" (two roles in a row)
  ((only:RegExp)=>({test:(text:string)=>only.test(text)&&!BARE_JOB_WORD.test(text.trim())}))(new RegExp(String.raw`${LEAD}${ROLES}[\s:：.]*$`)),
  new RegExp(String.raw`${LEAD}(?:تمت?\s+)?${ROLE}\s+(?:و\s*)?${ROLE}\s+(?:و\s*)?${ROLE}(?=\s|$)`),
  /ترجم[ةه]\s*\\N/,
  // sign-offs and notes from the translator
  /^[\s(]*مع\s+تحيات\s*["“«(]|مع\s+تحيات\s*$|^تقبلوا\s+تحيات/,
  /انتظروا\s+ترجمت|ترجمت[يى]\s+(?:ال)?قادم|ينال\s+(?:ال)?تعديل|ترجمت\s+(?:منها|منه|ما)\s+(?:قدر|استطع)/,
  /(?:ال)?حلق[ةه]\s+(?:ال)?قادم[ةه].{0,60}(?:بترجم[ةه]|مع\s+ترجم[ةه])/,
  /^ب?ترجم[ةه]\s*[:：]?\s*[A-Za-z@][\w.@!$'-]*$|^و?(?:ال[يى]|الى)\s+(?:ال)?حلق[ةه]\s+(?:ال)?قادم[ةه]/,
  /زورونا|زوروا\s+موقعنا|للمزيد\s+من\s+(?:ال)?ترجمات|لمزيد\s+من\s+(?:ال)?افلام/,
  /^تابع(?:وني|ونا)\s+على\s+(?:تويتر|فيس\s*بوك|الفيس|انستغرام|انستجرام|انستا|تي?لي?[غج]رام|التي?لي?[غج]رام|يوتيوب|تيك\s*توك)/,
  /ترجمات[يى]\s+خاص[ةه]|بقنا[ةه]\s+(?:ال)?تي?لي?[غج]رام/,
  /^و?حصري(?:ا)?\s+(?:على|ل)\s*\S|^@\w+\s+حصري/,
  /^قنا[ةه]\s+.{2,40}(?:ال)?سينمائي[ةه]/,
  /لا\s+(?:يجوز|احلل)\s+.{0,40}ترجم|ترجمت[يى]\s+على\s+(?:ال)?مواقع|جميع\s+الحقوق\s+محفوظ[ةه]\s+لصاحب/,
  /^اهداء\s+(?:الى|ل)\s*\S/,
  /\(?imdb\)?.{0,50}(?:تقييم|المرتب)|(?:تقييم|المرتب[ةه]).{0,50}imdb/i,
  // machine-translated credits ("Sync and corrections by …", "Subtitles by …" in Arabic words)
  /(?:ال)?(?:اصلاح|مزامن[ةه]|تصحيحات)(?:\s*و\s*(?:ال)?(?:اصلاح|مزامن[ةه]|تصحيحات))?\s+(?:بواسطة|عن\s+طريق)/,
  /مترجم[ةه]?\s+بواسطة|^ترجم[ةه]\s+(?:ال)?ترجم[ةه]\s+من\s+قبل|^تمت\s+ترجم[ةه]\s+\S+\s+بواسطة|^(?:ال)?تسمي[ةه]\s+(?:ال)?توضيحي[ةه]\s*[:：]|(?:ال)?تدقيق\s+(?:ال)?لغوي\s*[:：]?$|الترجمات\s+بواسطة/,
  // English
  // round 2 of the 2026-12-02 scan: halves of split cards, more sign-offs and site plugs
  /^بواسطة\s*[:：]?\s*[A-Za-z@][\w.@!$'-]*$|^بترجم[ةه]\s*(?:ل\s*)?[:：]|^ال[يى]\s+اللقاء\s+بترجم|بترجمات\s+اخر[ىي]\s+ل/,
  new RegExp(String.raw`${LEAD}(?:تمت?\s+)?${ROLE}\s+(?:ال)?ترجم[ةه]\s+[ء-ي]+(?:\s+[ء-ي]+){0,2}$`),
  /^(?:@[\w.]{3,30}\s*){2,4}$/,
  /^[\w.+-]+@[\w-]+\.[\w.]+$/,
  /تفضلوا\s+بزيارتنا|زيار[ةه]\s+مدونت[يى]|(?:لل|ل)مزيد\s+من\s+اعمال[يى]|مقدم\s+لكم\s+من\s+(?:طرف|قبل)|^فريق\s+\S+\s+للترجم[ةه]$/,
  /\bsubtitled\s+by\s+@\w+/i,
  /\b[\w-]+\.online\b/i,
  /^(?:[A-Za-z][\w.-]*\s*\/\s*){2,}[A-Za-z][\w.-]*$/,
  new RegExp(String.raw`${LEAD}[A-Za-z0-9][\w.!$@/'-]*(?:\s+[A-Za-z0-9][\w.!$@/'-]*){0,3}\s*[:：]\s*(?:انتاج|رفع)(?:\s*و\s*(?:انتاج|رفع|${ROLE}))*$`),
  /^official\s+yify\b/i,
  /^(?:the\s+end\s+)?(?:subtitles?|captions?)\s+by\s*[:：]?$/i,
  /^[Cc]aptions?\s+by\s+[A-Z]{3,}/,
  /^(?:subs?\s+)?(?:fixed|cleaned|corrected|edited|synced|resynced|subbed|translated)\s*(?:&|and|,)\s*[\w ,&-]{0,70}?\b(?:fixed|cleaned|corrected|edited|synced|resynced|subbed|translated|added)\s+by\s*[:：]?\s*[\w.@-]+(?:\s+[\w.@-]+)?$/i,
  /\bS\d{1,2}E\d{1,3}\b.{0,30}\b(?:edited|synced|resynced|corrected|translated)\s+by\s*[:：]?\s*[\w.@-]+$/i,
  /^dialogue\s+adaptation\b.{0,40}\bby\b/i,
  // Tronar's card split over two lines: "Cleaned, corrected, missing" / "dashes added and partly resynced by Tronar"
  /^cleaned,\s*corrected\b|\bpartly\s+resynced\s+by\b|^(?:dialog|dashes)\b.{0,40}\badded\b/i,
  // links and pages: "WWW..العبدلي..COM", "-=www. Ydy. com/bbs=-", "[ Y2flix.cc - Watch Movies … Online ]", "YavkA.net @ 2026"
  /www\s*\.+\s*[\p{L}\w-]+\s*\.+\s*(?:com|net|org|tv)\b|www\.[\w-]+\.(?:com|net|org|tv)\b/iu,
  /watch\s+movies\b.{0,40}\bonline\b|\by2flix\b/i,
  /\b[\w-]+\.(?:net|com|org)\s*@\s*\d{4}\b/i,
  /^page\s+.{1,40}\s+on\s+facebook$/i,
  /فيس\s*بوك\s*\.\s*كوم/,
  /^by\s*[:：]\s*@\w+|^(?:twitter|instagram|facebook|telegram)\b.{0,10}@\w+|^(?:twitter|instagram|facebook|telegram)$|\b(?:twitt?er|ansta|insta|instagram)\s*[:：]\s*@?\w{3,}/i,
];
/** Credits that stayed at the edges of stored files (replay of 4,026 files, 2026-12-20). Text after plainText(). */
const EDGE_LINES_20261220:RegExp[]=[
  // a heading alone, colon first in right-to-left files: ":مترجم" over "PHoeniX"
  /^[:：]?\s*(?:ال)?مترجم(?:ين|ون|ان)?\s*[:：]?$/,
  // "ترجمةاحمد سلام": the name glued to the word (no Arabic word starts with ة)
  /^ترجم[ةه](?=[ء-ي])[ء-ي]+(?:\s+[ء-ي.]+){0,3}$/,
  // "إعادة-مزامنة & تحرير" and the letters of its typewriter animation ("إعادة-مزامنة & تح")
  /^اعاد[ةه][\s-]+(?:ال)?مزامن[ةه](?:\s*[&و]\s*\S*)?$/,
  // machine-translated rip credits: "تمت مزامنته وتمزيقه بواسطة bozxphd", "ترجمات من قبل X", "ترجم من قبل - X"
  /^تمت?\s+(?:مزامنت|تمزيق|تصحيح|ترجمت|تعديل|سحب|رفع|استخراج|ترميز|تشفير)(?:ه|ها)?(?:\s+و\s*\S+)?\s+بواسط[ةه]\s+\S/,
  /^ترجم(?:ات|ت|ها)?\s+من\s+قبل\s*[-–:：]?\s*\S/,
  // "سحب الترجمة د. محمد حباله", "تعديل الترجمة - حيدر مدلول", "(تعديل توقيت لترجمة شبيه توم كروز الثاني)"
  /^\(?(?:سحب|تعديل|توقيت|تدقيق)\s+(?:ال)?ترجم[ةه]\s*(?:[-–:：]\s*)?(?:د\.\s*)?[ء-يA-Za-z][\p{L}.]*(?:\s+[\p{L}.]+){0,3}\)?$/u,
  /^\(?(?:تعديل|ضبط)\s+(?:ال)?توقيت\s+ل(?:ل)?ترجم[ةه]\s/,
  // a team or name around it: "█ Seraj_Alomari ∞ ترجمة وتعديل م.حسين هليبص█"
  // ...but not a sentence ("ترجمة و تعديل هذا الكتاب يستغرق وقتًا.")
  new RegExp(String.raw`(?:^|\s)ترجم[ةه]\s+و\s*(?:تعديل|تدقيق|مراجع[ةه]|تعريب)\s+(?!${ARABIC_STOP}|هذا|هذه|هذي)\S(?![^\n]*[.?!؟…]$)`),
  // translator's notes and sign-offs
  /^هذه\s+(?:هي\s+)?ترجمت[يى]\s/,
  /(?:تنال|تحوز|نالت)\s+(?:على\s+)?اعجابكم/,
  /^ترجم[ةه]\s+(?:عامي[ةه]|عاميه|فصحى|فصيح[ةه]|خليجي[ةه]|مصري[ةه])(?:\s|$|[،,.])/,
  /اعذروني\s+على\s+(?:ال)?اخطاء/,
  /(?:الى\s+اللقاء|نلقاكم|نراكم)\s+(?:في|فى)\s+ترجمات?\s/,
  /ان\s+تكون\s+(?:ال)?ترجم[ةه]\s+(?:قد\s+)?(?:مناسب|نالت|اعجبت)/,
  /من\s+ترجم[ةه]\s*[:：]\s*\S/,
  // "Sync by" / "English Subtitles by" over the name, "Improved Captions by X", "Fixed & Synced by X. Enjoy The Flick"
  /^(?:\p{L}+\s+)?(?:sync|synced|subtitles?|captions?|captioning)(?:\s+sync)?\s+by\s*[:：]?$/iu,
  /^(?:improved\s+)?(?:captions?|subtitles?)\s+(?:sync\s+|resync\s+)?by\s*[:：]?\s*(?!(?:default|the|a|an|me|you|us|him|her|them)\b)\S+(?:\s+\S+)?$/i,
  /^(?:fixed|synced|ripped|corrected|encoded)\s*(?:&|and)\s*(?:fixed|synced|ripped|corrected|encoded)\s+by\s+\S+/i,
];
/** Inside the credit windows only: line shapes that are credits there but could be speech or screen text mid-film. */
const EDGE_CREDIT_LINES = [
  /^[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|tv|me|cc|info|co)\/?$/i,
  /^[[(*\s]*@[A-Za-z0-9_.]{3,30}[\])*\s]*$/,
  new RegExp(String.raw`^(?![^\n]*[.?!؟…]$)(?:${anyCase('subtitles')}\s+|${anyCase('subtitle')}\s+)?${anyCase('ripped')}\s+(?:(?:&|${anyCase('and')})\s+(?:${anyCase('corrected')}|${anyCase('synced')})\s+)?${anyCase('by')}\s*[:：]?\s*(?!${LATIN_STOP})\S+(?:\s+\S+)?$`),
  new RegExp(String.raw`^(?![^\n]*[.?!؟…]$)(?:${anyCase('synchronised')}|${anyCase('synchronized')})\s+${anyCase('by')}\s*[:：]?\s*(?!${LATIN_STOP})\S+(?:\s+\S+)?$`),
  // A name of one or two words ("تعديل التوقيت ابراهيم صالح"), not a sentence ("تعديل التوقيت سيؤثر على الخطة.")
  /^(?:ripped|synced|translated|subtitles?)\s+(?:(?:and|&)\s+\w+\s+)?by\s*[:：]?$/i,
  /^ترجم[ةه]\s+[\p{L}.]+(?:\s+[\p{L}.]+){0,3}\s+&\s+[\p{L}.]+(?:\s+[\p{L}.]+){0,3}$/u,
  /^[:：]?\s*(?:ال)?ترجم[ةه]\s+(?:ال)?عربي[ةه]\s+ل(?:ل)?(?:فيلم|مسلسل)/,
  /^تعديل\s+(?:ال)?توقيت\s+\p{L}+(?:\.\p{L}+)*(?:\s+\p{L}+(?:\.\p{L}+)*)?$/u,
  /^(?:ن|ا)?تمن[ىي]\s+لكم\s+مشاهد[ةه]\s+ممتع[ةه]|^مشاهد[ةه]\s+ممتع[ةه]\s+نتمناها/,
  // Influencer dialogue says these too; at the edges they are the translator's page.
  /^(?:like|follow|join|subscribe\s+to)\s+(?:me|us|my|our)\b.{0,40}(?:facebook|youtube|instagram|telegram|tiktok|twitter|channel|page)\b/i,
  /^تابع(?:وني|ونا|وا|ي)?\s+(?:على\s+)?(?:صفحتي|صفحتنا|قناتي|قناتنا)/,
  // 2026-11-16: labels with no name that are only credits near the edges ("Twitter:", "Resync By", "ضبط التوقيت")
  /^(?:twitter|instagram|facebook|telegram|subtitles|translation)\s*[:：]$/i,
  /^\(?re-?sync(?:ed)?\s+by\)?$/i,
  /^(?:(?:تعديل|ضبط)(?:\s*و\s*(?:تعديل|ضبط))?\s+(?:ال)?توقيت|توقيت|فريق\s+(?:ال)?ترجم[ةه]|ترجم[ةه]\s+(?:ال)?شار[ةه]|(?:ال)?ترجم[ةه]\s+و\s*(?:ال)?معالج[ةه])$/,
  /^اعاد[ةه]\s+(?:ال)?مزامن[ةه](?:\s+و\S{0,3})?$|^مزامن[ةه]\s+ل$/,
  /^[-\s]*شكرا\s+للمتابع[ةه](?:\s*[-–].*)?[-\s]*$/,
  /^@\s*[A-Za-z][\w .]{1,30}@?$|^@[ء-ي]{3,20}$/,
  /^ترجمه\s+[ء-ي]+(?:\s+[ء-ي]+){1,2}$/,
  // A right-to-left "ترجمة: name" stored name first, the name in any script: "hash137 هاشم :ترجمة", "بيوري - CAPA :ترجمة"
  // (first and last cues of shared files, prod 2026-12-18).
  /^(?=.{0,60}$)[^:：.?!؟\n]{2,40}?\s*[:：]\s*(?:ال)?ترجم[ةه](?:\s*و\s*(?:ال)?(?:تدقيق|تعديل|مراجع[ةه]|توقيت))?$/,
  ...EDGE_LINES_20261202,
  ...EDGE_LINES_20261220,
  // "::. Persian translation: Morteza Raki .::", "English subtitles by: X" (prod 2026-12-18): a language, then the credit.
  /^[\s:：.=~*|-]*\p{L}+\s+(?:translation|subtitles?|subtitled|translated)(?:\s+by)?\s*[:：]\s*[^\s.:：][^.?!؟]{0,40}?[\s:：.=~*|-]*$/iu,
  new RegExp(String.raw`^(?:${FOREIGN_CREDIT_WORD}|${FOREIGN_CREDIT_VERB})(?:\s+${FOREIGN_BY})?$`,'iu'),
];
/** A line of names: short, at most a few words each, no sentence punctuation ("Nameless, rcientista, tellos0"). */
function foreignNames(plain:string):boolean {
  return plain.length<=80&&!/[.?!؟…¿¡]\s*$|^[-–—]/.test(plain)&&plain.split(/\s*(?:[,/&|]|\s-\s)\s*/).every(part=>part.length>0&&part.split(/\s+/).length<=3);
}
function explicitCreditLine(plain:string):boolean {
  if(plain.length>300)return false;
  // Official cards quote the whole line ("تمت الترجمة بواسطة كابتيفيت ارابيا"); trailing decoration goes too.
  // Right-to-left files can open with » and close with « as well.
  let text=plain.replace(/^[-–—:：.،؛!\s=*×~"“«»]+/,'').replace(/[\s"”»«=~*-]+$/,'');
  // A short Latin signature can precede the heading: "Abo Arwa ,, تمت الترجمة بواسطة".
  const withoutSignature=text.replace(/^[A-Za-z0-9_.@-]+(?:\s+[A-Za-z0-9_.@-]+){0,2}\s*[,،|:：]+\s*(?=تمت\s+الترجمة)/,'');
  if(withoutSignature!==text&&/^تمت\s+الترجمة\s+بواسطة\s*[:：]?\s*$/.test(withoutSignature))return true;
  text=withoutSignature;
  if(text.length>300)return false;
  if(explicitCreditShape(text))return true;
  // A credit in brackets or after an emoji: "(ترجمة: محمد علي)", "[ترجمة: …]", "🎬 ترجمة: …".
  if(!CREDIT_HINT.test(text))return false;
  const bare=unwrap(text);
  return bare!==text&&bare.length>0&&explicitCreditShape(bare);
}
const AT_WRAPPED=/^@{2,}.*@{2,}$/;
/** A line wrapped in @@ with no credit sign inside ("@@ Long distance information @@"). */
function atLyric(plain:string):boolean {
  const line=plain.replace(/^[-–—]\s*/,'').trim();
  if(!AT_WRAPPED.test(line))return false;
  const inner=line.replace(/^@+|@+$/g,'').trim();
  return inner.length>0&&!/@/.test(inner)&&!CREDIT_HINT.test(inner)&&!/[\d_]/.test(inner);
}
function explicitCreditShape(text:string):boolean {
  return EXPLICIT_CREDIT_LINES.some(pattern=>pattern.test(text))||LINES_20261113_TOKEN.test(text)&&LINES_20261113.some(pattern=>pattern.test(text))||LINES_20261115_TOKEN.test(text)&&LINES_20261115.some(pattern=>pattern.test(text))||LINES_20261116_TOKEN.test(text)&&LINES_20261116.some(pattern=>pattern.test(text));
}
/** Punctuation, symbols and emoji around a line, except the credit marks @ # ©. At the end a sentence's punctuation
 *  and a heading's colon stay ("Ripped by wolves!" is speech, "Translated by:" a heading). */
const WRAPPING=/^(?:(?![@#©])[\p{P}\p{S}\p{Extended_Pictographic}\s\uFE0F\u200D])+|(?:(?![@#©.?!؟…,،;:：])[\p{P}\p{S}\p{Extended_Pictographic}\s\uFE0F\u200D])+$/gu;
function unwrap(text:string):string { return text.replace(WRAPPING,''); }
/** Every credit shape worth a second look once unwrapped has one of these ("(laughs)" and "♪ la la ♪" skip it). */
const CREDIT_HINT=/ترجم|توقيت|تعديل|مزامن|تزامن|تدقيق|مراجع|اعداد|تصحيح|تحرير|تنقيح|استخراج|سحب|مترجم|مشاهد|تحيات|نلقاكم|مشرف|\bby\b|sync|subtit|subs\b|translat|caption|ripped|www|\.(?:com|net|org)\b|@|©|[:：]/i;

const CREDIT_PATTERNS: RegExp[] = [
  SOCIAL_CREDIT,
  TIMING_CREDIT,
  /\bsync(?:ed|hroni[sz]ed)?\s*[,&]?\s+(and\s+)?correct(ed|ions)?\s+by\b/i,
  RELEASE_TIMING_CREDIT,
  // Observed bare-name translator signature; avoid treating arbitrary Arabic dialogue as a credit.
  /^ترجمة\s+عنان\s+خضر[.!]?$/,
  // A signed translator line: "Mr-MiKe © ترجمة" or "ترجمة © Mr-MiKe". A short line pairing © with ترجمة is never dialogue.
  /^(?=[^\n]{0,80}(?:\n|$))(?=[^\n]*©)[^\n]*(?:ترجمة|ترجمه)/,
  // At the edges only, any name; still not a sentence ("Translated by someone", "Ripped by a bear", "Subtitles by default").
  new RegExp(String.raw`^(?![^\n]*[.?!؟…]\s*(?:\n|$))(?:${anyCase('translated')}|${anyCase('translation')}|${anyCase('subtitles')}|${anyCase('subtitle')}|${anyCase('captioned')})\s+(?:${anyCase('and')}\s+(?:${anyCase('edited')}|${anyCase('synced')})\s+)?${anyCase('by')}\b(?!\s*${LATIN_STOP})`),
  // "Taken by surprise", "Copied from my notes" are speech: taken/copied count only from a site.
  new RegExp(String.raw`^(?![^\n]*[.?!؟…]\s*(?:\n|$))(?:${anyCase('ripped')}|${anyCase('downloaded')})[ \t]+(?:${anyCase('from')}|${anyCase('by')})\b(?![ \t]*${LATIN_STOP})`),
  new RegExp(String.raw`^(?:${anyCase('taken')}|${anyCase('copied')})[ \t]+${anyCase('from')}[ \t]+[^\s.]*(?:www\.|\.(?:com|net|org|tv|me|cc|info|co)\b)`),
  /^(?:please\s+)?support\s+(?:this\s+(?:subtitle|translation)|the\s+translator|our\s+subtitles)\b/i,
  /^(?:ترجمة(?:\s*و\s*(?:تعديل|تدقيق|مراجعة|تنسيق|توقيت|تعريب))?|ترجم(?:ة|ها)|تمت\s+الترجمة|اعداد\s+وترجمة)(?:\s*[:：|\-=*×]|[ \t]*\r?\n|\s*$|\s+(?:د\.|الدكتور|بواسطة|من\s+قبل))/i,
  /^(?:مسحوب[هة]?|منقول[هة]?|مأخوذ[هة]?)\s+من\s+قبل(?:\s|$|[:：])/i,
  // Official end credits (Netflix/OSN): a quoted or bare translator name, the quality supervisor.
  /^["“«]?ترجمة\s*[:：]?\s*["“«][^"”»\n]{2,40}["”»]?\s*$/,
  // One line only ("ترجمة الوثائق\nستستغرق يومين" is speech), and a name, not a noun ("ترجمة الوثيقة صعبة جدا").
  new RegExp(String.raw`^ترجمة[ \t]+(?!${ARABIC_STOP})(?:فريق[ \t]+)?(?!ال)[\p{L}\p{N}._-]+(?:[ \t]+[\p{L}\p{N}._@-]+){0,3}$`,'u'),
  /^مشرف\s+الجودة\s*[:：]?\s*\S/,
  // Translator sign-offs.
  /^\(*\s*مع\s+تحيات(?:نا|ي)?\s*[:：(]*\s*(?:المترجم\s+)?[\p{L}*(]/u,
  /^نلقاكم\s+(?:في|فى)\s+(?:ال)?حلق/,
  /^(?:مع\s+تمنيات[يى]\s+ب)?مشاهدة\s+ممتعة[.!\s]*$/,
  /^(?:ادعم|دعم)\s+(?:هذه\s+الترجمة|المترجم|فريق\s+الترجمة)/,
];
/** Betting sponsors that pirate releases put before the film (seen: a 46 s OneXBet clip, translated by AI). */
const BETTING_BRAND = /(?:\b1\s?x\s?bet|\bone\s?x\s?bet|\bmelbet|\bmostbet|\bbetwinner|\blinebet|\b22bet|\bparimatch|(?:ون|وان)\s*اكس\s*بت)/i;
const BETTING_WORDS = /\b(?:bet(?:s|ting)?|casinos?|roulette|slots?|jackpot|bookmaker|odds|sports?)\b|كازينو|رهان|مراهن|رولات|روليت|رياضات|جاكبوت/i;
/** A brand cue in the first two minutes is removed. The whole opening block before a clear gap (30 s) goes only
 *  when it reads like the ad: at least two cues, and 30%, with betting words, so opening dialogue is never taken. */
function sponsorPreroll(blocks: Block[]): Set<number> {
  const timed = blocks.map((b, i) => ({ start: b.start, text: b.text, i })).filter((b): b is { start: number; text: string; i: number } => b.start !== null);
  const hit = timed.findIndex((b) => b.start <= 120 && BETTING_BRAND.test(plainText(b.text)));
  if (hit < 0) return new Set();
  for (let k = hit + 1; k < timed.length; k++) {
    if (timed[k]!.start - timed[k - 1]!.start < 30) continue;
    const block = timed.slice(0, k), betting = block.filter((b) => BETTING_BRAND.test(plainText(b.text)) || BETTING_WORDS.test(plainText(b.text))).length;
    if (timed[k - 1]!.start <= 150 && betting >= 2 && betting >= block.length * 0.3) return new Set(block.map((b) => b.i));
    break;
  }
  return new Set([timed[hit]!.i]);
}
/** HTML entities some providers leave in subtitle text ("&rlm;ترجمة: …", "Sync &amp; corrections by …"). */
const NAMED_ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', rlm: '', lrm: '', zwj: '', zwnj: '', shy: '' };
function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|([a-z]{2,5}));/gi, (entity, hex?: string, dec?: string, name?: string) => {
    if (name !== undefined) return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
    const code = parseInt(hex ?? dec!, hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}
/** The second byte of a UTF-8 "é" read as cp1252/cp1250/cp1256 ("Ã©", "Ă©", "أ©"). "louis_cypher©" is a real sign. */
const MOJIBAKE_COPYRIGHT=/(?<=[ÃĂأ])©/gu;
function plainText(text: string): string {
  // An ASS line break left in an SRT line ("{\c}\N{\c&HC48338&}@wahab_94") hid the handle from every rule: one at the
  // start of a line is dropped (later ones stay, some rules read them).
  return decodeEntities(text.replace(/\{[^{}]*\}/g, '').replace(/<[^<>]+>/g, ' ').replace(/^(?:[ \t]*\\[Nn])+/gm, ''))
    // Arabic providers prefix credits with bidi controls (Relay uses U+202B).
    // Ignore them for detection only; retained dialogue keeps its original text.
    .replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, '')
    // A mis-decoded é ("inquiأ©tez", "JonBenĂ©t": prod 2026-12-20) is not a copyright sign.
    .replace(MOJIBAKE_COPYRIGHT, '')
    .replace(/[\u064b-\u065f\u0670\u0640]/g, '').replace(/[أإآ]/g, 'ا').replace(/[ \t]+/g, ' ')
    // Ignore #/| heading marks at line edges (e.g. "# ترجمة #") when identifying a credit line.
    .replace(/^[ \t#|]+|[ \t#|]+$/gm, '').replace(/^[#|\s]+|[#|\s]+$/g, '').trim();
}
/** A cue that reads as a credit and carries a signature (|| @ © # coloured font, بواسطة). */
function signedCard(text: string): boolean {
  return (CREDIT_SIGNATURE.test(text.replace(MOJIBAKE_COPYRIGHT, '')) || CREDIT_SIGNATURE_WORDS.test(plainText(text))) && looksLikeCredit(text);
}
/** A line that can only be a name on a credit card: short, no dialogue dash, no question or sentence ending. */
function cardName(line: string): boolean {
  const plain = plainText(line);
  return !plain || plain.length <= 60 && !/^[-–—]/.test(plain) && !/[?!؟…]|[.،,]\s*$/.test(plain);
}
/** A line that is only a card's remainder: a decorated name, or a card word ("Presents"), never short speech. */
function cardLeftover(line: string): boolean {
  const plain = plainText(line);
  if (!plain) return false;
  // Lyrics are wrapped in notes, not a card's decoration ("♪ ستكون هناك مواجهة ♪" in an end song, 2026-12-08).
  if (/^[♪♫🎵🎶]|[♪♫🎵🎶]$/u.test(plain) || soundTag(line)) return false;
  if (/^([^\p{L}\p{N}\s]\S{0,2})\s*.{2,60}?\s*\1$/u.test(plain) || DECORATED_NAME.test(plain)) return true;
  return /^(?:proudly\s+)?presents?$|^brings\s+you$|^in\s+association\s+with$|^يقدم(?:ون)?(?:\s+لكم)?$/i.test(plain);
}
/** A sound or music caption ("[موسيقى الشارة تعزف]", "[Just Got Lucky playing]", "♪ …"): never a credit card's name. */
function soundTag(line: string): boolean {
  const plain = plainText(line);
  return !!plain && isSoundOrRecap(normaliseLine(plain)) && !CREDIT_HINT.test(plain.replace(/[:：]/g, ''));
}
/** A quoted name under a credit heading (“يوسف فريد”), not quoted speech (“انه اثبات”: prod 2026-12-18). */
function quotedName(plain: string): boolean {
  const m = /^["“«]([^"“”«»]{2,40})["”»]$/.exec(plain);
  if (!m) return false;
  const inner = m[1]!.trim();
  return inner.split(/\s+/).length <= 4 && !SPEECH_WORD.test(inner) && !QUOTED_SPEECH.test(inner);
}
/** Quoted text that opens like a sentence: a pronoun, particle or verb prefix no name starts with. */
const QUOTED_SPEECH = new RegExp(String.raw`^(?:${ARABIC_STOP}|(?:ان|انه|انها|انك|انني|لقد|قد|سوف|ليس|ليست|لست|كنت|كنا|هل|لا|يجب|نحن|انتم|اننا|لكن|لكني|ولكن)(?:\s|$)|(?:i|i'm|it's|it|you|we|they|he|she|this|that|there|don't|can't|let's|what|how|why|where|who)\b)`, 'i');
export function looksLikeCredit(text: string): boolean {
  // Right-to-left files often store a heading's colon first (":تمت الترجمة بواسطة").
  const t = plainText(text).replace(/^[-–—:：.،؛!\s=*×~]+/, '');
  if (t.length > 300) return false;
  if (CREDIT_PATTERNS.some(re => re.test(t))) return true;
  if (!CREDIT_HINT.test(t)) return false;
  const bare = unwrap(t);
  return bare !== t && bare.length > 0 && CREDIT_PATTERNS.some(re => re.test(bare));
}
export function looksLikeAd(text: string): boolean {
  const t = plainText(text);
  if (!t) return false;
  return [...AD_PATTERNS,...WYZIE_AD_PATTERNS].some((re) => re.test(t));
}

interface Block {
  raw: string;
  start: number | null;
  end: number | null;
  text: string;
}

/** A cue time; milliseconds are optional ("00:00:05 --> 00:00:07" used to skip every check). */
const TIME = String.raw`(?:\d{1,2}:)?\d{1,2}:\d{1,2}(?:[.,]\d{1,3})?`;
const ARROW = new RegExp(String.raw`(${TIME})\s*-->(?:\s*(${TIME}))?`);
function parseTime(v: string): number {
  const m = /(?:(\d{1,2}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?/.exec(v);
  if (!m) return 0;
  return (
    Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number((m[4] ?? '0').padEnd(3, '0')) / 1000
  );
}
/** SRT/VTT chunks with no timing that follow a cue are its text after a blank line, unless they are a VTT block or
 *  a bare cue number. */
function parseBlocks(normalised: string): Block[] {
  const blocks: Block[] = [];
  for (const raw of normalised.split(/\n\s*\n/)) {
    const lines = raw.split('\n'), timing = lines.findIndex(line => /-->/.test(line));
    const previous = blocks[blocks.length - 1];
    if (timing < 0 && previous && previous.start !== null && /\p{L}/u.test(raw) && !/^\s*(?:NOTE|STYLE|REGION|WEBVTT)\b/.test(raw)) {
      previous.raw += '\n\n' + raw;
      previous.text += '\n\n' + raw;
      continue;
    }
    // One-digit fields ("00:00:0,500") are still a time: an unreadable one used to skip every check.
    const arrow = timing < 0 ? null : ARROW.exec(lines[timing]!);
    // Only the cue identifier precedes timing. Numeric dialogue is still text.
    const text = timing < 0 ? '' : lines.slice(timing + 1).join('\n');
    blocks.push({ raw, start: arrow ? parseTime(arrow[1]!) : null, end: arrow?.[2] ? parseTime(arrow[2]) : null, text });
  }
  return blocks;
}

/** The same subtitle is cleaned on every check, pick and timing pass: log each removal once a day per file. Every
 *  removal is logged with the rule that made it, so false positives show up: credit_removed_midfile outside the
 *  credit windows, credit_removed_edge inside them. */
const loggedCredits=new Map<string,number>();
let lastContent='',lastSubtitleId='';
function logCreditOnce(content:string,at:number,text:string,rule:string,edge=false):void {
  if(content!==lastContent){lastContent=content;lastSubtitleId=createHash('sha256').update(content).digest('hex').slice(0,12);}
  const key=lastSubtitleId+'|'+at+'|'+text,now=Date.now();
  if((loggedCredits.get(key)??0)>now)return;
  loggedCredits.set(key,now+86_400_000);
  while(loggedCredits.size>5000)loggedCredits.delete(loggedCredits.keys().next().value!);
  console.log(JSON.stringify({event:edge?'credit_removed_edge':'credit_removed_midfile',subtitle:lastSubtitleId,at,rule,text}));
}
/** A credit heading waiting for its name ("Translated by:", "تمت الترجمة بواسطة", ":تمت الترجمة بواسطة"). */
const HEADING_END=/(?:[:：]|بواسطة|من\s+قبل|\bby)\s*[=*~-]*$|^[:：]|^(?:تمت\s+)?(?:ال)?ترجم[ةه](?:\s*و\s*\S+)*$/i;
/** A short line that can only be the name under a heading: no sentence punctuation, no dialogue dash, few words. */
function headingName(plain:string):boolean {
  // Brackets mark a speaker ("(كريس) ما هذا": dialogue taken as a name, 2026-12-08), not a credit name.
  // One letter, or one everyday word ("معا", "m" after a card: prod 2026-12-18), is speech, not a name.
  return plain.length>0&&plain.length<=40&&plain.split(/\s+/).length<=4&&!/[.?!؟…،,"()[\]]|^[-–—]/.test(plain)&&/\p{L}.*\p{L}/u.test(plain)&&!SPEECH_WORD.test(plain);
}
/** A line that is one everyday word or two: dialogue, never the name on a card. Text after plainText(). */
const SPEECH_WORDS=new RegExp(String.raw`^(?:معا|نعم|اجل|كلا|حسنا|شكرا|مرحبا|اهلا|هيا|ماذا|لماذا|اين|متى|كيف|انتظر|انتظري|توقف|توقفي|تعال|تعالي|اذهب|اذهبي|اسرع|ابي|امي|ربما|هنا|هناك|ايضا|ابدا|دائما|طبعا|بالتاكيد|اسف|اسفة|سيدي|يا\s+\S+|باشه|بله|اره|نه|مرسی|ممنون|چی|کجا|yes|no|nope|yeah|okay|ok|hey|hi|hello|bye|what|why|where|when|how|who|wait|stop|come|go|run|thanks|please|together|now|here|there|sorry|right|sure|well|oh|ah|wow|dad|mom|sir)[!.?]?$`,'i');
const ARABIC_STOP_LINE=new RegExp('^'+ARABIC_STOP+'$');
const SPEECH_WORD={test:(plain:string)=>SPEECH_WORDS.test(plain)||ARABIC_STOP_LINE.test(plain)};
/** A line on this many cues of one file is a stamp, not a credit card. */
const WATERMARK_CUES=3;
/** Words of love, thanks and feeling said alone at the end of a show: speech, not a name. */
const SHORT_SPEECH=/^(?:احبك|احبكم|احبكي|اشتقت\s+اليك|سامحني|سامحيني|وداعا|ارجوك|ارجوكي|i\s+love\s+you|love\s+you|goodbye|forgive\s+me)$/i;
/** A short line left on a credit card that is still speech: a particle, pronoun or other speech word inside it. */
function cardSpeech(plain:string):boolean {
  return SPEECH_WORD.test(plain)||SHORT_SPEECH.test(plain)||ARABIC_STOP_IN.test(plain)||LATIN_SPEECH_IN.test(plain);
}
/** A heading that names what was translated ("ترجمة الشارتين:", "Song translation:"): lyrics follow it, not a name. */
const WORK_HEADING=/^[:：]?\s*(?:ترجم[ةه]\s+(?:ال(?:شار|اغني|اغان|مقدم|نهاي|بداي|اوبن|اندن|تتر)\S*)|(?:song|lyrics|op|ed|opening|ending|karaoke)\s+(?:translation|translated|tl)\b[^:]*)\s*[:：]?$/i;
/** A name card waits this long at most after its heading cue. */
const HEADING_NAME_GAP_SECONDS = 3;
/** A translator card after a cold open longer than the credit window: the cue after the longest silence (≥ 5 s)
 *  that follows a cue past the window, in the opening six minutes. */
const COLD_OPEN_MAX_SECONDS = 360;
const COLD_OPEN_MIN_GAP_SECONDS = 5;
function coldOpenCard(blocks: Block[], creditIntro: number): number {
  let best = -1, bestGap = COLD_OPEN_MIN_GAP_SECONDS - 0.001, previousStart: number | null = null, previousEnd = 0;
  blocks.forEach((b, i) => {
    if (b.start === null) return;
    // Only after a cold open that is still running past the credit window: the cue before the silence starts after it.
    if (previousStart !== null && previousStart > creditIntro && b.start <= COLD_OPEN_MAX_SECONDS && b.start - previousEnd > bestGap && b.text.split('\n').filter(line => line.trim()).length <= 2) {
      best = i; bestGap = b.start - previousEnd;
    }
    previousStart = b.start; previousEnd = Math.max(previousEnd, b.end ?? b.start);
  });
  return best;
}

const MAX_CUE_LINES = 200;
const MAX_CUE_TEXT = 20_000;
function countLines(text: string): number {
  let n = 1;
  for (let i = text.indexOf('\n'); i !== -1 && n <= MAX_CUE_LINES; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

/** Strip promotional cues from SRT/VTT and renumber; ASS is returned untouched. A partial file (an AI translation
 *  still running) has no ending yet: outro rules are skipped so its last cue is not taken for a closing credit. */
/** Scored removal: signs that each prove nothing alone (a link, the edge of the file, another alphabet, styling, a
 *  list of names, a line learned from many titles) add up; speech signs (a dialogue dash, a question) take away.
 *  At SCORE_REMOVE a line goes; at SCORE_SUSPECT it stays and is listed for the admin (ad-memory.ts). */
const SCORE_REMOVE=3,SCORE_SUSPECT=2;
const SCORE_LINK=new RegExp(String.raw`(?:https?:\/\/|www\.)${STORY_SITE}|${STORY_SITE}(?<![\w.-])[\w-]{2,}\.(?:com|net|org|tv|me|io|co|info|cc|ru|ro|pl|tr|br|ir|xyz|to|link|site|online)\b(?!\.\w)|(?:^|[\s(])@[A-Za-z_][\w.]{2,}|\[at\]|©`,'i');
/** Decoration around a line. A coloured font counts only on a short card with no sentence in it (speakers get colours too). */
const SCORE_DECORATION=/^\s*(?:[|=*~#★☆♥•»«]\s*){2,}|(?:\s*[|=*~#★☆♥•»«]){2,}\s*$/;
const SCORE_COLOUR=/<font[^<>]*color/i;
const NAME=String.raw`[\p{L}\p{N}_.'’-]+(?: [\p{L}\p{N}_.'’-]+){0,2}`;
const SCORE_NAMES=new RegExp(String.raw`^(?:[\p{L} ]{2,30}[:：]\s*)?${NAME}(?:\s*(?:\|{1,2}|\/\/)\s*${NAME})+$|^[\p{L} ]{2,30}[:：]\s*${NAME}(?:\s*[,&]\s*${NAME}){2,}$`,'u');
const SCRIPTS:Array<[string,RegExp]>=[['arabic',/\p{Script=Arabic}/gu],['latin',/\p{Script=Latin}/gu],['cyrillic',/\p{Script=Cyrillic}/gu],['greek',/\p{Script=Greek}/gu],['hebrew',/\p{Script=Hebrew}/gu],['han',/\p{Script=Han}/gu],['hangul',/\p{Script=Hangul}/gu],['thai',/\p{Script=Thai}/gu],['kana',/[\p{Script=Hiragana}\p{Script=Katakana}]/gu]];
function scriptCounts(text:string):Map<string,number> {const m=new Map<string,number>();for(const [name,re] of SCRIPTS){const n=text.match(re)?.length??0;if(n)m.set(name,n);}return m;}
/** The file's own alphabet when one clearly dominates (70% of its letters). */
function mainScript(text:string):string|undefined {
  const counts=scriptCounts(text.replace(/\{[^{}]*\}|<[^<>]+>|-->|\d/g,'')),total=[...counts.values()].reduce((a,b)=>a+b,0);
  const top=[...counts].sort((a,b)=>b[1]-a[1])[0];return top&&total>200&&top[1]/total>=0.7?top[0]:undefined;
}
/** card: another line of the same cue went as a credit ("NESTED" over "Proudly presents"). */
interface ScoreContext {edge:boolean;script?:string;card?:boolean}
/** A release group's name ("Zorblax Team", "X Fansubs", "فريق X"): with an AI flag at the edge, enough to go. */
const TEAM_WORD=/\b(?:team|fansubs?|subs|group|crew|studios?|presents?)\b|فريق/i;
/** Speech words inside a line: an Arabic particle or pronoun, or an English pronoun or verb form. */
const ARABIC_STOP_IN=new RegExp(String.raw`(?:^|\s)${ARABIC_STOP}`);
const LATIN_SPEECH_IN=/\b(?:i|i'm|i'll|you|you're|we|we're|they|he|she|it's|don't|can't|won't|let's|what|how|why)\b/i;
/** A line learned from many titles that is still speech: no sign of a credit or ad in it, and a speech word, a comma
 *  between words or one everyday word ("ما زلت منقلب على ظهري", "خلامع، انا بغاية اللمعانس", "باشه": learned from one
 *  song or show and removed at the edges of other files, prod 2026-12-20). */
function learnedSpeech(plain:string):boolean {
  if(SCORE_LINK.test(plain)||/[@#©|_\d]/.test(plain)||CREDIT_HINT.test(plain)||TEAM_WORD.test(plain))return false;
  return SPEECH_WORD.test(plain)||ARABIC_STOP_IN.test(plain)||LATIN_SPEECH_IN.test(plain)||/\p{L}[،,]\s*\p{L}/u.test(plain);
}
export function adScore(line:string,ctx:ScoreContext):{score:number;reasons:string[];learned:boolean} {
  const plain=plainText(line),reasons:string[]=[];let score=0;
  if(!plain)return {score:0,reasons,learned:false};
  // An AI translator's "skip:sdh" or "PLACEHOLDER" left in a file (older shared translations): never dialogue.
  if(aiMarkerLine(line))return {score:SCORE_REMOVE,reasons:['ai-marker'],learned:false};
  // The admin's own call (Ads tab) beats every sign below.
  const decision=adMemory().decision(line);
  if(decision==='allow')return {score:0,reasons:['allowed'],learned:false};
  if(decision==='block')return {score:SCORE_REMOVE,reasons:['blocked'],learned:false};
  // A sound or song caption with no credit word or sign in it is never scored away ("[Just Got Lucky playing]",
  // "♪ Dexter 8x07 ♪" at the edge of an Arabic file: edge, alphabet and colour added up, prod 2026-12-18).
  if(soundTag(line)&&!SCORE_LINK.test(plain)&&!/[@#©|]/.test(plain))return {score:0,reasons:['sound'],learned:false};
  const add=(n:number,why:string)=>{score+=n;reasons.push(why);};
  const words=plain.split(/\s+/).length,spoken=words>=3&&/[.!?؟…]\s*["'”»]?\s*$/.test(plain)&&!/^[\s\S]*[|]{2}/.test(plain);
  // "Yeah, it's x@hotmail.com." and "Our website: x.com." are said; an address in a sentence is a weaker sign.
  // ...and so is one inside a sentence of four words or more (Netflix's "للمساعدة … زوروا FINDAHELPLINE.COM").
  const otherWords=plain.split(/\s+/).filter(w=>!/[.@©]|^www|^https?:/i.test(w)&&/\p{L}{2}/u.test(w)).length;
  if(SCORE_LINK.test(plain))add(spoken||otherWords>=4||/\.\s*$/.test(plain)?1:2,'link');
  // A short sentence with no sign in it is speech, however often it repeats ("Terima kasih.", ".תודה", "ووו!",
  // "Now!"; prod 2026-12-05: learned or flagged once by an AI translator, then removed at the edges of every file).
  // Right-to-left lines can carry their full stop at the start.
  const bareSpeech=words<=6&&/^[-–—\s]*[.!?؟…]|[.!?؟…]\s*["'”»]?\s*$/.test(plain)&&!SCORE_LINK.test(plain)&&!/[@#©|\d]/.test(plain)&&!CREDIT_HINT.test(plain);
  const learned=!bareSpeech&&!learnedSpeech(plain)&&adMemory().learned(line);if(learned)add(2,'learned');
  // An AI translator answered this line as an ad before: as strong as learned, still needs one more sign alone.
  if(!bareSpeech&&adMemory().aiFlagged(line))add(2,'ai');
  if(ctx.edge)add(1,'edge');
  // Lyrics are coloured too ("The sunshine in"): a colour counts on a name or handle, not on lowercase words.
  const colourCard=SCORE_COLOUR.test(line)&&words<=4&&!/[.,?!؟،…:：]/.test(plain.replace(/[:：]\s*$/,''))&&(words===1||/[@#©_\d]/.test(plain)||!/(?:^|\s)\p{Ll}{3,}(?:\s|$)/u.test(plain));
  if(SCORE_DECORATION.test(line.replace(/\{[^{}]*\}|<[^<>]+>/g,''))||colourCard)add(1,'style');
  if(SCORE_NAMES.test(plain))add(1,'names');
  if(ctx.script){const counts=scriptCounts(plain),total=[...counts.values()].reduce((a,b)=>a+b,0);
    if(total>=4&&(counts.get(ctx.script)??0)/total<0.2)add(1,'script');}
  if(/^[-–—]/.test(plain))add(-2,'dash');
  // Mid-file, a line seen in other files written in another alphabet is on-screen text as often as a credit
  // ("WEATHER MAKER", "BY HWANG DONG-MAN" in an Arabic file, 2026-12-08): it needs a sign of its own to go.
  if(!ctx.edge&&score>=SCORE_REMOVE&&reasons.every(r=>r==='learned'||r==='script')&&!/[@#©|_\d]/.test(plain))score=SCORE_SUSPECT;
  // An AI translator's "ad" answer in one file is not proof for a title or sign in another ("THE WARM-UP IS OVER",
  // "Job Quest", "Previously", "CREDITS" at the edges, prod 2026-12-18): with no credit word or sign it needs one more.
  if(score>=SCORE_REMOVE&&!ctx.card&&reasons.includes('ai')&&reasons.every(r=>r==='ai'||r==='edge'||r==='script')&&!/[@#©|_]/.test(plain)&&!CREDIT_HINT.test(plain)&&!TEAM_WORD.test(plain))score=SCORE_SUSPECT;
  if(/[?؟]\s*$/.test(plain))add(-1,'question');
  if(words>=10)add(-1,'long');
  if(spoken)add(-1,'sentence');
  return {score,reasons,learned};
}
/** How far into a file a translator's card (heading and names only) still goes: anime openings end by 4-5 minutes. */
const EARLY_CARD_SECONDS=600;
/** "ترجمة :", ":ترجمة", "ترجمة وتدقيق", "الترجمة والتعديل للعربية", "ترجمة فريق كلكامش". Text after plainText(). */
const TRANSLATION_HEADING=/^[:：]?\s*(?:ال)?ترجم[ةه](?:\s*و\s*(?:ال)?(?:تعديل|تدقيق|مراجع[ةه]|تعريب|توقيت))?(?:\s+(?:لل|ال)?عربي[ةه])?\s*[:：]?$|^(?:ال)?ترجم[ةه]\s+فريق\s+[\p{L}\d_.-]+$/u;
/** A name written before a right-to-left heading: "@N_Almoammar و neutral 84 :ترجمة". */
const RTL_NAME_TRANSLATION=/^(?=.{0,60}$)[^:：.?!؟\n]{2,40}?\s*[:：]\s*(?:ال)?ترجم[ةه](?:\s*و\s*(?:ال)?(?:تدقيق|تعديل|مراجع[ةه]|توقيت))?$/;
/** The names on such a card: one name, a quoted or decorated one, or a list ("( حسن اعرجي ! اكرم ناصر )"). */
function earlyCardName(plain:string):boolean {
  // "هذه ترجمة سيئة" under "ترجمة" is a reply, not a name.
  if(ARABIC_STOP_IN.test(plain)||CREDIT_HINT.test(plain.replace(/[:：]/g,'')))return false;
  if(headingName(plain)||quotedName(plain)||DECORATED_NAME.test(plain))return true;
  const list=plain.replace(/[()]/g,' ').replace(/\s*!\s*/g,', ').trim();
  return list.length>0&&!SPEECH_WORD.test(list)&&!ARABIC_STOP_IN.test(list)&&foreignNames(list);
}
/** A sentence, then a link or handle at the end of the same line: the sentence without it, else the line as it is.
 *  The sentence must end like one and carry no credit word (prod 2026-12-19: the whole line went, speech and all). */
const LINK_TAIL=/^(.*?\S)\s+((?:https?:\/\/|www\.|t\.me\/|@)[^\s<>]+)\s*((?:<\/[^<>]+>)*)\s*$/i;
function speechBeforeLink(line:string):string {
  const m=LINK_TAIL.exec(line);if(!m)return line;
  const head=plainText(m[1]!);
  if(head.split(/\s+/).length<2||!/[.!?؟…]["'”»]?$|^[.!?؟…]/.test(head)||CREDIT_HINT.test(head.replace(/[:：]/g,''))||SCORE_LINK.test(head)||looksLikeCredit(m[1]!))return line;
  return m[1]!+m[3]!;
}
/** learn: the media id of a provider download; its lines then teach ad-memory.ts which lines repeat across titles. */
export function stripAds(content: string, options: { removeCredits?: boolean; partial?: boolean; learn?: string } = {}): { content: string; removed: number } {
  if (isAssContent(content)) return { content, removed: 0 };
  const memory=adMemory(),learnAll:string[]=[],learnCandidates:string[]=[];

  const normalised = content.replace(/\r\n/g, '\n');
  const isVtt = /^\s*WEBVTT/.test(normalised);
  const blocks = parseBlocks(normalised);
  // How many cues carry each line: a credit on many cues is a watermark over dialogue, not a card of its own.
  const cuesWithLine=new Map<string,number>();
  for(const b of blocks)for(const plain of new Set(b.text.split('\n').map(line=>plainText(line)).filter(Boolean)))cuesWithLine.set(plain,(cuesWithLine.get(plain)??0)+1);

  const lastStart = blocks.reduce((max, b) => (b.start !== null && b.start > max ? b.start : max), 0);
  const creditIntro = Math.max(INTRO_WINDOW_SECONDS, Math.min(CREDIT_INTRO_MAX_SECONDS, lastStart * 0.1));
  const creditOutro = Math.max(OUTRO_WINDOW_SECONDS, Math.min(CREDIT_OUTRO_MAX_SECONDS, lastStart * 0.1));
  const atEnd = (start: number, window: number) => !options.partial && start >= lastStart - window;
  const credits = options.removeCredits !== false;
  const coldOpen = credits ? coldOpenCard(blocks, creditIntro) : -1;
  // The file's first cue is a credit edge even when it starts late: a translator card right after an untranslated
  // cold open ("ترجمة شريف / @name" at 3:35, the file's first cue, 2026-12-02 scan).
  const firstCue = blocks.findIndex(b => b.start !== null);
  const script = credits ? mainScript(normalised) : undefined;
  // "@@ Give me @@ / @@ Information @@": some files mark song lines with @@ instead of ♪. A signature in @@ comes once
  // or twice; three or more such lines are lyrics and stay unless they name a credit (prod 2026-12-05: 33 lines of one song).
  const atLyrics = credits && blocks.reduce((n, b) => n + b.text.split('\n').filter(line => AT_WRAPPED.test(plainText(line).replace(/^[-–—]\s*/, '').trim())).length, 0) >= 3;

  // Count affected cues, including mixed cues whose dialogue remains.
  let removed = 0;
  const sponsor = sponsorPreroll(blocks);
  // A heading-only credit cue whose name may follow in the next cue.
  let pendingHeading: number | null = null;
  const kept = blocks.filter((b, index) => {
    if (b.start === null) return true;
    const start = b.start;
    const nearEdge = start <= INTRO_WINDOW_SECONDS || atEnd(start, OUTRO_WINDOW_SECONDS);
    const creditEdge = start <= creditIntro || atEnd(start, creditOutro) || index === coldOpen || index === firstCue && start <= COLD_OPEN_MAX_SECONDS;
    const log=(line:string,rule:string)=>{const text=plainText(line).replace(/\s+/g,' ').slice(0,80);if(text)logCreditOnce(content,Math.round(start),text,rule,creditEdge);};
    if (sponsor.has(index)) { log(b.text,'sponsor'); removed++; pendingHeading = null; return false; }
    // No real cue has hundreds of lines (timing-less chunks get appended to the cue before them): leave such a
    // cue as it is rather than run every per-line credit rule over it.
    if (b.text.length > MAX_CUE_TEXT || countLines(b.text) > MAX_CUE_LINES) { pendingHeading = null; return true; }
    const headingBefore = pendingHeading;
    pendingHeading = null;
    // The name under a heading that had a cue of its own ("Translated by:" / "John Smith").
    if (credits && headingBefore !== null && start - headingBefore <= HEADING_NAME_GAP_SECONDS) {
      const names = b.text.split('\n').filter(line => line.trim());
      if (names.length && names.length <= 2 && names.every(line => headingName(plainText(line)))) {
        log(b.text, 'heading_name'); removed++; return false;
      }
    }
    const hasSocialCredit=creditEdge&&credits&&b.text.split('\n').some(line=>SOCIAL_CREDIT.test(plainText(line).replace(/^[-–—]\s*/,'')));
    let anywhereCredit=false,dropped=0,headingDropped=false,foreignHeading=false;
    // A sentence with a link or handle glued after it keeps the sentence ("يا لقلبي الرقيق هذا. t.me/TurkiiSub").
    let lines=b.text.split('\n').map(line=>{
      const kept=credits?speechBeforeLink(line):line;
      if(kept!==line)log(line.slice(kept.replace(/(?:<\/[^<>]+>)+$/,'').length),'link_tail');
      return kept;
    }).filter(line=>{
      const plain=plainText(line);
      // The names under a label in another language ("Legenda:" / "The_Tozz | Lola"), anywhere in the file.
      if(foreignHeading){
        foreignHeading=false;
        if(credits&&plain&&foreignNames(plain)){log(line,'foreign_names');dropped++;return false;}
      }
      if(credits&&explicitCreditLine(plain)&&!(atLyrics&&atLyric(plain))){
        log(line,'explicit');
        foreignHeading=FOREIGN_LABEL.test(plain.replace(/^[-–—:：.،؛!\s=*×~"“«»]+/,'').replace(/[\s"”»«=~*-]+$/,''));
        dropped++;headingDropped=!WORK_HEADING.test(plain)&&/(?:[:：]|بواسطة|من\s+قبل|\bby)\s*[=*~-]*$/i.test(plain);return false;
      }
      if(credits&&CREDIT_ANYWHERE_LINES.some(pattern=>pattern.test(plain))){log(line,'anywhere');anywhereCredit=true;dropped++;return false;}
      const rule=WYZIE_AD_PATTERNS.some(pattern=>pattern.test(plain))?'wyzie':SITE_AD_LINES.some(pattern=>pattern.test(plain))?'site_ad':nearEdge&&looksLikeAd(line)?'ad':'';
      if(rule){log(line,rule);dropped++;}
      return !rule;
    });
    // One linear pass: each removed line is logged as it goes (a rescan with includes() was quadratic on big cues).
    const drop=(rule:string,keep:(line:string)=>boolean)=>{const next:string[]=[];for(const line of lines){if(keep(line))next.push(line);else log(line,rule);}lines=next;};
    // In the first 30 s / last 90 s, what is left of a banner or credit card goes with it: "Presents" under the
    // dvd4arab link, "^X^ Yasser Asa'ad ^X^" under a credit heading. Speech ("أي نوع من الأماكن هذا؟") stays.
    if(nearEdge&&dropped&&credits&&lines.length<=2)drop('card_leftover',line=>!cardLeftover(line));
    // A release group's card at the edges: a short name over "(Proudly) presents" ("NESTED / Proudly presents").
    if(nearEdge&&credits&&lines.length===2){
      const [a,c]=lines.map(line=>plainText(line));
      const presents=(t:string)=>/^(?:proudly\s+)?presents?$|^يقدم(?:ون)?(?:\s+لكم)?$/i.test(t);
      const groupName=(t:string)=>t.length>=2&&t.length<=30&&t.split(/\s+/).length<=3&&cardName(t)&&!SPEECH_WORD.test(t);
      if(a!==undefined&&c!==undefined&&(presents(c)&&groupName(a)||presents(a)&&groupName(c))){log(lines.join('\n'),'presents_card');lines=[];}
    }
    if(anywhereCredit)drop('decorated_name',line=>!DECORATED_NAME.test(line.replace(/\{[^{}]*\}|<[^<>]+>/g,'').replace(/[؜​-‏‪-‮⁦-⁩]/g,'').trim()));
    // Outside the first 30 s / last 90 s: the whole cue must read as a credit and carry a signature (|| @ © #
    // coloured font, بواسطة). Runs before the wider credit window, so a signed card there still goes whole.
    if(!nearEdge&&credits&&lines.length<=4&&lines.some(line=>line.trim())){
     const joined=lines.join('\n');
     // The signature is rare and cheap to test: check it before the credit patterns (same result, a fraction of the work).
     // A card whose heading the first pass already took is judged as it was ("Translated By: X / Edited By: Y").
     if(signedCard(joined)||dropped&&b.text.split('\n').length<=4&&lines.every(cardName)&&signedCard(b.text)){
      log(joined,'signed_card');
      lines=[];
     }
    }
    // A translator's card a few minutes in, after an opening song or a long cold open ("ترجمة : / Tamodo_Egypt" at
    // 4:00, "الترجمة والتعديل للعربية / ADNAN SH.BEDFORD" at 2:51): a translation heading and names only.
    if(credits&&!creditEdge&&start<=EARLY_CARD_SECONDS){
      const shown=lines.filter(line=>plainText(line)),plains=shown.map(line=>plainText(line));
      if(shown.length&&shown.length<=3){
        const heads=plains.filter(p=>TRANSLATION_HEADING.test(p)).length;
        const signedName=shown.length===1&&RTL_NAME_TRANSLATION.test(plains[0]!)&&/[A-Za-z@]/.test(plains[0]!);
        const card=heads>0&&plains.every(p=>TRANSLATION_HEADING.test(p)||earlyCardName(p))&&(heads<plains.length||plains.some(p=>/[:：]/.test(p)));
        if(signedName||card){log(lines.join('\n'),'early_card');lines=[];}
      }
    }
    if(creditEdge&&credits){
      const linesBefore=lines.length;
      const timingCredit=lines.some(line=>TIMING_CREDIT.test(plainText(line)));
      // Timing credits can share a cue with dialogue. Remove only those lines.
      drop('timing_credit',line=>{
        const plain=plainText(line).replace(/^[-–—]\s*/,'');
        return !TIMING_CREDIT.test(plain) && !RELEASE_TIMING_CREDIT.test(plain) && !(timingCredit && /^\s*[|#]+[\w@ .-]*[|#]+\s*$/.test(line.replace(/\{[^{}]*\}/g,'')));
      });
      if(hasSocialCredit){
        // Remove the page heading and the companion translator signature,
        // while retaining unrelated dialogue in the same cue.
        const heading=lines.findIndex(line=>/^(?:ترجمة|ترجمه|ترجمها)$/i.test(plainText(line).replace(/^[-–—]\s*/,'')));
        if(heading>=0){for(const line of lines.slice(heading))log(line,'social_credit');lines=lines.slice(0,heading);}
        else drop('social_credit',line=>!looksLikeCredit(line)&&!SOCIAL_ATTRIBUTION.test(plainText(line).replace(/^[-–—]\s*/,'')));
      // A whole cue that reads as a credit goes only in the first 30 s / last 90 s: later in the credit window a
      // "Translated by X" first line can sit on top of a recap ("سابقاً في دكستر"), so it goes line by line.
      }else if(nearEdge&&(looksLikeCredit(lines.join('\n'))||dropped&&lines.every(cardName)&&looksLikeCredit(b.text))){log(lines.join('\n'),'edge_card');lines=[];}
      // Line by line: a credit shares its card with a show title or a page name
      // ("Brooklyn Nine Nine / Translated by X / like my page on facebook: / x subs").
      // A heading with no name ("تمت الترجمة بواسطة:", "ترجمة وتدقيق") takes the short name line under it.
      let heading=headingDropped;
      drop('edge_line',line=>{
        const plain=plainText(line).replace(/^[-–—]\s*/,'');
        if(heading){heading=false;if(plain&&plain.length<=40&&plain.split(/\s+/).length<=4&&!/[.?!؟…،,]/.test(plain)&&!SPEECH_WORD.test(plain)&&!soundTag(line))return false;}
        if(plain&&(EDGE_CREDIT_LINES.some(pattern=>pattern.test(plain))||looksLikeCredit(line))){
          heading=!WORK_HEADING.test(plain)&&/[:：]$|^[:：]|\sby$/i.test(plain)||/^(?:تمت\s+)?(?:ال)?ترجم[ةه](?:\s*و\s*\S+)*$/.test(plain)||/^(?:ripped|synced?|translated|subtitles?)\s+(?:(?:and|&)\s+\w+\s+)?by\s*[:：]?$/i.test(plain);
          return false;
        }
        return true;
      });
      // Credit lines the first pass already took count too: their names below must still go with them.
      const creditLines=linesBefore-lines.length+dropped;
      // Not when the credit is a watermark stamped on many cues (overlap merging then puts it beside dialogue), nor for a
      // line with a speech word in it: prod 2026-12-22/23 cut "لن تموت", "هذا العمل شاق" and "احبك" under a
      // "ترجمة شريف منذر / @sharifUTD" stamp that ran over the last minutes of dialogue.
      const watermark=b.text.split('\n').some(line=>!lines.includes(line)&&(cuesWithLine.get(plainText(line))??0)>=WATERMARK_CUES);
      if(creditLines>=2&&lines.length<=2&&!watermark&&lines.every(line=>{const plain=plainText(line);return plain.length<=40&&!/[.?!؟…,،"]|^[-–—]/.test(plain)&&!soundTag(line)&&!cardSpeech(plain);})){if(lines.length)log(lines.join('\n'),'card_names');lines=[];}
      // The names under a credit heading: decorated (= name =, || name ||), quoted, or joined with &.
      else if(creditLines)drop('card_names',line=>{
        const plain=plainText(line);
        return !(DECORATED_NAME.test(line.replace(/\{[^{}]*\}|<[^<>]+>/g,'').replace(/[؜​-‏‪-‮⁦-⁩]/g,'').trim())
          ||quotedName(plain)||/\s&\s/.test(plain)&&plain.length<=60&&!/[.?!؟…،,]/.test(plain));
      });
    }
    if(options.learn)for(const line of b.text.split('\n')){
      const plain=plainText(line);if(!plain)continue;
      learnAll.push(line);
      // What a credit or ad could be: short lines in the credit windows, and lines that carry a sign anywhere.
      if(creditEdge&&plain.split(/\s+/).length<=10||SCORE_LINK.test(plain)||SCORE_NAMES.test(plain))learnCandidates.push(line);
    }
    if(credits){
      const next:string[]=[],card=lines.length<b.text.split('\n').length;
      let scored=lines.map(line=>({line,...adScore(line,{edge:nearEdge,script,card})}));
      // A line this pass removes makes the cue a card for the rest ("NESTED" over a scored "Proudly presents").
      if(!card&&scored.some(x=>x.score>=SCORE_REMOVE))scored=scored.map(x=>x.score>=SCORE_REMOVE?x:{line:x.line,...adScore(x.line,{edge:nearEdge,script,card:true})});
      for(const {line,score,reasons} of scored){
        if(score>=SCORE_SUSPECT&&reasons[0]!=='ai-marker')memory.suspect(line,score,reasons,score>=SCORE_REMOVE);
        if(score<SCORE_REMOVE)next.push(line);
        // A translator's marker ("skip:sdh") is logged as such, not as a scored credit.
        else log(line,reasons[0]==='ai-marker'?'ai_marker':'score');
      }
      lines=next;
    }
    // Drop cues with no visible text: styling only, or bare dialogue dashes.
    let visible=false;
    lines=lines.filter(line=>{
      if(!line.trim())return true;
      const keep=plainText(line).replace(/^[-–—\s]+$/,'').length>0;
      if(keep)visible=true;
      return keep;
    });
    const text=lines.join('\n');
    if(!visible){
      // A credit cue that ends in a heading: its name may sit in the next cue.
      const last=b.text.split('\n').map(line=>plainText(line)).filter(Boolean).pop();
      if(credits&&last&&HEADING_END.test(last)&&!WORK_HEADING.test(last)&&b.text!=='')pendingHeading=b.end??start;
      removed++;return false;
    }
    if(text===b.text)return true;
    removed++;
    // Text after a blank line in the cue: no blank line may open or close what is left of it.
    while(lines.length&&!lines[0]!.trim())lines.shift();
    while(lines.length&&!lines[lines.length-1]!.trim())lines.pop();
    const rawLines=b.raw.split('\n'),timing=rawLines.findIndex(line=>/-->/.test(line));
    b.raw=rawLines.slice(0,timing+1).concat(lines).join('\n');
    return true;
  });

  if (options.learn) memory.learn(options.learn, learnAll, learnCandidates);
  if (removed === 0) return { content, removed: 0 };

  // Renumber SRT cues so the sequence stays contiguous.
  let n = 0;
  const rebuilt = kept
    .map((b) => {
      if (b.start === null) return b.raw.trim();
      const lines = b.raw.trim().split('\n');
      if (!isVtt && /^\s*\d+\s*$/.test(lines[0] ?? '')) lines.shift();
      n += 1;
      return isVtt ? lines.join('\n').trim() : `${n}\n${lines.join('\n').trim()}`;
    })
    .filter((s) => s.length > 0);

  return { content: rebuilt.join('\n\n') + '\n', removed };
}
