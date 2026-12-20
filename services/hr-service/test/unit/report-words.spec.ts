import {
  ATTENDANCE_STATUS_WORD,
  dateTimeText,
  periodLabel,
  wordOf,
} from '../../src/domain/report-words';

describe('wordOf', () => {
  it('gives the word for a known code and prints an unknown one as it came', () => {
    expect(wordOf(ATTENDANCE_STATUS_WORD, 'LATE')).toBe('Terlambat');
    // A member added to the enum later shows up as itself; it never blanks the cell.
    expect(wordOf(ATTENDANCE_STATUS_WORD, 'NEW_STATUS')).toBe('NEW_STATUS');
  });
});

describe('periodLabel', () => {
  it('reads a period as month and year, and leaves anything else alone', () => {
    expect(periodLabel('2026-12')).toBe('Desember 2026');
    expect(periodLabel('2026-13')).toBe('2026-13');
  });
});

describe('dateTimeText', () => {
  it('reads a UTC instant on the Jakarta clock', () => {
    expect(dateTimeText(new Date('2026-12-20T01:03:00Z'), 'Asia/Jakarta')).toBe('20 Desember 2026 08:03');
  });

  it('moves to the next day when the UTC evening is already past midnight in Jakarta', () => {
    expect(dateTimeText(new Date('2026-12-31T17:30:00Z'), 'Asia/Jakarta')).toBe('1 Januari 2027 00:30');
  });

  it('is empty when there is no instant', () => {
    expect(dateTimeText(null, 'Asia/Jakarta')).toBe('');
  });
});
