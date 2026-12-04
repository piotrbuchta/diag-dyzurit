// =============================================================================
// DIAG DyżurIT – zasady rozliczeń dyżurów (PWA)
//
// Przeniesione 1:1 z aplikacji Android (źródło prawdy):
//   OnCallRules.kt, PayRules.kt, PolishHolidays.kt, ExportImport.kt
// Zmiana zasad = najpierw w aplikacji, potem tutaj (i w tests.html).
//
// Daty dni („yyyy-MM-dd”) są zwykłymi napisami. Czas interwencji to epoch ms,
// interpretowany w strefie czasowej przeglądarki (jak w telefonie: strefa systemu).
// Kwoty liczone są w GROSZACH (liczby całkowite) z zaokrągleniem HALF_UP – tak jak
// BigDecimal w aplikacji, żeby wyniki zgadzały się co do grosza.
// =============================================================================

export const MINUTE_MS = 60000;
export const HOURS_PER_WORKDAY = 8;
export const ALLOWANCE_WORKDAY_GR = 10500; // 105,00 zł – dzień roboczy (także piątek)
export const ALLOWANCE_DAY_OFF_GR = 15000; // 150,00 zł – sobota, niedziela, święto
export const NET_RATIO_PERCENT = 66;       // netto ≈ brutto × 0,66 (I próg podatkowy)

// -----------------------------------------------------------------------------
// Daty
// -----------------------------------------------------------------------------

const pad2 = (n) => String(n).padStart(2, '0');

/** Date (lokalnie) -> „yyyy-MM-dd”. */
export function toDateStr(date) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** „yyyy-MM-dd” -> Date o północy czasu lokalnego; błędny napis -> null. */
export function parseDateStr(value) {
    if (typeof value !== 'string') return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (!m) return null;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const date = new Date(y, mo - 1, d);
    if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
    return date;
}

export function addDays(dateStr, days) {
    const d = parseDateStr(dateStr);
    d.setDate(d.getDate() + days);
    return toDateStr(d);
}

/** 1 = poniedziałek … 7 = niedziela (jak java.time.DayOfWeek). */
export function dayOfWeek(dateStr) {
    const js = parseDateStr(dateStr).getDay();
    return js === 0 ? 7 : js;
}

export function todayStr() {
    return toDateStr(new Date());
}

// -----------------------------------------------------------------------------
// Święta (PolishHolidays.kt) – liczone algorytmicznie dla każdego roku
// -----------------------------------------------------------------------------

const holidayCache = new Map();

/** Niedziela Wielkanocna (kalendarz gregoriański) – algorytm Meeusa/Jonesa/Butchera. */
export function easterSunday(year) {
    const a = year % 19;
    const b = Math.floor(year / 100);
    const c = year % 100;
    const d = Math.floor(b / 4);
    const e = b % 4;
    const f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4);
    const k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31);
    const day = ((h + l - 7 * m + 114) % 31) + 1;
    return `${year}-${pad2(month)}-${pad2(day)}`;
}

/** Wszystkie święta danego roku: Map „yyyy-MM-dd” -> nazwa. */
export function holidaysFor(year) {
    if (holidayCache.has(year)) return holidayCache.get(year);
    const easter = easterSunday(year);
    const fixed = (m, d) => `${year}-${pad2(m)}-${pad2(d)}`;
    const days = new Map([
        [fixed(1, 1), 'Nowy Rok'],
        [easter, 'Wielkanoc'],
        [addDays(easter, 1), 'Poniedziałek Wielkanocny'],
        [fixed(5, 1), 'Święto Pracy'],
        [fixed(5, 3), 'Święto Konstytucji 3 Maja'],
        [addDays(easter, 49), 'Zielone Świątki'],
        [addDays(easter, 60), 'Boże Ciało'],
        [fixed(8, 15), 'Wniebowzięcie NMP'],
        [fixed(11, 1), 'Wszystkich Świętych'],
        [fixed(11, 11), 'Święto Niepodległości'],
        [fixed(12, 25), 'Boże Narodzenie (1. dzień)'],
        [fixed(12, 26), 'Boże Narodzenie (2. dzień)'],
    ]);
    if (year >= 2011) days.set(fixed(1, 6), 'Trzech Króli');
    if (year >= 2025) days.set(fixed(12, 24), 'Wigilia');
    const sorted = new Map([...days.entries()].sort((x, y) => x[0].localeCompare(y[0])));
    holidayCache.set(year, sorted);
    return sorted;
}

export function holidayName(dateStr) {
    return holidaysFor(Number(dateStr.slice(0, 4))).get(dateStr) || null;
}

export function isHoliday(dateStr) {
    return holidayName(dateStr) !== null;
}

/** Dzień wolny: sobota, niedziela albo święto ustawowe. Firmowe dni wolne NIE są świętem. */
export function isDayOff(dateStr) {
    const dow = dayOfWeek(dateStr);
    return dow === 6 || dow === 7 || isHoliday(dateStr);
}

export function isWeekendDay(dateStr) {
    const dow = dayOfWeek(dateStr);
    return dow === 6 || dow === 7;
}

// -----------------------------------------------------------------------------
// Interwencje (OnCallRules.kt)
// -----------------------------------------------------------------------------

/** Zaokrąglenie: minimum 30 min, powyżej w górę do pełnych 15 min. Zwraca zaokrąglony koniec. */
export function roundEnd(startMs, endMs) {
    let minutes = Math.ceil((endMs - startMs) / MINUTE_MS);
    if (minutes <= 30) {
        minutes = 30;
    } else {
        const remainder = minutes % 15;
        if (remainder !== 0) minutes += 15 - remainder;
    }
    return startMs + minutes * MINUTE_MS;
}

/** Dzień dyżurowy: interwencja rozpoczęta przed 7:00 należy do dyżuru z dnia poprzedniego. */
export function resolveShiftDate(timestamp) {
    const d = new Date(timestamp);
    if (d.getHours() < 7) d.setDate(d.getDate() - 1);
    return toDateStr(d);
}

/** Stawka obowiązująca w danej chwili: 200, 150 albo 0 (praca zasadnicza – nie liczy się). */
export function rateAt(timestamp) {
    const d = new Date(timestamp);
    const hour = d.getHours();
    if (isDayOff(toDateStr(d))) return 200;
    if (hour < 6 || hour >= 22) return 200;
    if (hour < 7 || hour >= 17) return 150;
    return 0;
}

/**
 * Minuta po minucie według FAKTYCZNEGO dnia i godziny danej minuty:
 * sb/nd/święto cała doba 200%; pn–pt 22–06 200%; 06–07 i 17–22 150%; 07–17 nie liczy się.
 */
export function calculateRates(startMs, endMs) {
    let min150 = 0, min200 = 0;
    for (let current = startMs; current < endMs; current += MINUTE_MS) {
        const rate = rateAt(current);
        if (rate === 200) min200++;
        else if (rate === 150) min150++;
    }
    return { min150, min200 };
}

// -----------------------------------------------------------------------------
// Okresy rozliczeniowe (PayRules.kt) – okres „yyyy-MM” = od 26. poprzedniego do 25.
// -----------------------------------------------------------------------------

export function billingPeriodOf(dateStr) {
    let y = Number(dateStr.slice(0, 4));
    let m = Number(dateStr.slice(5, 7));
    if (Number(dateStr.slice(8, 10)) >= 26) {
        m += 1;
        if (m > 12) { m = 1; y += 1; }
    }
    return `${y}-${pad2(m)}`;
}

export function shiftPeriod(period, deltaMonths) {
    const [y, m] = period.split('-').map(Number);
    const d = new Date(y, m - 1 + deltaMonths, 1);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

export function currentBillingPeriod() {
    return billingPeriodOf(todayStr());
}

/** Wszystkie dni okresu: od 26. poprzedniego miesiąca do 25. */
export function daysOfBillingPeriod(period) {
    const prev = shiftPeriod(period, -1);
    const days = [];
    let day = `${prev}-26`;
    const end = `${period}-25`;
    while (day <= end) {
        days.push(day);
        day = addDays(day, 1);
    }
    return days;
}

/** Piątek „ostatniego weekendu”: w pn–pt poprzedni, w sb/nd bieżący. */
export function lastWeekendFriday(today) {
    const dow = dayOfWeek(today);
    const back = dow === 6 ? 1 : dow === 7 ? 2 : dow + 2;
    return addDays(today, -back);
}

// -----------------------------------------------------------------------------
// Pieniądze (PayRules.kt) – wszystko w groszach
// -----------------------------------------------------------------------------

/** num/den zaokrąglone HALF_UP do liczby całkowitej (num ≥ 0, den > 0). */
function divHalfUp(num, den) {
    return Math.floor((2 * num + den) / (2 * den));
}

/** „6 500,50” / „6500.5” -> 650050 groszy; puste, błędne albo ≤ 0 -> null. */
export function parseSalaryToGrosze(text) {
    if (text === null || text === undefined) return null;
    const cleaned = String(text).replace(/[\s ]/g, '').replace(',', '.');
    if (!/^\d+(\.\d{0,2})?$/.test(cleaned) && !/^\d*\.\d{1,2}$/.test(cleaned)) return null;
    const [intPart, fracPart = ''] = cleaned.split('.');
    const gr = Number(intPart || '0') * 100 + Number((fracPart + '00').slice(0, 2));
    return gr > 0 ? gr : null;
}

/** Dni robocze miesiąca kalendarzowego („yyyy-MM”): pn–pt, które nie są świętem. */
export function workingDays(month) {
    const [y, m] = month.split('-').map(Number);
    const length = new Date(y, m, 0).getDate();
    let count = 0;
    for (let d = 1; d <= length; d++) {
        if (!isDayOff(`${month}-${pad2(d)}`)) count++;
    }
    return count;
}

/** Stawka godzinowa (grosze) = pensja / (dni robocze × 8 h), HALF_UP do grosza. */
export function hourlyRateGr(salaryGr, month) {
    const hours = workingDays(month) * HOURS_PER_WORKDAY;
    if (hours <= 0) return null;
    return divHalfUp(salaryGr, hours);
}

export function allowanceForGr(dateStr) {
    return isDayOff(dateStr) ? ALLOWANCE_DAY_OFF_GR : ALLOWANCE_WORKDAY_GR;
}

/** Kwota za minuty: minuty × stawka × mnożnik / 60, HALF_UP do grosza. mnożnik: 150 albo 200 (%). */
function minutesPayGr(minutes, rateGr, multiplierPercent) {
    return divHalfUp(minutes * rateGr * multiplierPercent, 60 * 100);
}

export function netEstimateGr(totalGr) {
    return divHalfUp(totalGr * NET_RATIO_PERCENT, 100);
}

/**
 * Wynik rozliczenia dla wybranych dni dyżurowych (PayRules.computeEarnings).
 * entries – zapisane interwencje; days – wybrane dni („yyyy-MM-dd”); salaryGr – pensja albo null.
 */
export function computeEarnings(entries, days, salaryGr) {
    const daySet = new Set(days);
    const selectedDays = [...daySet].sort();
    const relevant = entries.filter((e) => daySet.has(e.shiftDate));

    // Wymiar z miesiąca okresu rozliczeniowego, do którego należy dzień dyżurowy
    const months = [...new Set(selectedDays.map(billingPeriodOf))];
    const rates = months.map((month) => {
        const wd = workingDays(month);
        return {
            month,
            workingDays: wd,
            workingHours: wd * HOURS_PER_WORKDAY,
            hourlyRateGr: salaryGr ? hourlyRateGr(salaryGr, month) : null,
        };
    });

    let pay150Gr = salaryGr ? 0 : null;
    let pay200Gr = salaryGr ? 0 : null;
    if (salaryGr) {
        for (const rate of rates) {
            if (rate.hourlyRateGr === null) continue;
            const inMonth = relevant.filter((e) => billingPeriodOf(e.shiftDate) === rate.month);
            pay150Gr += minutesPayGr(sum(inMonth, 'min150'), rate.hourlyRateGr, 150);
            pay200Gr += minutesPayGr(sum(inMonth, 'min200'), rate.hourlyRateGr, 200);
        }
    }

    const workdayCount = selectedDays.filter((d) => !isDayOff(d)).length;
    const dayOffCount = selectedDays.length - workdayCount;
    const allowanceWorkdaysGr = ALLOWANCE_WORKDAY_GR * workdayCount;
    const allowanceDaysOffGr = ALLOWANCE_DAY_OFF_GR * dayOffCount;
    const allowanceTotalGr = allowanceWorkdaysGr + allowanceDaysOffGr;
    const totalGr = allowanceTotalGr + (pay150Gr || 0) + (pay200Gr || 0);

    return {
        selectedDays,
        interventions: relevant.length,
        min150: sum(relevant, 'min150'),
        min200: sum(relevant, 'min200'),
        pay150Gr,
        pay200Gr,
        workdayCount,
        dayOffCount,
        allowanceWorkdaysGr,
        allowanceDaysOffGr,
        allowanceTotalGr,
        totalGr,
        netGr: netEstimateGr(totalGr),
        rates,
    };
}

function sum(list, key) {
    return list.reduce((acc, e) => acc + (Number(e[key]) || 0), 0);
}

/** Interwencje pogrupowane według dnia dyżurowego, rosnąco po dacie. */
export function summarizeByShiftDay(entries) {
    const map = new Map();
    for (const e of entries) {
        if (!parseDateStr(e.shiftDate)) continue;
        if (!map.has(e.shiftDate)) map.set(e.shiftDate, []);
        map.get(e.shiftDate).push(e);
    }
    return [...map.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([date, list]) => ({
            date,
            count: list.length,
            min150: sum(list, 'min150'),
            min200: sum(list, 'min200'),
            entries: list.sort((a, b) => a.startTime - b.startTime),
        }));
}

// -----------------------------------------------------------------------------
// Format wymiany danych z aplikacją (ExportImport.kt) – KONTRAKT, nie zmieniać jednostronnie
// -----------------------------------------------------------------------------

export const QR_PREFIX = 'DIAG1:';

/**
 * Normalizuje jeden wpis z eksportu (obiekt z pliku JSON albo wiersz tablicy z kodu QR)
 * tak jak parseExportJson w aplikacji. Zwraca wpis albo null (uszkodzony / trwający).
 */
export function normalizeImported(item) {
    let raw;
    if (Array.isArray(item)) {
        const [uuid, shiftDate, startTime, endTime, min150, min200, client, comment] = item;
        raw = { uuid, shiftDate, startTime, endTime, min150, min200, client, comment };
    } else if (item && typeof item === 'object') {
        raw = item;
    } else {
        return null;
    }
    const uuid = typeof raw.uuid === 'string' ? raw.uuid.trim() : '';
    const startTime = Number(raw.startTime);
    const endTime = raw.endTime === null || raw.endTime === undefined ? NaN : Number(raw.endTime);
    if (!uuid || !(startTime > 0) || !(endTime > startTime)) return null;
    const shiftDate = parseDateStr(raw.shiftDate) ? raw.shiftDate : resolveShiftDate(startTime);
    return {
        uuid,
        shiftDate,
        startTime,
        endTime,
        min150: Math.max(0, Math.trunc(Number(raw.min150) || 0)),
        min200: Math.max(0, Math.trunc(Number(raw.min200) || 0)),
        client: String(raw.client ?? '').trim(),
        comment: String(raw.comment ?? '').trim(),
    };
}

/** Wpis w formacie pliku JSON aplikacji (generateJson) – do kopii bazy, którą czyta też telefon. */
export function toExportJsonObject(e) {
    return {
        uuid: e.uuid,
        shiftDate: e.shiftDate,
        billingPeriod: billingPeriodOf(e.shiftDate),
        startTime: e.startTime,
        endTime: e.endTime,
        isWeekend: isWeekendDay(e.shiftDate), // pole historyczne: sb/nd dnia dyżurowego, bez świąt
        min150: e.min150,
        min200: e.min200,
        client: e.client,
        comment: e.comment,
        syncStatus: 'LOCAL',
    };
}

// -----------------------------------------------------------------------------
// Formatowanie (UiCommon.kt)
// -----------------------------------------------------------------------------

const MONTHS_NOM = ['Styczeń', 'Luty', 'Marzec', 'Kwiecień', 'Maj', 'Czerwiec', 'Lipiec',
    'Sierpień', 'Wrzesień', 'Październik', 'Listopad', 'Grudzień'];
const MONTHS_SHORT = ['sty', 'lut', 'mar', 'kwi', 'maj', 'cze', 'lip', 'sie', 'wrz', 'paź', 'lis', 'gru'];
const DAYS_SHORT = ['pon.', 'wt.', 'śr.', 'czw.', 'pt.', 'sob.', 'niedz.'];
export const DAY_ABBR = ['PN', 'WT', 'ŚR', 'CZ', 'PT', 'SB', 'ND'];

/** „Grudzień 2026” */
export function formatPeriod(period) {
    const [y, m] = period.split('-').map(Number);
    return `${MONTHS_NOM[m - 1]} ${y}`;
}

/** „26.11 – 25.12” */
export function formatPeriodRange(period) {
    const days = daysOfBillingPeriod(period);
    const f = (d) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
    return `${f(days[0])} – ${f(days[days.length - 1])}`;
}

export function monthShort(dateStr) {
    return MONTHS_SHORT[Number(dateStr.slice(5, 7)) - 1];
}

/** 45 -> „45 min”, 60 -> „1 h”, 105 -> „1 h 45 min”. */
export function formatMinutes(minutes) {
    if (minutes < 60) return `${minutes} min`;
    if (minutes % 60 === 0) return `${minutes / 60} h`;
    return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** 1234567 gr -> „12 345,67 zł” */
export function formatMoney(grosze) {
    const negative = grosze < 0;
    const abs = Math.abs(grosze);
    const zl = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return `${negative ? '-' : ''}${zl},${pad2(abs % 100)} zł`;
}

/** „śr. 02.12.2026” */
export function formatDayLong(dateStr) {
    return `${DAYS_SHORT[dayOfWeek(dateStr) - 1]} ${dateStr.slice(8, 10)}.${dateStr.slice(5, 7)}.${dateStr.slice(0, 4)}`;
}

/** „śr. 02.12” */
export function formatDayShort(dateStr) {
    return `${DAYS_SHORT[dayOfWeek(dateStr) - 1]} ${dateStr.slice(8, 10)}.${dateStr.slice(5, 7)}`;
}

/** „14:05” */
export function formatClock(ms) {
    const d = new Date(ms);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** „02.12.2026 14:05” */
export function formatDateTime(ms) {
    const d = new Date(ms);
    return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()} ${formatClock(ms)}`;
}

/** Opis dnia dyżurowego: godziny dyżuru i ewentualnie nazwa święta. */
export function describeShiftDay(dateStr) {
    const holiday = holidayName(dateStr);
    if (holiday) return `${holiday} · dyżur 07:00 → 07:00`;
    if (isWeekendDay(dateStr)) return 'weekend · dyżur 07:00 → 07:00';
    return 'dyżur 17:00 → 07:00';
}

export function dayTypeLabel(dateStr) {
    const holiday = holidayName(dateStr);
    if (holiday) return `święto – ${holiday}`;
    if (isWeekendDay(dateStr)) return dayOfWeek(dateStr) === 6 ? 'sobota' : 'niedziela';
    return 'roboczy';
}

/** Polska odmiana: (5, "wpis", "wpisy", "wpisów") -> „5 wpisów”. */
export function pluralPl(count, one, few, many) {
    const lastTwo = count % 100;
    const last = count % 10;
    let word;
    if (count === 1) word = one;
    else if (last >= 2 && last <= 4 && !(lastTwo >= 12 && lastTwo <= 14)) word = few;
    else word = many;
    return `${count} ${word}`;
}

export const interventionsLabel = (n) => pluralPl(n, 'interwencja', 'interwencje', 'interwencji');
export const entriesLabel = (n) => pluralPl(n, 'wpis', 'wpisy', 'wpisów');
export const daysLabel = (n) => pluralPl(n, 'dzień', 'dni', 'dni');
