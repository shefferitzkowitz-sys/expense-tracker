import { describe, expect, it } from 'vitest';
import { findDuplicates } from '../src/lib/dedupe';
import { pickAmountReading, parseStatement } from '../src/lib/ocrParser';
import { normalizeMerchant, suggestCategory } from '../src/lib/merchant';
import type { Transaction } from '../src/lib/types';

const base: Transaction = {
  id: 'T1', sourceType: 'card', cardId: 'C1', merchant: 'שופרסל דיל', transactionDate: '2026-10-14', amountAgorot: 24590,
  chargeDate: '2026-11-10', chargeDateSource: 'predicted', status: 'confirmed', createdAt: '', updatedAt: '',
};

describe('duplicates (spec §8)', () => {
  it('re-importing the same line is a possible duplicate', () => {
    const m = findDuplicates([{ cardId: 'C1', merchant: 'שופרסל דיל בע"מ', transactionDate: '2026-10-14', chargeDate: '2026-11-10', amountAgorot: 24590 }], [base]);
    expect(m).toHaveLength(1);
    expect(m[0].kind).toBe('possible');
  });
  it('two legitimate identical charges: only one matches the single existing one', () => {
    const c = { cardId: 'C1', merchant: 'שופרסל דיל', transactionDate: '2026-10-14', chargeDate: '2026-11-10', amountAgorot: 24590 };
    expect(findDuplicates([c, c], [base])).toHaveLength(1);
  });
  it('different card never matches', () => {
    expect(findDuplicates([{ cardId: 'C2', merchant: 'שופרסל דיל', transactionDate: '2026-10-14', chargeDate: '2026-11-10', amountAgorot: 24590 }], [base])).toHaveLength(0);
  });
  it('an imported installment matches its forecast row', () => {
    const forecast = { ...base, id: 'F2', status: 'predicted' as const, installmentGroupId: 'G', installmentIndex: 2, installmentCount: 3, transactionDate: '2026-09-01', amountAgorot: 10000 };
    const m = findDuplicates([{ cardId: 'C1', merchant: 'שופרסל דיל', transactionDate: '2026-09-01', chargeDate: '2026-11-10', amountAgorot: 10000, installmentIndex: 2, installmentCount: 3 }], [forecast]);
    expect(m[0].kind).toBe('installment-forecast');
  });
});

describe('statement parser (spec §7)', () => {
  it('reads date, merchant, amount, installments and date headers', () => {
    const { drafts } = parseStatement([
      { text: '14/10/2026 שופרסל דיל 245.90', confidence: 92 },
      { text: 'יום ג׳, 15 באוקטובר', confidence: 90 },
      { text: 'ACE ראשון לציון תשלום 2 מתוך 6 ₪ 99.90', confidence: 88 },
      { text: 'סה"כ 345.80', confidence: 95 },
      { text: 'blurred text', confidence: 20 },
    ], '2026-11-11');
    expect(drafts).toHaveLength(2);
    expect(drafts[0]).toMatchObject({ transactionDate: '2026-10-14', merchant: 'שופרסל דיל', amountAgorot: 24590 });
    expect(drafts[1]).toMatchObject({ transactionDate: '2026-10-15', amountAgorot: 9990, installmentIndex: 2, installmentCount: 6 });
    expect(drafts[1].merchant).toContain('ACE');
  });
  it('detects an explicit charge date', () => {
    const r = parseStatement([{ text: 'מועד חיוב 10/11/26', confidence: 90 }, { text: '01/10/26 סונול 120.00', confidence: 90 }], '2026-11-11');
    expect(r.explicitChargeDate).toBe('2026-11-10');
    expect(r.drafts[0].explicitChargeDate).toBe('2026-11-10');
  });
});

describe('merchant rules (spec §3)', () => {
  it('suggests category from a local rule', () => {
    const rules = [{ id: 'r', normalizedMerchant: normalizeMerchant('סונול'), categoryId: 'car', enabled: true }];
    expect(suggestCategory('סונול רמת גן', rules)).toBe('car');
  });
});

describe('statement parser layouts', () => {
  it('date (and installments) on the line under the merchant', () => {
    const { drafts } = parseStatement([
      { text: 'שופרסל דיל ₪245.90', confidence: 90 },
      { text: '14/10/2026', confidence: 90 },
      { text: 'ACE רמת גן ₪ 99.90', confidence: 90 },
      { text: '16/10/2026 תשלום 2 מתוך 6', confidence: 90 },
    ], '2026-11-11');
    expect(drafts.map((d) => [d.transactionDate, d.amountAgorot, d.installmentIndex, d.installmentCount])).toEqual([
      ['2026-10-14', 24590, undefined, undefined],
      ['2026-10-16', 9990, 2, 6],
    ]);
    expect(drafts[0].uncertain).not.toContain('transactionDate');
  });
  it('numeric date header above a group', () => {
    const { drafts } = parseStatement([
      { text: '14/10/2026', confidence: 90 },
      { text: 'שופרסל ₪245.90', confidence: 90 },
      { text: 'פז ₪100.00', confidence: 90 },
      { text: '15/10/2026', confidence: 90 },
      { text: 'קפה ₪20.00', confidence: 90 },
    ], '2026-11-11');
    expect(drafts.map((d) => d.transactionDate)).toEqual(['2026-10-14', '2026-10-14', '2026-10-15']);
  });
});

describe('statement parser: card app with dd.mm.yy dates and an installments button', () => {
  it('reads the date under every row, also next to the "פריסה לתשלומים" button', () => {
    const { drafts } = parseStatement([
      { text: 'טעינות "חבר" טעמים 420.00', confidence: 88, numText: 'nmyuv "730" mavyn 420.00' },
      { text: 'פריסה לתשלומים 17.11.26', confidence: 80, numText: 'oan>wnd non) 17.11.26' },
      { text: 'חבר מהסרטסים 114.00', confidence: 85, numText: 'n7DD 114.00' },
      { text: '23.11.26', confidence: 90, numText: '23.11.26' },
      { text: 'סופר דוגמה 54.90', confidence: 90 },
      { text: '24.11.26 פריסה לתשלומים', confidence: 90 },
    ], '2026-11-28');
    expect(drafts.map((d) => [d.transactionDate, d.amountAgorot])).toEqual([
      ['2026-11-17', 42000],
      ['2026-11-23', 11400],
      ['2026-11-24', 5490],
    ]);
    expect(drafts.every((d) => !d.suspicious && !d.uncertain.includes('transactionDate'))).toBe(true);
  });
  it('gives a reason for each field that needs review', () => {
    const { drafts } = parseStatement([
      { text: 'קפה דוגמה 80.00 60.00', confidence: 90 },
      { text: '20/11/2026', confidence: 90 },
      { text: 'ס 30.00', confidence: 50 },
    ], '2026-11-28');
    expect(drafts[0].uncertain).toEqual(['amountAgorot']);
    expect(drafts[0].reasons?.amountAgorot).toContain('80.00');
    expect(drafts[1].uncertain).toContain('merchant');
    expect(drafts[1].reasons?.merchant).toBeTruthy();
    expect(drafts[1].reasons?.transactionDate).toBe('לא נמצא תאריך בשורה');
  });
});

describe('statement parser: card app list (date above each row, charge date without a year)', () => {
  // OCR output of a real card-app screenshot, after the digit-only re-read of the amounts.
  const lines = [
    { text: 'לחיובב-10/12', confidence: 90, numText: "10/12-2 2I'N7" },
    { text: '23/11/26', confidence: 95, numText: '23/11/26' },
    { text: 'שופרסל דיל רמלה לוד              הצפונ\u200em22.00\u200f', confidence: 91, numText: "22.00              OND TI7 NIN 7'T 7019IW" },
    { text: '23/11/26', confidence: 95, numText: '23/11/26' },
    { text: 'שופרסל דיל רמלה לוד             הצפונ 51 250\u200emw\u200f', confidence: 91, numText: "mw 250.51               OND TI7 NIN 7'T 7019IW" },
    { text: '1 מתוך 2 - \u200eDIDO\u200f העסקה₪501.02', confidence: 94, numText: '501.02 N{JOVUN DIDO - 2 [INN 1' },
    { text: '21/11/26', confidence: 91, numText: '21/11/26' },
    { text: 'פז \u200eYELLOW/\u200f לוד                    ויסוצקי 5₪', confidence: 92, numText: "54.35                    1TI¥I10' TI'7 YELLOW/ 19", amountUnsure: true },
    { text: '19/11/26', confidence: 93, numText: '19/11/26' },
    { text: 'מנטה קמעונאות דרכים             בע"מ2', confidence: 92, numText: '71             "YA DOT NINIYNI DOIN 77' },
    { text: 'שדה                                    בוקר 2₪', confidence: 93, numText: 'Ww 21.90                                    JIA NTW' },
  ];
  const { drafts } = parseStatement(lines, '2026-11-28');
  it('a year-less charge date is the upcoming one, not last year', () => {
    expect(drafts.every((d) => d.explicitChargeDate === '2026-12-10')).toBe(true);
  });
  it('rows, amounts and installments', () => {
    expect(drafts.map((d) => [d.transactionDate, d.merchant, d.amountAgorot, d.installmentIndex ?? null])).toEqual([
      ['2026-11-23', 'שופרסל דיל רמלה לוד הצפונ', 2200, null],
      ['2026-11-23', 'שופרסל דיל רמלה לוד הצפונ', 25051, 1],
      ['2026-11-21', 'פז YELLOW/ לוד ויסוצקי', 5435, null],
      ['2026-11-19', 'מנטה קמעונאות דרכים בע"מ שדה בוקר', 2190, null],
    ]);
  });
  it('each row has its own date line, so dates are not flagged; an unsure amount is', () => {
    expect(drafts.map((d) => d.uncertain)).toEqual([[], [], ['amountAgorot'], []]);
    expect(drafts[2].reasons?.amountAgorot).toContain('לא נקראו בבירור');
  });
});

describe('amount re-read vote', () => {
  it('majority wins; a tie goes to the reading with more digits', () => {
    expect(pickAmountReading(['4.35', '5435', '4.35', '54.35'])).toBe('54.35');
    expect(pickAmountReading(['1250.51', '250.51', '250.51', '250.51'])).toBe('250.51');
    expect(pickAmountReading(['22.00', '022.00', '22.00'])).toBe('22.00');
    expect(pickAmountReading(['1,234.50', '1234.50'])).toBe('1234.50');
  });
  it('no reading with agorot: not an amount', () => {
    expect(pickAmountReading(['1386', '1386'])).toBeNull();
  });
});

describe('statement parser: noise and discounts', () => {
  it('skips interest/credit text and percentages', () => {
    const { drafts } = parseStatement([
      { text: 'קרדיט % (משתנה) 17.719% 6 רבעוני 0% או', confidence: 90 },
      { text: 'מסגרת 25,000.00 ₪', confidence: 90 },
      { text: '14/10/2026 שופרסל 245.90', confidence: 90 },
    ], '2026-11-11');
    expect(drafts.map((d) => d.amountAgorot)).toEqual([24590]);
  });
  it('a discount line attaches to the purchase above it as the net amount', () => {
    const { drafts } = parseStatement([
      { text: '14/10/2026 סופר פארם 120.00', confidence: 90 },
      { text: 'הנחה 20.00', confidence: 90 },
      { text: '15/10/2026 פז 50.00', confidence: 90 },
    ], '2026-11-11');
    expect(drafts.map((d) => d.amountAgorot)).toEqual([10000, 5000]);
    expect(drafts[0].uncertain).toContain('amountAgorot');
  });
  it('purchase and discount on the same line give the net amount', () => {
    const { drafts } = parseStatement([{ text: '14/10/2026 סופר פארם 120.00 הנחה 20.00', confidence: 90 }], '2026-11-11');
    expect(drafts[0].amountAgorot).toBe(10000);
  });
  it('deal total and charge on one line still give the charge', () => {
    const { drafts } = parseStatement([{ text: '14/10/2026 ACE 600.00 100.00 תשלום 1 מתוך 6', confidence: 90 }], '2026-11-11');
    expect(drafts[0].amountAgorot).toBe(10000);
  });
  it('dateless and implausible rows are flagged so they start unselected', () => {
    const { drafts } = parseStatement([
      { text: '14/10/2026 שופרסל 245.90', confidence: 90 },
      { text: 'משהו אחר 35.00', confidence: 90 },
      { text: '15/10/2026 משהו 85,000.00', confidence: 90 },
    ], '2026-11-11');
    expect(drafts.map((d) => !!d.suspicious)).toEqual([false, true, true]);
  });
});

describe('statement parser: two-pass OCR (table statements)', () => {
  it('takes dates and amounts from the Latin pass and the merchant from the Hebrew pass', () => {
    const { drafts, explicitChargeDate } = parseStatement([
      { text: 'תאריך כרטיס שם בית עסק ענף סכום', confidence: 90, numText: 'Nnn ...' },
      { text: '6 תש.נייד סופר דוגמה מכולת/סופר 120.00 120.00 הנחה 5.00 ₪ מבצע', confidence: 95, numText: 'XXX 5.00 NNN 120.00 120.00 191D/N7Dn SUPER Tm.wn 11/10/26' },
      { text: '6 תש.נייד תחנת שער דלק 267.67267.67', confidence: 95, numText: '267.67267.67 p71 TM.wn 12/10/26' },
      { text: '6 תש.נייד חנות פארם קניון פארמה 136.27 46.27 תשלום 1 מתוך3', confidence: 95, numText: '31nn 46.27 136.27 NINO Twn 03/11/26' },
      { text: '6 תש.נייד ויקטורי מכולת/סופר 13.9013.90', confidence: 95 },
      { text: 'פה"כ חיוב לתאריך 10/11/26 7,046.89', confidence: 90, numText: '6.44 7,046.89 10/11/26' },
      { text: 'סה"כ חיוב בניכוי ההנחה לתאריך 7,040.45', confidence: 90, numText: '7,040.45 10/11/26' },
    ], '2026-11-11');
    expect(explicitChargeDate).toBe('2026-11-10');
    expect(drafts.map((d) => [d.transactionDate, d.amountAgorot, d.merchant, d.installmentIndex, !!d.suspicious])).toEqual([
      ['2026-10-11', 11500, 'סופר דוגמה', undefined, false],
      ['2026-10-12', 26767, 'תחנת שער', undefined, false],
      ['2026-11-03', 4627, 'חנות פארם קניון', 1, false],
      [undefined, 1390, '6 ויקטורי', undefined, true],
    ]);
    expect(drafts[0].categoryHint).toBe('מכולת/סופר');
  });
});

describe('statement parser: foreign purchases and sections', () => {
  it('foreign row: charge is the shekel amount, purchase date is the first column, commission line skipped', () => {
    const { drafts } = parseStatement([
      { text: 'ל WHOP 39.99 08/11/26 3.1940 3.19130.92', confidence: 93, numText: '130.92 3.19 3.1940 08/11/26 39.99% WHOP 7 07/11/26' },
      { text: '**פ.עמלה: %עמלה: 2.500 | עמלה ברוטו: 3.19 ₪ | %הנחה: 0.00 | סך הנחה : 0.00₪', confidence: 83, numText: '© 0.00: NNN 0 10.00' },
      { text: 'סה"כ חיוב לתאריך 10/11/26 130.92', confidence: 85, numText: '130.92 10/11/26 1INN' },
      { text: '03/11/26 משיכת מזומנים שונות 700.00700.00', confidence: 97, numText: '700.00 700.00 nw DIN 03/11/26' },
      { text: 'סה"כ חיוב לתאריך 05/11/26 700.00', confidence: 91, numText: '700.00 05/11/26 IXN' },
    ], '2026-11-12');
    expect(drafts.map((d) => [d.transactionDate, d.amountAgorot, d.merchant, d.installmentIndex, d.explicitChargeDate])).toEqual([
      ['2026-11-07', 13092, 'WHOP', undefined, '2026-11-10'],
      ['2026-11-03', 70000, 'משיכת מזומנים', undefined, '2026-11-05'],
    ]);
  });
});
