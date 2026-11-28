import { makeDate, isValidDate, parseDisplayDate, todayLocal, type ISODate } from './dates';
import { parseAmount } from './money';

export interface OcrLine {
  text: string;
  confidence: number; // 0..100
  /** The same line read by a Latin-only pass, which reads dates and amounts far more reliably than the Hebrew pass. */
  numText?: string;
  /** The Latin pass's separate readings of an amount on this line disagreed. */
  amountUnsure?: boolean;
}

export interface Draft {
  transactionDate?: ISODate;
  merchant: string;
  amountAgorot?: number;
  installmentIndex?: number;
  installmentCount?: number;
  explicitChargeDate?: ISODate;
  rawText: string;
  uncertain: string[]; // field names that need review
  /** Short Hebrew reason per uncertain field, shown next to the highlighted field in the review. */
  reasons?: Record<string, string>;
  /** Category text from the statement (e.g. a card company's "sector" column), used only as a suggestion. */
  categoryHint?: string;
  /** Why this row looks unlikely to be a real transaction; such rows start unselected in the review. */
  suspicious?: string;
}

const HEB_MONTHS: Record<string, number> = {
  ינואר: 1, ינו: 1, פברואר: 2, פבר: 2, מרץ: 3, מרס: 3, אפריל: 4, אפר: 4, מאי: 5, יוני: 6, יולי: 7,
  אוגוסט: 8, אוג: 8, ספטמבר: 9, ספט: 9, אוקטובר: 10, אוק: 10, נובמבר: 11, נוב: 11, דצמבר: 12, דצמ: 12,
};

const FULL_DATE = /(\d{1,2})[./-](\d{1,2})[./-](\d{4}|\d{2})(?!\d)/;
const SHORT_DATE = /(?<![\d.,])(\d{1,2})\/(\d{1,2})(?![\d/])/;
const HEB_DATE = /(\d{1,2})\s*ב?([א-ת]{3,8})['׳]?(?:\s+(\d{4}))?/;
const AMOUNT = /-?₪?\s?-?\d{1,3}(?:,\d{3})*\.\d{1,2}(?!\d)-?|-?₪\s?\d+(?:\.\d{1,2})?|-?\d+\.\d{2}(?!\d)/g;
export const INSTALLMENT = /(?:תשלום\s*)?(\d{1,2})\s*(?:מתוך|מ-|\/)\s*(\d{1,2})(?:\s*תשלומים)?/;
export const CHARGE_HINT = /(מועד\s*חיוב|תאריך\s*חיוב|לחיוב\s*ב|חיוב\s*ב|יחויב|חיוב\D{0,30}לתאריך)/;
/** Card-type column of Israeli statements (mobile wallet, standing order, card not shown). */
const CARD_TYPE = /ת+ש['.]?\s?נ?י?י?ד|לא\s?הוצג|ה\S{0,2}קבע/g;
/** Sector column values (e.g. "מכולת/סופר"); kept as a category hint and removed from the merchant name. */
const SECTOR = /[א-ת'"]+\/[א-ת'"]+|שירותי\s*רכב|כלי\s+בית|תש'\s?רשויות|אבזרי\s+אפנה|(?<=\s|^)(?:דלק|ביטוח|שונות|פארמה|תרבות|מחשבים)(?=\s|$)/g;
const NOISE = /^(סה["״]?כ|סך הכל|יתרה|מסגרת|עסקאות|פירוט|חיובים|בחיוב הקרוב|ש["״]?ח)(?=\s|$)/;
/** Words that mark account or offer text (interest, credit line, balances), never a purchase. */
const NON_TX = /(עמלה\s*ברוטו|פ\.\s?עמלה|%\s?עמלה|ריבית|קרדיט|משתנה|רבעוני|מסגרת|יתרת|יתרה|ניצול|זמינה|נקודות|סה["״]?כ|סך הכל|לתשלום|תקרת|אשראי זמין)/;
const PERCENT = /-?\d+(?:[.,]\d+)?\s*%|%\s*-?\d+(?:[.,]\d+)?/g;
const DISCOUNT = /(הנחה|הנחת|הטבה|החזר כספי|קשבק|cashback)/i;
/** A single statement line above this is far more likely a misread (limit, balance) than a purchase. */
const MAX_PLAUSIBLE = 2_000_000; // ₪20,000 in agorot

/**
 * Combines several digit-only readings of one amount: the digits most readings agree on win, and on a tie
 * the longer reading (a dropped digit is a far more common misread than an extra one). Returns the amount
 * with two decimals, or null when no reading looks like an amount with agorot.
 */
export function pickAmountReading(readings: string[]): string | null {
  if (!readings.some((r) => /\d[.,]\d{2}$/.test(r.trim()))) return null;
  const counts = new Map<string, number>();
  for (const r of readings) {
    const d = r.replace(/\D/g, '');
    if (d.length >= 3) counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  let best = '';
  for (const [d, n] of counts) {
    const bn = counts.get(best) ?? 0;
    if (n > bn || (n === bn && d.length > best.length)) best = d;
  }
  if (!best) return null;
  return `${best.slice(0, -2).replace(/^0+(?=\d)/, '')}.${best.slice(-2)}`;
}

/** Marks a field for review with a short reason (the first reason given for a field is kept). */
export function flagField(d: { uncertain: string[]; reasons?: Record<string, string> }, field: string, reason: string): void {
  if (!d.uncertain.includes(field)) d.uncertain.push(field);
  d.reasons ??= {};
  d.reasons[field] ??= reason;
}

/** Card apps print action buttons next to the date under a purchase; they are not part of the row's text. */
const UI_LABELS = /פריס[הת]\s*ל?תשלומים|לפריסה|פרטי\s*(?:ה)?עסקה|לפרטים|פרטים\s*נוספים|הצג\s*עוד|עוד\s*פרטים|לפירוט|פירוט\s*עסקה|לדיווח|שיתוף/g;

/** Infers the year of a dd/mm date with no year: the most recent such date not after today. */
function inferYear(day: number, month: number, today: ISODate): ISODate | null {
  const y = Number(today.slice(0, 4));
  const thisYear = makeDate(y, month, day);
  const candidate = thisYear <= today ? thisYear : makeDate(y - 1, month, day);
  return isValidDate(candidate) ? candidate : null;
}

/** A charge date printed without a year ("לחיוב ב-10/12") is upcoming or recent: take the year nearest today. */
function nearestYear(date: ISODate, today: ISODate): ISODate {
  const t = (d: ISODate) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
  const y = Number(today.slice(0, 4));
  const options = [y - 1, y, y + 1].map((yy) => `${yy}${date.slice(4)}`).filter(isValidDate);
  return options.sort((a, b) => Math.abs(t(a) - t(today)) - Math.abs(t(b) - t(today)))[0] ?? date;
}

export function findDate(text: string, today: ISODate): { date: ISODate; match: string; uncertain: boolean } | null {
  const f = text.match(FULL_DATE);
  if (f) {
    const d = parseDisplayDate(`${f[1]}/${f[2]}/${f[3]}`);
    if (d) return { date: d, match: f[0], uncertain: false };
  }
  const s = text.match(SHORT_DATE);
  if (s) {
    const d = inferYear(Number(s[1]), Number(s[2]), today);
    if (d) return { date: d, match: s[0], uncertain: true };
  }
  const h = text.match(HEB_DATE);
  if (h && HEB_MONTHS[h[2]]) {
    const day = Number(h[1]);
    const month = HEB_MONTHS[h[2]];
    const d = h[3] ? makeDate(Number(h[3]), month, day) : inferYear(day, month, today);
    if (d && isValidDate(d)) return { date: d, match: h[0], uncertain: !h[3] };
  }
  return null;
}

/** The last full date on a line (dd/mm/yy or dd/mm/yyyy). */
function lastDate(text: string, today: ISODate): ReturnType<typeof findDate> {
  const all = [...text.matchAll(new RegExp(FULL_DATE.source, 'g'))];
  for (let i = all.length - 1; i >= 0; i--) {
    const d = findDate(all[i][0], today);
    if (d) return d;
  }
  return findDate(text, today);
}

/** Merchant name from a row's text once dates and amounts are removed. */
function merchantText(text: string, twoPass: boolean): string {
  // A shekel sign misread as a Latin letter sticks to the merchant name ("הצפונm22.00").
  let t = text.replace(/(?<=[א-ת"'״׳])[A-Za-z]{1,2}(?=\s|$)/g, ' ');
  // Two-pass OCR: digits in the Hebrew pass are misreads, and so are lone Hebrew letters.
  const junk = /(^|\s)([\d.,/()|\\$€£%*=₪-]+|[א-ת])(?=\s|$)/g;
  if (twoPass) t = t.replace(junk, ' ').replace(junk, ' ').replace(/(הנחה|הנחת|הטבה)[^]*$/, ' ');
  // A misread digit glued to the end of a Hebrew word ("בע"מ2").
  if (twoPass) t = t.replace(/(?<=[א-ת"״])\d{1,2}(?=\s|$)/g, ' ');
  // Short tokens mixing digits and Latin letters ("250mw") are a misread amount with its shekel sign.
  if (twoPass) t = t.replace(/(^|\s)(?=\S*\d)(?=\S*[A-Za-z])[\dA-Za-z.,]{2,6}(?=\s|$)/g, ' ');
  return cleanMerchant(t.replace(/₪|ש["״]ח/g, ' '));
}

function cleanMerchant(text: string): string {
  return text
    .replace(/[|•·*_~=<>{}[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–:.,]+|[\s\-–:.,]+$/g, '')
    .trim();
}

/**
 * Turns OCR lines of a card statement screenshot into transaction drafts. A line with an amount becomes
 * a draft; a date-only line (a date header) carries its date to the following lines. Fields that could
 * not be read with confidence are listed in `uncertain`. Nothing is invented: lines without an amount
 * are skipped.
 */
export function parseStatement(lines: OcrLine[], today: ISODate = todayLocal()): { drafts: Draft[]; explicitChargeDate?: ISODate } {
  const drafts: Draft[] = [];
  const ownDate = new Set<Draft>();
  // Some apps print the date on its own line under the merchant, others as a header above a group.
  // The first numeric date-only line decides which layout this screenshot uses.
  let layout: 'below' | 'above' | undefined;
  let headerDate: ISODate | undefined;
  let explicitChargeDate: ISODate | undefined;
  // Statements print "total charged on <date>" under each section; that date belongs to the rows above
  // it. A charge date printed before any row (a header) applies to the rows after it.
  let sectionStart = 0;
  let headerCharge: ISODate | undefined;
  // Rows counted when the last date header was read: an installment note must belong to a row under it.
  let draftsAtHeader = 0;
  // A long merchant name can wrap: the line above the amount line (after the row's date) starts the name.
  let pendingName = '';

  for (const line of lines) {
    let text = line.text.replace(/[‎‏]/g, '').trim();
    if (!text) continue;
    // Adjacent amount columns can run together ("267.67267.67"): split after the second decimal digit.
    const splitAmounts = (t: string) => t.replace(/(\d\.\d{2})(?=\d)/g, '$1 ');
    text = splitAmounts(text);
    let num = line.numText ? splitAmounts(line.numText.replace(/[‎‏]/g, '')) : undefined;

    if (CHARGE_HINT.test(text)) {
      const found = (num && lastDate(num, today)) || findDate(text, today);
      // findDate puts a year-less date in the past, but a charge date is usually still ahead.
      const d = found && (found.uncertain ? { ...found, date: nearestYear(found.date, today) } : found);
      if (d) {
        explicitChargeDate = d.date;
        if (drafts.length === 0) headerCharge = d.date;
        for (let k = sectionStart; k < drafts.length; k++) drafts[k].explicitChargeDate ??= d.date;
        sectionStart = drafts.length;
      }
      continue;
    }

    // In the Latin pass a right-to-left table reads backwards, so the first column (purchase date) is the last date.
    const date = (num && lastDate(num, today)) || findDate(text, today);
    if (date) {
      text = text.replace(date.match, ' ');
      if (num) num = num.replace(date.match, ' ');
    }
    // Other full dates on the row (e.g. a currency conversion date) are not installments or amounts.
    const FULL_DATES = new RegExp(FULL_DATE.source, 'g');
    const hadOtherDate = !!num && FULL_DATES.test(num);
    text = text.replace(FULL_DATES, ' ');
    if (num) num = num.replace(FULL_DATES, ' ');
    let categoryHint: string | undefined;
    if (num || CARD_TYPE.test(text)) {
      CARD_TYPE.lastIndex = 0;
      // Two-pass OCR: numbers come from the Latin pass, so drop the Hebrew pass's misread digits and
      // the card-type and sector columns from the merchant text.
      text = text.replace(CARD_TYPE, ' ');
      const sectors = text.match(SECTOR);
      if (sectors) {
        categoryHint = sectors.join(' ');
        text = text.replace(SECTOR, ' ');
      }
    }

    const inst = text.match(INSTALLMENT);
    let installmentIndex: number | undefined;
    let installmentCount: number | undefined;
    if (inst && Number(inst[1]) >= 1 && Number(inst[1]) <= Number(inst[2]) && Number(inst[2]) <= 36) {
      installmentIndex = Number(inst[1]);
      installmentCount = Number(inst[2]);
      text = text.replace(inst[0], ' ');
    }

    // "1 מתוך 2 - סכום העסקה ₪501.02" under a purchase: installment details of the row above; its amount
    // is the whole deal, not a charge.
    const prevRow = drafts[drafts.length - 1];
    if (installmentIndex && !date && prevRow && !prevRow.installmentIndex && /עסק|סכום/.test(text) && (layout !== 'above' || drafts.length > draftsAtHeader)) {
      prevRow.installmentIndex = installmentIndex;
      prevRow.installmentCount = installmentCount;
      prevRow.rawText += `\n${line.text}`;
      continue;
    }

    const hadPercent = PERCENT.test(text);
    PERCENT.lastIndex = 0;
    if (hadPercent || NON_TX.test(text)) {
      // Interest rates, credit lines and balances: not a transaction.
      if (!date || hadPercent) continue;
    }
    text = text.replace(PERCENT, ' ');

    if (num) num = num.replace(PERCENT, ' ');
    const textAmounts = [...text.matchAll(AMOUNT)].map((m) => m[0]);
    const amounts = num ? [...num.matchAll(AMOUNT)].map((m) => m[0]) : textAmounts;
    const parsed = amounts.map((a) => parseAmount(a)).filter((a): a is number => a != null);
    const isDiscount = DISCOUNT.test(text);
    // Foreign purchases list the original amount, commission and the shekel charge: the charge is the largest.
    const isForeign = hadOtherDate || /[$€£]|USD|EUR|GBP|(?<![\d.])\d\.\d{4}(?!\d)/.test(`${num ?? ''} ${text}`);

    if (isDiscount && parsed.length === 1) {
      // A discount on its own line belongs to the purchase above it: keep the purchase at its net amount.
      const prev = drafts[drafts.length - 1];
      if (prev && prev.amountAgorot != null && Math.abs(parsed[0]) < Math.abs(prev.amountAgorot)) {
        prev.amountAgorot = prev.amountAgorot - Math.abs(parsed[0]) * Math.sign(prev.amountAgorot);
        prev.rawText += `\n${line.text}`;
        flagField(prev, 'amountAgorot', `חושב אחרי הנחה של ${(Math.abs(parsed[0]) / 100).toFixed(2)}`);
      }
      continue;
    }

    if (parsed.length === 0) {
      const prevDraft = drafts[drafts.length - 1];
      if (!date && installmentIndex && prevDraft && !prevDraft.installmentIndex) {
        // Installment note on its own line (its date may have been unreadable).
        prevDraft.installmentIndex = installmentIndex;
        prevDraft.installmentCount = installmentCount;
        if (layout !== 'above' && !ownDate.has(prevDraft)) flagField(prevDraft, 'transactionDate', 'התאריך לא נקרא מהצילום');
        continue;
      }
      if (!date) {
        // Text only: in the "date above" layout it may be the first line of a wrapped merchant name.
        const name = merchantText(text, !!num);
        pendingName = layout === 'above' && headerDate && /[א-תA-Za-z]{2}/.test(name) && !NOISE.test(name) && !NON_TX.test(name) && !UI_LABELS.test(name) ? name : '';
        UI_LABELS.lastIndex = 0;
        continue;
      }
      // A date line may also carry an action button ("פריסה לתשלומים"); without it the date stands alone.
      if (cleanMerchant(text.replace(UI_LABELS, ' ')).length > 12) continue;
      pendingName = '';
      const numeric = !HEB_DATE.test(date.match);
      if (numeric && layout === undefined) layout = drafts.length > 0 && !ownDate.has(drafts[drafts.length - 1]) ? 'below' : 'above';
      const prev = drafts[drafts.length - 1];
      if (numeric && layout === 'below' && prev && !ownDate.has(prev)) {
        prev.transactionDate = date.date;
        prev.uncertain = prev.uncertain.filter((f) => f !== 'transactionDate');
        if (prev.reasons) delete prev.reasons.transactionDate;
        if (date.uncertain) flagField(prev, 'transactionDate', 'השנה לא הופיעה בצילום והושלמה');
        if (installmentIndex && !prev.installmentIndex) {
          prev.installmentIndex = installmentIndex;
          prev.installmentCount = installmentCount;
        }
        ownDate.add(prev);
      } else {
        headerDate = date.date; // date header line
        draftsAtHeader = drafts.length;
      }
      continue;
    }
    if (NOISE.test(cleanMerchant(text))) continue;

    for (const a of textAmounts) text = text.replace(a, ' ');
    let merchant = merchantText(text, !!num);
    if (pendingName && !date) merchant = cleanMerchant(`${pendingName} ${merchant}`);
    pendingName = '';
    let amountAgorot = parsed[0];
    if (parsed.length > 1) {
      const abs = parsed.map(Math.abs);
      const big = parsed[abs.indexOf(Math.max(...abs))];
      const small = parsed[abs.indexOf(Math.min(...abs))];
      if (isForeign) {
        amountAgorot = big;
      } else if (isDiscount && Math.abs(small) * 2 < Math.abs(big)) {
        // "purchase … discount": the charge is the purchase minus the discount.
        amountAgorot = big - Math.abs(small) * Math.sign(big);
      } else {
        // Deal total and charge (or price after discount): the charge is the smaller absolute value.
        amountAgorot = small;
      }
    }
    if (amountAgorot === 0) continue;

    const flags = { uncertain: [] as string[], reasons: {} as Record<string, string> };
    const transactionDate = date?.date ?? headerDate;
    // In the "date under the merchant" layout the date line comes next and clears this flag.
    if (!transactionDate) flagField(flags, 'transactionDate', 'לא נמצא תאריך בשורה');
    // A date line right above the row is the row's own date; a date shared by several rows is less certain.
    else if (!date && drafts.length > draftsAtHeader) flagField(flags, 'transactionDate', 'התאריך נלקח מכותרת שמעל השורה');
    else if (date?.uncertain) flagField(flags, 'transactionDate', 'השנה לא הופיעה בצילום והושלמה');
    if (merchant.length < 2) flagField(flags, 'merchant', 'שם בית העסק לא נקרא');
    if (new Set(parsed).size > 1) {
      const list = [...new Set(parsed)].map((a) => (a / 100).toFixed(2)).join(', ');
      flagField(flags, 'amountAgorot', `נמצאו כמה סכומים בשורה (${list}), נבחר ${(amountAgorot / 100).toFixed(2)}`);
    }
    if (line.amountUnsure) flagField(flags, 'amountAgorot', 'הספרות של הסכום לא נקראו בבירור, כדאי להשוות לצילום');
    if (line.confidence < 70) {
      // Low OCR confidence: point at the fields read from the text, unless they already have a reason.
      for (const f of ['merchant', 'amountAgorot', 'transactionDate']) if (f !== 'transactionDate' || date) flagField(flags, f, 'הטקסט בשורה נקרא באיכות נמוכה, כדאי להשוות לצילום');
    }
    const { uncertain, reasons } = flags;

    const draft: Draft = {
      transactionDate: layout === 'below' && !date ? undefined : transactionDate,
      merchant,
      amountAgorot,
      installmentIndex,
      installmentCount,
      rawText: line.text,
      uncertain,
      reasons,
      categoryHint,
    };
    if (Math.abs(amountAgorot) > MAX_PLAUSIBLE) draft.suspicious = 'סכום גבוה במיוחד';
    if (date) ownDate.add(draft);
    drafts.push(draft);
  }

  // Rows that never got a date (and the screenshot does have dated rows) are usually stray text.
  const anyDated = drafts.some((d) => d.transactionDate);
  for (const d of drafts) {
    if (!d.transactionDate && (anyDated || d.merchant.length < 2)) d.suspicious ??= 'לא נמצא תאריך';
  }

  if (headerCharge) for (const d of drafts) d.explicitChargeDate ??= headerCharge;
  return { drafts, explicitChargeDate };
}
