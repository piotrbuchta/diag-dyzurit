// =============================================================================
// DIAG DyżurIT – strona rozliczeń (PWA)
// Wszystkie zasady i obliczenia: rules.js (port 1:1 z aplikacji Android).
// Dane zostają wyłącznie w tej przeglądarce (IndexedDB + localStorage).
// =============================================================================
import {
    QR_PREFIX, addDays, allowanceForGr, billingPeriodOf, calculateRates, computeEarnings,
    currentBillingPeriod, dayOfWeek, dayTypeLabel, daysOfBillingPeriod, describeShiftDay,
    entriesLabel, daysLabel, formatClock, formatDateTime, formatDayLong, formatDayShort, formatMinutes,
    formatMoney, formatPeriod, formatPeriodRange, holidayName, interventionsLabel, isDayOff,
    isWeekendDay, lastWeekendFriday, monthShort, normalizeImported, parseSalaryToGrosze,
    resolveShiftDate, roundEnd, shiftPeriod, summarizeByShiftDay, toDateStr, toExportJsonObject,
    todayStr, ALLOWANCE_WORKDAY_GR, ALLOWANCE_DAY_OFF_GR, HOURS_PER_WORKDAY, MINUTE_MS,
} from './rules.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const pad2 = (n) => String(n).padStart(2, '0');
const WEEKDAYS = ['poniedziałek', 'wtorek', 'środa', 'czwartek', 'piątek', 'sobota', 'niedziela'];
const SALARY_KEY = 'dyzurit.salary';
const TAB_KEY = 'dyzurit.tab';

function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
}

// =============================================================================
// 1. BAZA W PRZEGLĄDARCE (IndexedDB)
// =============================================================================
const DB_NAME = 'OnCallDB';
const DB_VERSION = 2; // v2: zasady z aplikacji 1.4, magazyn 'meta' (zaznaczone dni, folder importu)
let db;

/** Rekord zapisywany w bazie: pola kontraktu + źródło (tylko lokalnie). */
function makeRecord(e, source) {
    return {
        uuid: e.uuid,
        shiftDate: e.shiftDate,
        billingPeriod: billingPeriodOf(e.shiftDate),
        startTime: e.startTime,
        endTime: e.endTime,
        isWeekend: isWeekendDay(e.shiftDate),
        min150: e.min150,
        min200: e.min200,
        client: e.client || '',
        comment: e.comment || '',
        syncStatus: 'LOCAL',
        source, // 'qr' | 'json' | 'pwa'
        updatedAt: Date.now(),
    };
}

/** Migracja wpisów ze starej wersji strony: ręczne wpisy przeliczone według zasad aplikacji. */
function migrateV1Record(r) {
    const source = r.syncStatus === 'ANDROID_QR' ? 'qr' : r.syncStatus === 'ANDROID_JSON' ? 'json' : 'pwa';
    if (source !== 'pwa') return makeRecord(r, source);
    const endTime = roundEnd(r.startTime, r.endTime);
    const { min150, min200 } = calculateRates(r.startTime, endTime);
    return makeRecord({ ...r, endTime, min150, min200, shiftDate: resolveShiftDate(r.startTime) }, 'pwa');
}

function openDB() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (event) => {
            const database = req.result;
            const tx = req.transaction;
            let store;
            if (!database.objectStoreNames.contains('interventions')) {
                store = database.createObjectStore('interventions', { keyPath: 'uuid' });
                store.createIndex('period', 'billingPeriod', { unique: false });
            } else {
                store = tx.objectStore('interventions');
            }
            if (!database.objectStoreNames.contains('meta')) {
                database.createObjectStore('meta', { keyPath: 'key' });
            }
            if (event.oldVersion === 1) {
                store.openCursor().onsuccess = (ev) => {
                    const cursor = ev.target.result;
                    if (!cursor) return;
                    try { cursor.update(migrateV1Record(cursor.value)); } catch (e) { console.warn('Migracja wpisu', e); }
                    cursor.continue();
                };
            }
        };
        req.onsuccess = () => {
            const database = req.result;
            // Nowsza wersja strony otwarta w innej karcie – zwalniamy bazę, żeby mogła się zaktualizować
            database.onversionchange = () => {
                database.close();
                toast('Strona została zaktualizowana w innej karcie – odśwież tę kartę.', true);
            };
            resolve(database);
        };
        req.onerror = () => reject(req.error);
        req.onblocked = () => toast('Zamknij inne karty z tą stroną, żeby zaktualizować bazę.', true);
    });
}

function reqToPromise(req) {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

function runTx(stores, mode, work) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(stores, mode);
        work(tx);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
    });
}

const dbAllEntries = () => reqToPromise(db.transaction('interventions').objectStore('interventions').getAll());
const dbPutEntries = (records) => runTx('interventions', 'readwrite', (tx) => {
    const store = tx.objectStore('interventions');
    records.forEach((r) => store.put(r));
});
const dbDeleteEntry = (uuid) => runTx('interventions', 'readwrite', (tx) => tx.objectStore('interventions').delete(uuid));
const metaGet = (key) => reqToPromise(db.transaction('meta').objectStore('meta').get(key));
const metaAll = () => reqToPromise(db.transaction('meta').objectStore('meta').getAll());
const metaSet = (value) => runTx('meta', 'readwrite', (tx) => tx.objectStore('meta').put(value));
const metaDelete = (key) => runTx('meta', 'readwrite', (tx) => tx.objectStore('meta').delete(key));

// =============================================================================
// 2. STAN
// =============================================================================
const state = {
    period: currentBillingPeriod(),
    tab: 'calc',
    entries: [],
    daySel: {},          // okres -> { extra: [dni bez interwencji dodane ręcznie], excluded: [dni z interwencjami odznaczone] }
    expandedUuid: null,
};

async function reloadEntries() {
    state.entries = (await dbAllEntries()).filter((e) => e && e.uuid && e.shiftDate);
}

/** Prawidłowo zapisane wpisy (z klientem) – tylko one liczą się do pieniędzy, jak w aplikacji. */
const completedEntries = () => state.entries.filter((e) => (e.client || '').trim() !== '');

function getSalaryText() {
    try { return localStorage.getItem(SALARY_KEY) || ''; } catch { return ''; }
}
function setSalaryText(value) {
    try { localStorage.setItem(SALARY_KEY, value); } catch { /* tryb prywatny */ }
}
const getSalaryGr = () => parseSalaryToGrosze(getSalaryText());

/** Ustawienia ze starej wersji strony: przejmujemy pensję, stawkę godzinową pomijamy (aplikacja liczy z pensji). */
function migrateOldSettings() {
    try {
        const type = localStorage.getItem('userRateType');
        const value = localStorage.getItem('userRateValue');
        if (type === 'MONTHLY_BASE' && value && !localStorage.getItem(SALARY_KEY)) {
            localStorage.setItem(SALARY_KEY, String(value).replace('.', ','));
        }
        localStorage.removeItem('userRateType');
        localStorage.removeItem('userRateValue');
    } catch { /* brak dostępu */ }
}

// ---------------------------------------------------------------- wybrane dni dyżurowe
function daysWithEntries() {
    return new Set(completedEntries().map((e) => e.shiftDate));
}

/** Domyślnie: dni z interwencjami; plus ręcznie dodane, minus ręcznie odznaczone. */
function selectedDaysFor(period) {
    const withEntries = daysWithEntries();
    const sel = state.daySel[period];
    const extra = new Set(sel?.extra || []);
    const excluded = new Set(sel?.excluded || []);
    return daysOfBillingPeriod(period).filter((d) => (withEntries.has(d) && !excluded.has(d)) || extra.has(d));
}

async function setSelection(period, daysSet) {
    const periodDays = daysOfBillingPeriod(period);
    const withEntries = daysWithEntries();
    const extra = periodDays.filter((d) => daysSet.has(d) && !withEntries.has(d));
    const excluded = periodDays.filter((d) => !daysSet.has(d) && withEntries.has(d));
    const key = `daySel:${period}`;
    if (!extra.length && !excluded.length) {
        delete state.daySel[period];
        await metaDelete(key);
    } else {
        state.daySel[period] = { extra, excluded };
        await metaSet({ key, extra, excluded });
    }
}

// =============================================================================
// 3. WIDOKI
// =============================================================================
const TAB_TITLES = { calc: 'Rozliczenie', history: 'Historia', sync: 'Telefon i import' };

function showTab(tab) {
    state.tab = tab;
    $$('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${tab}`));
    $('#tab-subtitle').textContent = TAB_TITLES[tab];
    try { localStorage.setItem(TAB_KEY, tab); } catch { /* */ }
    window.scrollTo({ top: 0 });
}

function setPeriod(period) {
    state.period = period;
    state.expandedUuid = null;
    renderAll();
}

function renderAll() {
    renderPeriodBars();
    renderCalendar();
    renderResult();
    renderHistory();
    renderSyncStats();
}

function renderPeriodBars() {
    const isCurrent = state.period === currentBillingPeriod();
    $$('[data-period-bar]').forEach((bar) => {
        $('[data-period-name]', bar).textContent = formatPeriod(state.period);
        $('[data-period-range]', bar).textContent = formatPeriodRange(state.period);
        $('[data-period-today]', bar).classList.toggle('show', !isCurrent);
    });
}

// ---------------------------------------------------------------- kalendarz (CalculatorScreen)
function renderCalendar() {
    const periodDays = daysOfBillingPeriod(state.period);
    const selected = new Set(selectedDaysFor(state.period));
    const withEntries = daysWithEntries();
    const counts = new Map();
    completedEntries().forEach((e) => counts.set(e.shiftDate, (counts.get(e.shiftDate) || 0) + 1));
    const today = todayStr();

    const html = [];
    ['Pn', 'Wt', 'Śr', 'Cz', 'Pt', 'Sb', 'Nd'].forEach((n, i) => {
        html.push(`<div class="cal-head${i >= 5 ? ' off' : ''}">${n}</div>`);
    });
    for (let i = 1; i < dayOfWeek(periodDays[0]); i++) html.push('<div class="cal-empty"></div>');
    for (const day of periodDays) {
        const dom = Number(day.slice(8, 10));
        const label = dom === 1 ? `<span class="first">1 ${monthShort(day)}</span>` : String(dom);
        const holiday = holidayName(day);
        const count = counts.get(day) || 0;
        const tip = [
            formatDayLong(day),
            holiday || (isWeekendDay(day) ? 'weekend' : 'dzień roboczy'),
            `ryczałt ${formatMoney(allowanceForGr(day))}`,
            count ? interventionsLabel(count) : 'bez interwencji',
        ].join(' · ');
        const cls = ['cal-day'];
        if (selected.has(day)) cls.push('selected');
        if (isDayOff(day)) cls.push('off');
        if (day === today) cls.push('today');
        html.push(`<button type="button" class="${cls.join(' ')}" data-day="${day}" title="${escapeHtml(tip)}">
            ${label}<span class="dot">${withEntries.has(day) ? '•' : '&nbsp;'}</span></button>`);
    }
    $('#calendar').innerHTML = html.join('');
}

// ---------------------------------------------------------------- wynik (ResultCard)
function moneyLine(label, gr) {
    return `<div class="result-line"><span class="label">${label}</span><span class="value">${formatMoney(gr)}</span></div>`;
}

function renderResult() {
    const card = $('#result-card');
    const salaryGr = getSalaryGr();
    const days = selectedDaysFor(state.period);
    const custom = Boolean(state.daySel[state.period]);
    const customNote = custom
        ? `<div class="selection-note">Zaznaczenie zmienione ręcznie<button class="btn btn-text small" data-quick="entries">Przywróć dni z interwencjami</button></div>`
        : '';

    if (!days.length) {
        card.innerHTML = `<h3>Razem · ${formatPeriod(state.period)}</h3>
            <p class="muted" style="margin:6px 0 0">Zaznacz dni dyżurowe w kalendarzu – ryczałt należy się za każdy dzień dyżuru.</p>
            ${custom ? `<div style="margin-top:10px">${customNote}</div>` : ''}`;
        $('#btn-excel').disabled = true;
        return;
    }
    $('#btn-excel').disabled = false;

    const r = computeEarnings(completedEntries(), days, salaryGr);
    const range = days.length === 1
        ? formatDayShort(days[0])
        : `${formatDayShort(days[0])} – ${formatDayShort(days[days.length - 1])}`;
    const pendingInSelection = state.entries.filter((e) => !(e.client || '').trim() && days.includes(e.shiftDate)).length;

    const parts = [];
    parts.push(`<h3>Wybrane dni dyżurowe: ${days.length} <span class="muted" style="font-weight:400">(${range})</span></h3>`);
    if (custom) parts.push(customNote);

    parts.push(`<div class="result-section">Interwencje: ${interventionsLabel(r.interventions)}</div>`);
    if (salaryGr) {
        parts.push(moneyLine(`150%: ${formatMinutes(r.min150)}`, r.pay150Gr));
        parts.push(moneyLine(`200%: ${formatMinutes(r.min200)}`, r.pay200Gr));
    } else {
        parts.push(`<div class="result-line"><span class="label">150%: ${formatMinutes(r.min150)} · 200%: ${formatMinutes(r.min200)}</span></div>`);
        parts.push(`<div class="warn-text">Podaj pensję, żeby przeliczyć interwencje na złotówki.</div>`);
    }

    parts.push(`<div class="result-section">Ryczałt za dyżury:</div>`);
    if (r.workdayCount > 0) parts.push(moneyLine(`${r.workdayCount} × ${formatMoney(ALLOWANCE_WORKDAY_GR)} (dni robocze)`, r.allowanceWorkdaysGr));
    if (r.dayOffCount > 0) parts.push(moneyLine(`${r.dayOffCount} × ${formatMoney(ALLOWANCE_DAY_OFF_GR)} (sb, nd, święta)`, r.allowanceDaysOffGr));

    parts.push('<hr class="divider">');
    parts.push(`<div class="result-total"><span class="label">${salaryGr ? 'Razem brutto' : 'Razem brutto (tylko ryczałt)'}</span><span class="value">${formatMoney(r.totalGr)}</span></div>`);
    parts.push(`<div class="result-total net"><span class="label">Na rękę (netto)</span><span class="value">${formatMoney(r.netGr)}</span></div>`);
    parts.push(`<div class="rate-note" style="margin-top:2px">Netto szacunkowo: brutto × 0,66 (I próg podatkowy) – tak samo jak w aplikacji.</div>`);

    if (pendingInSelection > 0) {
        parts.push(`<div class="warn-text" style="margin-top:6px">⚠️ ${interventionsLabel(pendingInSelection)} z tych dni nie ma klienta i nie jest liczona – uzupełnij w Historii.</div>`);
    }
    if (salaryGr) {
        r.rates.forEach((rate) => {
            parts.push(`<div class="rate-note">Stawka (wymiar okresu ${formatPeriod(rate.month)}): ${rate.workingDays} dni rob. × ${HOURS_PER_WORKDAY} h = ${rate.workingHours} h${rate.hourlyRateGr !== null ? ` → ${formatMoney(rate.hourlyRateGr)}/h` : ''}</div>`);
        });
    }
    card.innerHTML = parts.join('');
}

// ---------------------------------------------------------------- historia (HistoryScreen + SummaryScreen)
function rateDotColor(e) {
    if (e.min200 > 0) return 'var(--rate200-dot)';
    if (e.min150 > 0) return 'var(--rate150)';
    return 'var(--text-secondary)';
}

function rateTags(min150, min200) {
    const tags = [];
    if (min150 > 0) tags.push(`<span class="tag tag-150">150% · ${formatMinutes(min150)}</span>`);
    if (min200 > 0) tags.push(`<span class="tag tag-200">200% · ${formatMinutes(min200)}</span>`);
    if (!min150 && !min200) tags.push('<span class="tag tag-none">poza dyżurem · 0 min</span>');
    return tags.join('');
}

const SOURCE_LABEL = { qr: 'z telefonu (kod QR)', json: 'z telefonu (plik)', pwa: 'dodany na stronie' };

function renderHistory() {
    const periodEntries = state.entries.filter((e) => billingPeriodOf(e.shiftDate) === state.period);
    const days = summarizeByShiftDay(periodEntries).reverse();
    const list = $('#history-list');

    if (!days.length) {
        list.innerHTML = `<div class="card empty"><div class="icon">📭</div><b>Brak wpisów w tym okresie</b>
            Zaimportuj dane z telefonu w zakładce <a href="#" data-goto="sync">Telefon</a> albo zmień okres strzałkami.</div>`;
    } else {
        list.innerHTML = days.map((day) => `
            <div class="card day-card">
                <div class="day-head">
                    <span class="date${isDayOff(day.date) ? ' off' : ''}">${formatDayShort(day.date)}</span>
                    <span class="desc">${escapeHtml(describeShiftDay(day.date).replace('dyżur ', ''))}</span>
                    <span class="count">${interventionsLabel(day.count)}</span>
                </div>
                ${day.entries.map(renderEntry).join('')}
            </div>`).join('');
    }

    // Podsumowanie okresu (PeriodTotalCard)
    const completed = periodEntries.filter((e) => (e.client || '').trim());
    const min150 = completed.reduce((a, e) => a + e.min150, 0);
    const min200 = completed.reduce((a, e) => a + e.min200, 0);
    const daysCount = new Set(completed.map((e) => e.shiftDate)).size;
    const selectedCount = selectedDaysFor(state.period).length;
    const missing = periodEntries.length - completed.length;
    const part = (m) => (m >= 60 ? `${formatMinutes(m)} <span class="muted small">(${m} min)</span>` : formatMinutes(m));
    $('#period-summary').innerHTML = `
        <h3>Razem · ${formatPeriod(state.period)}</h3>
        <div class="big">${interventionsLabel(completed.length)}</div>
        <div class="stats">
            <div class="stat"><div class="k">Dni z interwencjami</div><div class="v">${daysCount}</div></div>
            <div class="stat"><div class="k">Łącznie</div><div class="v">${formatMinutes(min150 + min200)}</div></div>
            <div class="stat"><div class="k">150%</div><div class="v" style="color:var(--rate150)">${part(min150)}</div></div>
            <div class="stat"><div class="k">200%</div><div class="v" style="color:var(--rate200)">${part(min200)}</div></div>
        </div>
        ${missing ? `<p class="warn-text" style="margin:10px 0 0">⚠️ ${entriesLabel(missing)} bez klienta – nie liczą się do rozliczenia.</p>` : ''}
        <hr class="divider">
        <div class="result-line"><span class="label">Dni dyżurowe do ryczałtu: ${selectedCount}</span>
            <button class="btn btn-text" data-goto="calc">Rozliczenie →</button></div>`;
}

function renderEntry(e) {
    const open = state.expandedUuid === e.uuid;
    const duration = Math.round((e.endTime - e.startTime) / MINUTE_MS);
    const client = (e.client || '').trim();
    return `
        <div class="entry${open ? ' open' : ''}" data-uuid="${escapeHtml(e.uuid)}">
            <button type="button" class="entry-row" data-act="toggle">
                <span class="rdot" style="background:${rateDotColor(e)}"></span>
                <span class="time">${formatClock(e.startTime)}–${formatClock(e.endTime)}</span>
                <span class="client${client ? '' : ' missing'}">${client ? escapeHtml(client) : 'brak klienta'}</span>
                <span class="dur">${formatMinutes(duration)}</span>
                <span class="chev">▼</span>
            </button>
            <div class="entry-body">
                <div class="tags">${rateTags(e.min150, e.min200)}</div>
                <div class="meta">${formatDateTime(e.startTime)} → ${formatDateTime(e.endTime)} · ${SOURCE_LABEL[e.source] || 'z telefonu'}</div>
                <div class="field"><label>Klient</label><input data-field="client" value="${escapeHtml(e.client)}" list="clients-list"></div>
                <div class="field"><label>Komentarz</label><textarea data-field="comment" rows="2">${escapeHtml(e.comment)}</textarea></div>
                <div class="entry-actions">
                    <button type="button" class="tag tag-action" data-act="times">🕑 Godziny</button>
                    <button type="button" class="tag tag-action danger" data-act="delete">🗑 Usuń</button>
                    <span class="spacer"></span>
                    <button type="button" class="btn btn-primary" data-act="save">Zapisz</button>
                </div>
            </div>
        </div>`;
}

function renderClientsList() {
    const freq = new Map();
    state.entries.forEach((e) => {
        const c = (e.client || '').trim();
        if (c) freq.set(c, (freq.get(c) || 0) + 1);
    });
    $('#clients-list').innerHTML = [...freq.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 200)
        .map(([c]) => `<option value="${escapeHtml(c)}">`).join('');
}

function renderSyncStats() {
    const n = state.entries.length;
    if (!n) {
        $('#db-stats').textContent = 'Brak zapisanych wpisów.';
    } else {
        const sorted = [...state.entries].sort((a, b) => a.shiftDate.localeCompare(b.shiftDate));
        $('#db-stats').textContent = `${entriesLabel(n)} · od ${formatDayLong(sorted[0].shiftDate)} do ${formatDayLong(sorted[n - 1].shiftDate)}`;
    }
    renderClientsList();
}

// =============================================================================
// 4. DODAWANIE I EDYCJA (InterventionTimeDialog + saveInterventionTimes)
// =============================================================================
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const dlgEntry = $('#dlg-entry');
let editing = null; // { original, initStart, initEnd }

const toInputValue = (ms) => {
    const d = new Date(ms);
    return `${toDateStr(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const fromInputValue = (v) => (v ? new Date(v).getTime() : NaN);

function openEntryDialog(original = null) {
    const now = new Date();
    now.setSeconds(0, 0);
    const startMs = original ? original.startTime : now.getTime() - 30 * MINUTE_MS;
    const endMs = original ? original.endTime : now.getTime();
    editing = { original, initStart: toInputValue(startMs), initEnd: toInputValue(endMs) };
    $('#dlg-entry-title').textContent = original ? 'Zmień interwencję' : 'Dodaj interwencję';
    $('#inp-start').value = editing.initStart;
    $('#inp-end').value = editing.initEnd;
    $('#inp-client').value = original?.client || '';
    $('#inp-comment').value = original?.comment || '';
    updateEntryPreview();
    dlgEntry.showModal();
    (original ? $('#inp-start') : $('#inp-client')).focus();
}

/** Odczyt z formularza. Niezmieniona minuta = oryginalny znacznik (z sekundami), jak w aplikacji. */
function readEntryTimes() {
    const startVal = $('#inp-start').value;
    const endVal = $('#inp-end').value;
    const o = editing.original;
    const startMs = o && startVal === editing.initStart ? o.startTime : fromInputValue(startVal);
    const endChanged = !o || endVal !== editing.initEnd;
    const endMs = endChanged ? fromInputValue(endVal) : o.endTime;
    let error = null;
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) error = 'Podaj start i koniec.';
    else if (endMs <= startMs) error = 'Koniec musi być później niż start.';
    else if (endMs - startMs > MAX_DURATION_MS) error = 'Interwencja nie może trwać dłużej niż 24 h.';
    else if (endChanged && endMs > Date.now()) error = 'Koniec nie może być w przyszłości.';
    return { startMs, endMs, error };
}

function updateEntryPreview() {
    const { startMs, endMs, error } = readEntryTimes();
    const box = $('#entry-preview');
    if (error) {
        box.innerHTML = `<span class="err">${error}</span>`;
        $('#btn-entry-save').disabled = true;
        return;
    }
    const rounded = roundEnd(startMs, endMs);
    const { min150, min200 } = calculateRates(startMs, rounded);
    const shift = resolveShiftDate(startMs);
    box.innerHTML = `Po zaokrągleniu koniec: <b style="color:#fff">${formatDateTime(rounded)}</b><br>
        150%: ${min150} min | 200%: ${min200} min<br>
        Dyżur z dnia: ${formatDayLong(shift)} · okres ${formatPeriod(billingPeriodOf(shift))}`;
    $('#btn-entry-save').disabled = false;
}

async function saveEntryFromDialog() {
    const { startMs, endMs, error } = readEntryTimes();
    if (error) return;
    const client = $('#inp-client').value.trim();
    if (!client) {
        toast('Podaj nazwę klienta.', true);
        $('#inp-client').focus();
        return;
    }
    const o = editing.original;
    const endTime = roundEnd(startMs, endMs);
    const { min150, min200 } = calculateRates(startMs, endTime);
    const record = makeRecord({
        uuid: o ? o.uuid : crypto.randomUUID(),
        shiftDate: resolveShiftDate(startMs),
        startTime: startMs,
        endTime,
        min150,
        min200,
        client,
        comment: $('#inp-comment').value.trim(),
    }, o ? o.source : 'pwa');
    const overlap = state.entries.find((e) => e.uuid !== record.uuid && e.startTime < endTime && e.endTime > startMs);
    await dbPutEntries([record]);
    dlgEntry.close();
    await reloadEntries();
    state.expandedUuid = record.uuid;
    state.period = billingPeriodOf(record.shiftDate);
    renderAll();
    toast(overlap
        ? `Zapisano, ale uwaga: nakłada się na wpis od ${formatDateTime(overlap.startTime)}`
        : (o ? 'Zaktualizowano' : 'Dodano interwencję'));
}

// =============================================================================
// 5. IMPORT Z TELEFONU (kontrakt: DIAG1: + GZIP + Base64 albo plik JSON)
// =============================================================================
async function gunzipBase64(base64) {
    const bin = atob(base64.replace(/\s+/g, ''));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).text();
}

/** Tekst z kodu QR albo z pliku -> tablica wpisów (surowych). */
async function parsePayload(text) {
    const t = String(text || '').trim().replace(/^﻿/, '');
    let data;
    if (t.startsWith(QR_PREFIX)) {
        try {
            data = JSON.parse(await gunzipBase64(t.slice(QR_PREFIX.length)));
        } catch {
            throw new Error('Kod DIAG1: jest uszkodzony albo niepełny.');
        }
    } else if (t.startsWith('[')) {
        try { data = JSON.parse(t); } catch { throw new Error('Plik JSON jest uszkodzony.'); }
    } else {
        throw new Error('To nie jest eksport DyżurIT (oczekiwano kodu DIAG1:… albo pliku .json z aplikacji).');
    }
    if (!Array.isArray(data)) throw new Error('Nieprawidłowa struktura danych – oczekiwano listy wpisów.');
    return data;
}

const sameEntry = (a, b) => a.shiftDate === b.shiftDate && a.startTime === b.startTime && a.endTime === b.endTime
    && a.min150 === b.min150 && a.min200 === b.min200 && (a.client || '') === b.client && (a.comment || '') === b.comment;

/**
 * Zapisuje wpisy z telefonu. Nowe -> dodane; istniejące (ten sam uuid) i różne -> zaktualizowane
 * (telefon jest źródłem prawdy); identyczne -> bez zmian. Minuty 150/200 bierzemy z telefonu.
 */
async function importItems(rawItems, source, label) {
    const existing = new Map(state.entries.map((e) => [e.uuid, e]));
    const report = { label, added: 0, updated: 0, same: 0, invalid: 0, periods: new Map() };
    const toWrite = new Map();
    for (const item of rawItems) {
        const n = normalizeImported(item);
        if (!n) { report.invalid++; continue; }
        const period = billingPeriodOf(n.shiftDate);
        report.periods.set(period, (report.periods.get(period) || 0) + 1);
        const old = existing.get(n.uuid);
        if (!old) report.added++;
        else if (sameEntry(old, n)) { report.same++; continue; }
        else report.updated++;
        const record = makeRecord(n, source);
        toWrite.set(n.uuid, record);
        existing.set(n.uuid, record);
    }
    if (toWrite.size) await dbPutEntries([...toWrite.values()]);
    await reloadEntries();

    if (report.periods.size) {
        state.period = [...report.periods.keys()].sort().pop(); // najnowszy okres z importu
    }
    state.expandedUuid = null;
    renderAll();
    showReport(report);
    const changed = report.added + report.updated;
    if (!changed && !report.same) {
        toast('Nie znaleziono żadnych zakończonych wpisów do importu.', true);
    } else {
        toast(changed
            ? `Zaimportowano: nowe ${report.added}, zaktualizowane ${report.updated}${report.same ? `, bez zmian ${report.same}` : ''}`
            : `Wszystko już było (${entriesLabel(report.same)} bez zmian)`);
    }
    return report;
}

function showReport(report, error = null) {
    const card = $('#import-report');
    card.classList.remove('hidden');
    if (error) {
        card.innerHTML = `<div class="card-title-row"><h3>⚠️ Import nieudany</h3><span class="small muted">${escapeHtml(report?.label || '')}</span></div>
            <p class="warn-text" style="margin:0">${escapeHtml(error)}</p>`;
        return;
    }
    const periods = [...report.periods.entries()].sort((a, b) => b[0].localeCompare(a[0]));
    card.innerHTML = `
        <div class="card-title-row"><h3>✅ Import zakończony</h3><span class="small muted">${escapeHtml(report.label)} · ${formatClock(Date.now())}</span></div>
        <div class="report">
            <div class="row"><span>Nowe wpisy</span><b>${report.added}</b></div>
            <div class="row"><span>Zaktualizowane (zmienione w telefonie)</span><b>${report.updated}</b></div>
            <div class="row"><span>Bez zmian</span><b>${report.same}</b></div>
            ${report.invalid ? `<div class="row"><span>Pominięte (uszkodzone lub trwające)</span><b>${report.invalid}</b></div>` : ''}
            ${periods.length ? `<div class="periods">${periods.map(([p, c]) =>
                `<button class="chip" data-open-period="${p}">${formatPeriod(p)} · ${entriesLabel(c)} →</button>`).join('')}</div>` : ''}
        </div>`;
}

async function importTexts(texts, source, label) {
    const items = [];
    const errors = [];
    for (const t of texts) {
        try { items.push(...await parsePayload(t)); } catch (e) { errors.push(e.message); }
    }
    if (!items.length) {
        const msg = errors[0] || 'Brak danych do importu.';
        showReport({ label }, msg);
        toast(msg, true);
        return null;
    }
    const report = await importItems(items, source, label);
    if (errors.length) toast(`Część danych pominięto: ${errors[0]}`, true);
    return report;
}

// ---------------------------------------------------------------- kod QR z obrazu
let nativeQrDetector; // undefined = jeszcze nie sprawdzano, null = brak
async function getNativeDetector() {
    if (nativeQrDetector !== undefined) return nativeQrDetector;
    nativeQrDetector = null;
    try {
        if ('BarcodeDetector' in window) {
            const formats = await window.BarcodeDetector.getSupportedFormats();
            if (formats.includes('qr_code')) nativeQrDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
        }
    } catch { /* brak wsparcia (np. Chrome na Windows) */ }
    return nativeQrDetector;
}

/** Odczyt kodu QR z obrazu/klatki. source: ImageBitmap | HTMLVideoElement. */
async function decodeQr(source, width, height, canvas) {
    const detector = await getNativeDetector();
    if (detector) {
        try {
            const codes = await detector.detect(source);
            if (codes.length) return codes[0].rawValue;
        } catch { /* spróbuj jsQR */ }
    }
    if (typeof window.jsQR !== 'function') {
        if (!detector) throw new Error('Brak modułu odczytu QR – odśwież stronę z dostępem do internetu.');
        return null;
    }
    const scale = Math.min(1, 1280 / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    const c = canvas || document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h);
    const code = window.jsQR(img.data, w, h, { inversionAttempts: canvas ? 'dontInvert' : 'attemptBoth' });
    return code ? code.data : null;
}

async function decodeQrFromBlob(blob) {
    const bitmap = await createImageBitmap(blob);
    try {
        const text = await decodeQr(bitmap, bitmap.width, bitmap.height);
        if (!text) throw new Error('Nie znaleziono kodu QR na obrazie. Zrób zrzut ekranu z kodem na całym ekranie telefonu.');
        return text;
    } finally {
        bitmap.close?.();
    }
}

// ---------------------------------------------------------------- pliki (wybór, przeciąganie, „Otwórz za pomocą”)
async function handleFiles(fileList, label) {
    const files = [...fileList];
    if (!files.length) return;
    const texts = [];
    const errors = [];
    let source = 'json';
    for (const f of files) {
        try {
            if (f.type.startsWith('image/')) {
                texts.push(await decodeQrFromBlob(f));
                source = 'qr';
            } else {
                texts.push(await f.text());
            }
        } catch (e) {
            errors.push(`${f.name}: ${e.message}`);
        }
    }
    if (!texts.length) {
        const msg = errors[0] || 'Nie udało się odczytać pliku.';
        showReport({ label }, msg);
        toast(msg, true);
        return;
    }
    showTab('sync');
    await importTexts(texts, source, label || (files.length === 1 ? files[0].name : `${files.length} plików`));
    if (errors.length) toast(errors[0], true);
}

// ---------------------------------------------------------------- schowek
async function handlePasteButton() {
    try {
        if (navigator.clipboard?.read) {
            const items = await navigator.clipboard.read();
            for (const item of items) {
                const imgType = item.types.find((t) => t.startsWith('image/'));
                if (imgType) {
                    const text = await decodeQrFromBlob(await item.getType(imgType));
                    await importTexts([text], 'qr', 'Schowek (obraz kodu QR)');
                    return;
                }
                if (item.types.includes('text/plain')) {
                    const text = await (await item.getType('text/plain')).text();
                    await importTexts([text], text.trim().startsWith(QR_PREFIX) ? 'qr' : 'json', 'Schowek');
                    return;
                }
            }
            toast('Schowek jest pusty albo nie zawiera danych DyżurIT.', true);
        } else {
            const text = await navigator.clipboard.readText();
            await importTexts([text], text.trim().startsWith(QR_PREFIX) ? 'qr' : 'json', 'Schowek');
        }
    } catch (e) {
        if (e && e.name === 'NotAllowedError') toast('Przeglądarka nie pozwoliła odczytać schowka – naciśnij Ctrl+V na stronie.', true);
        else toast(e.message || 'Nie udało się odczytać schowka.', true);
    }
}

async function handlePasteEvent(event) {
    const target = event.target;
    if (target && (target.closest('input, textarea, [contenteditable="true"]'))) return; // zwykłe wklejanie w pole
    const data = event.clipboardData;
    if (!data) return;
    const files = [...data.files];
    if (files.length) {
        event.preventDefault();
        await handleFiles(files, 'Schowek');
        return;
    }
    const text = data.getData('text/plain');
    if (text && (text.trim().startsWith(QR_PREFIX) || text.trim().startsWith('['))) {
        event.preventDefault();
        showTab('sync');
        await importTexts([text], text.trim().startsWith(QR_PREFIX) ? 'qr' : 'json', 'Schowek');
    }
}

// =============================================================================
// 6. SKANER QR (kamera)
// =============================================================================
const dlgQr = $('#dlg-qr');
let qrStream = null;
let qrTimer = null;
let qrBusy = false;

function stopScanner() {
    clearInterval(qrTimer);
    qrTimer = null;
    qrStream?.getTracks().forEach((t) => t.stop());
    qrStream = null;
    $('#qr-video video')?.remove();
}

async function startScanner(deviceId = null) {
    stopScanner();
    const status = $('#qr-status');
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        status.innerHTML = '<span class="err" style="color:var(--error)">Przeglądarka blokuje kamerę.</span> Strona musi być otwarta przez https:// (albo localhost).';
        return;
    }
    status.textContent = 'Zezwól na dostęp do kamery w oknie przeglądarki…';
    try {
        const video = { width: { ideal: 1280 }, height: { ideal: 720 } };
        if (deviceId) video.deviceId = { exact: deviceId };
        try {
            qrStream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
        } catch (err) {
            if (deviceId || err.name === 'NotAllowedError') throw err;
            qrStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        }
        const el = document.createElement('video');
        el.playsInline = true;
        el.muted = true;
        el.srcObject = qrStream;
        $('#qr-video').prepend(el);
        await el.play();

        const track = qrStream.getVideoTracks()[0];
        const facing = track.getSettings?.().facingMode;
        $('#qr-video').classList.toggle('no-mirror', facing === 'environment');
        await fillCameraList(track.getSettings?.().deviceId);

        status.textContent = 'Pokaż kamerce kod QR z aplikacji (Podsumowanie → Kod QR). Jaśniejszy ekran telefonu pomaga.';
        const canvas = document.createElement('canvas');
        qrTimer = setInterval(async () => {
            if (qrBusy || el.readyState < 2 || !el.videoWidth) return;
            qrBusy = true;
            try {
                const text = await decodeQr(el, el.videoWidth, el.videoHeight, canvas);
                if (!text) return;
                if (!text.startsWith(QR_PREFIX)) {
                    status.textContent = 'To nie jest kod z aplikacji DIAG DyżurIT. Użyj przycisku „Kod QR” w zakładce Podsumowanie.';
                    return;
                }
                stopScanner();
                dlgQr.close();
                showTab('sync');
                await importTexts([text], 'qr', 'Kod QR z kamery');
            } catch (e) {
                status.textContent = e.message;
            } finally {
                qrBusy = false;
            }
        }, 200);
    } catch (err) {
        const hint = err.name === 'NotReadableError'
            ? 'Kamera jest zajęta przez inną aplikację (np. Teams).'
            : err.name === 'NotAllowedError'
                ? 'Zezwól na kamerę przy ikonie kłódki na pasku adresu.'
                : 'Sprawdź, czy kamera jest podłączona.';
        status.innerHTML = `<span style="color:var(--error)">Błąd kamery (${escapeHtml(err.name)}).</span> ${hint}<br>Możesz też wczytać zrzut ekranu z kodem („Zdjęcie kodu QR”).`;
    }
}

async function fillCameraList(activeId) {
    try {
        const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
        const field = $('#camera-field');
        field.classList.toggle('hidden', cams.length < 2);
        $('#sel-camera').innerHTML = cams.map((c, i) =>
            `<option value="${escapeHtml(c.deviceId)}"${c.deviceId === activeId ? ' selected' : ''}>${escapeHtml(c.label || `Kamera ${i + 1}`)}</option>`).join('');
    } catch { /* */ }
}

// =============================================================================
// 7. FOLDER IMPORTU (File System Access API – tylko odczyt, lokalnie)
// =============================================================================
const FOLDER_KEY = 'importFolder';
const SEEN_KEY = 'importedFiles';
let folderHandle = null;
let lastFolderCheck = 0;

function setFolderStatus(html, needsAttention = false) {
    $('#folder-status').innerHTML = html;
    $('#sync-badge').classList.toggle('hidden', !needsAttention);
}

function renderFolderButtons() {
    const has = Boolean(folderHandle);
    $('#btn-folder-pick').textContent = has ? 'Zmień folder…' : 'Wybierz folder…';
    $('#btn-folder-check').classList.toggle('hidden', !has);
    $('#btn-folder-forget').classList.toggle('hidden', !has);
}

async function initFolder() {
    if (!('showDirectoryPicker' in window)) {
        $('#folder-unsupported').classList.remove('hidden');
        $('#btn-folder-pick').disabled = true;
        return;
    }
    const saved = await metaGet(FOLDER_KEY);
    folderHandle = saved?.handle || null;
    renderFolderButtons();
    if (folderHandle) await checkFolder({ auto: true });
}

async function pickFolder() {
    try {
        const handle = await window.showDirectoryPicker({ id: 'dyzurit-import', mode: 'read', startIn: 'downloads' });
        folderHandle = handle;
        await metaSet({ key: FOLDER_KEY, handle });
        renderFolderButtons();
        await checkFolder({ auto: false });
    } catch (e) {
        if (e.name !== 'AbortError') toast(`Nie udało się wybrać folderu: ${e.message}`, true);
    }
}

async function forgetFolder() {
    folderHandle = null;
    await metaDelete(FOLDER_KEY);
    await metaDelete(SEEN_KEY);
    setFolderStatus('');
    renderFolderButtons();
}

/** Wczytuje nowe pliki dyzury-*.json z folderu (pliki już wczytane i niezmienione są pomijane). */
async function checkFolder({ auto }) {
    if (!folderHandle) return;
    lastFolderCheck = Date.now();
    try {
        let perm = await folderHandle.queryPermission({ mode: 'read' });
        if (perm !== 'granted') {
            if (auto) {
                setFolderStatus(`<span class="status-warn">„${escapeHtml(folderHandle.name)}” – kliknij „Sprawdź teraz”, żeby zezwolić</span>`, true);
                return;
            }
            perm = await folderHandle.requestPermission({ mode: 'read' });
            if (perm !== 'granted') {
                setFolderStatus('<span class="status-warn">brak zgody na odczyt folderu</span>', true);
                return;
            }
        }
        const seen = (await metaGet(SEEN_KEY))?.files || {};
        const fresh = [];
        for await (const [name, h] of folderHandle.entries()) {
            if (h.kind !== 'file' || !/^dyzury.*\.json$/i.test(name)) continue;
            const file = await h.getFile();
            if (seen[name] === file.lastModified) continue;
            fresh.push(file);
        }
        fresh.sort((a, b) => a.lastModified - b.lastModified); // nowsze nadpisują starsze
        if (fresh.length) {
            const texts = await Promise.all(fresh.map((f) => f.text()));
            await importTexts(texts, 'json', `Folder „${folderHandle.name}” · ${fresh.map((f) => f.name).join(', ')}`);
            fresh.forEach((f) => { seen[f.name] = f.lastModified; });
            await metaSet({ key: SEEN_KEY, files: seen });
        } else if (!auto) {
            toast('Brak nowych plików w folderze.');
        }
        setFolderStatus(`<span class="status-ok">„${escapeHtml(folderHandle.name)}” · sprawdzono ${formatClock(Date.now())}${fresh.length ? ` · wczytano ${fresh.length}` : ''}</span>`);
    } catch (e) {
        setFolderStatus(`<span class="status-warn">błąd: ${escapeHtml(e.message)}</span>`, true);
    }
}

// =============================================================================
// 8. EKSPORT: Excel z rozliczeniem, kopia bazy
// =============================================================================
function exportExcel() {
    if (typeof window.XLSX === 'undefined') {
        toast('Moduł Excela się nie wczytał – połącz się z internetem i odśwież stronę.', true);
        return;
    }
    const XLSX = window.XLSX;
    const period = state.period;
    const salaryGr = getSalaryGr();
    const days = selectedDaysFor(period);
    if (!days.length) { toast('Zaznacz dni dyżurowe w kalendarzu.', true); return; }
    const completed = completedEntries();
    const r = computeEarnings(completed, days, salaryGr);
    const money = []; // [wiersz, kolumna] komórek z kwotami
    const rows = [
        ['Rozliczenie dyżurów IT – DIAG DyżurIT'],
        ['Okres rozliczeniowy', `${formatPeriod(period)} (${formatPeriodRange(period)})`],
        ['Wygenerowano', formatDateTime(Date.now())],
        [],
        ['Dzień dyżurowy', 'Dzień tygodnia', 'Typ dnia', 'Ryczałt', 'Interwencje', '150% [min]', '200% [min]'],
    ];
    for (const d of days) {
        const list = completed.filter((e) => e.shiftDate === d);
        money.push([rows.length, 3]);
        rows.push([d, WEEKDAYS[dayOfWeek(d) - 1], dayTypeLabel(d), allowanceForGr(d) / 100, list.length,
            list.reduce((a, e) => a + e.min150, 0), list.reduce((a, e) => a + e.min200, 0)]);
    }
    money.push([rows.length, 3]);
    rows.push(['Razem', daysLabel(days.length), '', r.allowanceTotalGr / 100, r.interventions, r.min150, r.min200]);
    rows.push([]);
    rows.push(['Podsumowanie']);
    const sumRow = (label, detail, gr) => { money.push([rows.length, 2]); rows.push([label, detail, gr / 100]); };
    if (r.workdayCount) sumRow('Ryczałt – dni robocze', `${r.workdayCount} × 105,00 zł`, r.allowanceWorkdaysGr);
    if (r.dayOffCount) sumRow('Ryczałt – sb, nd, święta', `${r.dayOffCount} × 150,00 zł`, r.allowanceDaysOffGr);
    if (salaryGr) {
        sumRow('Interwencje 150%', formatMinutes(r.min150), r.pay150Gr);
        sumRow('Interwencje 200%', formatMinutes(r.min200), r.pay200Gr);
        r.rates.forEach((rate) => sumRow(`Stawka godzinowa (wymiar ${formatPeriod(rate.month)})`,
            `${rate.workingDays} dni rob. × 8 h = ${rate.workingHours} h`, rate.hourlyRateGr));
    } else {
        rows.push(['Interwencje', 'nie przeliczone – nie podano pensji', '']);
    }
    sumRow('Razem brutto', '', r.totalGr);

    const ws1 = XLSX.utils.aoa_to_sheet(rows);
    money.forEach(([row, col]) => {
        const cell = ws1[XLSX.utils.encode_cell({ r: row, c: col })];
        if (cell && typeof cell.v === 'number') cell.z = '#,##0.00 "zł"';
    });
    ws1['!cols'] = [{ wch: 34 }, { wch: 30 }, { wch: 28 }, { wch: 14 }, { wch: 12 }, { wch: 11 }, { wch: 11 }];

    const entries = completed.filter((e) => days.includes(e.shiftDate)).sort((a, b) => a.startTime - b.startTime);
    const ws2 = XLSX.utils.aoa_to_sheet([
        ['Dzień dyżurowy', 'Typ dnia', 'Początek', 'Koniec', 'Czas [min]', '150% [min]', '200% [min]', 'Klient', 'Komentarz'],
        ...entries.map((e) => [e.shiftDate, dayTypeLabel(e.shiftDate), formatDateTime(e.startTime), formatDateTime(e.endTime),
            Math.round((e.endTime - e.startTime) / MINUTE_MS), e.min150, e.min200, e.client, e.comment]),
    ]);
    ws2['!cols'] = [{ wch: 14 }, { wch: 24 }, { wch: 17 }, { wch: 17 }, { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 32 }, { wch: 40 }];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws1, 'Rozliczenie');
    XLSX.utils.book_append_sheet(wb, ws2, 'Interwencje');
    XLSX.writeFile(wb, `Rozliczenie-dyzurow-${period}.xlsx`);
}

function downloadBackup() {
    if (!state.entries.length) { toast('Brak wpisów do zapisania.', true); return; }
    const data = [...state.entries].sort((a, b) => a.startTime - b.startTime).map(toExportJsonObject);
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `dyzury-wszystko-${todayStr()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

async function wipeAll() {
    const ok = await confirmDialog('Usunąć wszystkie dane strony?',
        `Zostaną usunięte: ${entriesLabel(state.entries.length)}, zaznaczone dni dyżurowe, folder importu i zapisana pensja. Dane w telefonie się nie zmienią. Tej operacji nie można cofnąć – zrób najpierw kopię.`,
        'Usuń wszystko');
    if (!ok) return;
    await runTx(['interventions', 'meta'], 'readwrite', (tx) => {
        tx.objectStore('interventions').clear();
        tx.objectStore('meta').clear();
    });
    try { localStorage.removeItem(SALARY_KEY); } catch { /* */ }
    state.daySel = {};
    folderHandle = null;
    renderFolderButtons();
    setFolderStatus('');
    $('#inp-salary').value = '';
    await reloadEntries();
    renderAll();
    toast('Usunięto wszystkie dane strony.');
}

// =============================================================================
// 9. DROBNE ELEMENTY UI
// =============================================================================
let toastTimer;
function toast(message, isError = false) {
    const el = $('#toast');
    el.textContent = message;
    el.classList.toggle('error', isError);
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), isError ? 6000 : 3500);
}

function confirmDialog(title, text, yesLabel = 'Usuń') {
    const dlg = $('#dlg-confirm');
    $('#confirm-title').textContent = title;
    $('#confirm-text').textContent = text;
    $('#confirm-yes').textContent = yesLabel;
    dlg.returnValue = '';
    dlg.showModal();
    return new Promise((resolve) => {
        dlg.addEventListener('close', () => resolve(dlg.returnValue === 'yes'), { once: true });
    });
}

function renderSalaryField() {
    const text = getSalaryText();
    $('#inp-salary').value = text;
    $('#salary-support').textContent = parseSalaryToGrosze(text)
        ? 'Zapisane tylko w tej przeglądarce – nie trafia do żadnego pliku ani na serwer.'
        : 'Potrzebna do policzenia interwencji. Zapisuje się tylko w tej przeglądarce.';
}

// =============================================================================
// 10. ZDARZENIA
// =============================================================================
function bindEvents() {
    $$('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
    document.addEventListener('click', (e) => {
        const go = e.target.closest('[data-goto]');
        if (go) { e.preventDefault(); showTab(go.dataset.goto); }
        const openPeriod = e.target.closest('[data-open-period]');
        if (openPeriod) { setPeriod(openPeriod.dataset.openPeriod); showTab('calc'); }
    });

    // okresy
    $$('[data-period-step]').forEach((b) => b.addEventListener('click', () => setPeriod(shiftPeriod(state.period, Number(b.dataset.periodStep)))));
    $$('[data-period-today]').forEach((b) => b.addEventListener('click', () => setPeriod(currentBillingPeriod())));
    document.addEventListener('keydown', (e) => {
        if (e.target.closest('input, textarea, select, dialog')) return;
        if (e.key === 'ArrowLeft') setPeriod(shiftPeriod(state.period, -1));
        if (e.key === 'ArrowRight') setPeriod(shiftPeriod(state.period, 1));
    });

    // pensja
    $('#inp-salary').addEventListener('input', (e) => {
        const cleaned = e.target.value.replace(/[^\d,.\s]/g, '').slice(0, 12);
        if (cleaned !== e.target.value) e.target.value = cleaned;
        setSalaryText(cleaned);
        $('#salary-support').textContent = parseSalaryToGrosze(cleaned)
            ? 'Zapisane tylko w tej przeglądarce – nie trafia do żadnego pliku ani na serwer.'
            : 'Potrzebna do policzenia interwencji. Zapisuje się tylko w tej przeglądarce.';
        renderResult();
    });

    // kalendarz i szybki wybór
    $('#calendar').addEventListener('click', async (e) => {
        const cell = e.target.closest('[data-day]');
        if (!cell) return;
        const day = cell.dataset.day;
        const sel = new Set(selectedDaysFor(state.period));
        if (sel.has(day)) sel.delete(day); else sel.add(day);
        await setSelection(state.period, sel);
        renderCalendar();
        renderResult();
        renderHistory();
    });
    document.addEventListener('click', async (e) => {
        const q = e.target.closest('[data-quick]');
        if (!q) return;
        const today = todayStr();
        const kind = q.dataset.quick;
        if (kind === 'entries') await setSelection(state.period, new Set(daysOfBillingPeriod(state.period).filter((d) => daysWithEntries().has(d))));
        if (kind === 'all') await setSelection(state.period, new Set(daysOfBillingPeriod(state.period)));
        if (kind === 'clear') await setSelection(state.period, new Set());
        if (kind === 'yesterday') {
            const day = addDays(today, -1);
            state.period = billingPeriodOf(day);
            await setSelection(state.period, new Set([day]));
        }
        if (kind === 'weekend') {
            const fri = lastWeekendFriday(today);
            const days = [fri, addDays(fri, 1), addDays(fri, 2)];
            const byPeriod = new Map();
            days.forEach((d) => {
                const p = billingPeriodOf(d);
                if (!byPeriod.has(p)) byPeriod.set(p, new Set());
                byPeriod.get(p).add(d);
            });
            for (const [p, set] of byPeriod) await setSelection(p, set);
            state.period = billingPeriodOf(days[2]);
        }
        renderAll();
    });

    $('#btn-excel').addEventListener('click', exportExcel);

    // historia
    $('#btn-add').addEventListener('click', () => openEntryDialog());
    $('#history-list').addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-act]');
        if (!btn) return;
        const box = btn.closest('.entry');
        const entry = state.entries.find((x) => x.uuid === box?.dataset.uuid);
        if (!entry) return;
        const act = btn.dataset.act;
        if (act === 'toggle') {
            state.expandedUuid = state.expandedUuid === entry.uuid ? null : entry.uuid;
            $$('.entry', $('#history-list')).forEach((el) => el.classList.toggle('open', el.dataset.uuid === state.expandedUuid));
        } else if (act === 'times') {
            openEntryDialog(entry);
        } else if (act === 'delete') {
            const ok = await confirmDialog('Usunąć wpis?',
                `${formatDayLong(entry.shiftDate)}, ${formatClock(entry.startTime)}–${formatClock(entry.endTime)} · ${entry.client || 'brak klienta'}.${entry.source !== 'pwa' ? ' Wpis z telefonu wróci przy kolejnym imporcie, jeśli nadal jest w telefonie.' : ''}`);
            if (!ok) return;
            await dbDeleteEntry(entry.uuid);
            await reloadEntries();
            renderAll();
            toast('Usunięto wpis.');
        } else if (act === 'save') {
            const client = $('[data-field="client"]', box).value.trim();
            const comment = $('[data-field="comment"]', box).value.trim();
            if (!client) { toast('Podaj nazwę klienta.', true); return; }
            await dbPutEntries([{ ...entry, client, comment, updatedAt: Date.now() }]);
            await reloadEntries();
            renderAll();
            toast('Zaktualizowano');
        }
    });

    // dialog wpisu
    ['input', 'change'].forEach((ev) => {
        $('#inp-start').addEventListener(ev, updateEntryPreview);
        $('#inp-end').addEventListener(ev, updateEntryPreview);
    });
    $('#form-entry').addEventListener('submit', (e) => { e.preventDefault(); saveEntryFromDialog(); });
    $('#btn-entry-cancel').addEventListener('click', () => dlgEntry.close());

    // import
    $('#btn-scan').addEventListener('click', () => {
        $('#qr-status').textContent = 'Uruchamiam kamerę…';
        dlgQr.showModal();
        startScanner();
    });
    $('#btn-qr-close').addEventListener('click', () => dlgQr.close());
    dlgQr.addEventListener('close', stopScanner);
    $('#sel-camera').addEventListener('change', (e) => startScanner(e.target.value));
    $('#btn-file').addEventListener('click', () => $('#file-json').click());
    $('#btn-image').addEventListener('click', () => $('#file-image').click());
    $('#file-json').addEventListener('change', async (e) => { await handleFiles(e.target.files); e.target.value = ''; });
    $('#file-image').addEventListener('change', async (e) => { await handleFiles(e.target.files); e.target.value = ''; });
    $('#btn-paste').addEventListener('click', handlePasteButton);
    document.addEventListener('paste', handlePasteEvent);

    // przeciąganie plików w dowolne miejsce strony
    let dragDepth = 0;
    const overlay = $('#drop-overlay');
    const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
    window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; dragDepth++; overlay.classList.add('show'); });
    window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
    window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) overlay.classList.remove('show'); });
    window.addEventListener('drop', async (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        dragDepth = 0;
        overlay.classList.remove('show');
        await handleFiles(e.dataTransfer.files);
    });

    // folder importu
    $('#btn-folder-pick').addEventListener('click', pickFolder);
    $('#btn-folder-check').addEventListener('click', () => checkFolder({ auto: false }));
    $('#btn-folder-forget').addEventListener('click', forgetFolder);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && folderHandle && Date.now() - lastFolderCheck > 30000) {
            checkFolder({ auto: true });
        }
    });

    // dane strony
    $('#btn-backup').addEventListener('click', downloadBackup);
    $('#btn-wipe').addEventListener('click', wipeAll);
}

// =============================================================================
// 11. PWA: instalacja, „Otwórz za pomocą”, service worker
// =============================================================================
function initPwa() {
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('Service worker:', e));
    }

    // Przycisk „Zainstaluj” w pasku menu – tylko gdy przeglądarka pozwala zainstalować stronę
    let installEvent = null;
    const installBtn = $('#btn-install');
    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        installEvent = e;
        installBtn.classList.remove('hidden');
    });
    installBtn.addEventListener('click', async () => {
        if (!installEvent) return;
        installEvent.prompt();
        const { outcome } = await installEvent.userChoice;
        if (outcome === 'accepted') {
            installEvent = null;
            installBtn.classList.add('hidden');
        }
    });
    window.addEventListener('appinstalled', () => {
        installBtn.classList.add('hidden');
        toast('Zainstalowano DyżurIT – pliki .json z telefonu możesz teraz otwierać dwuklikiem.');
    });

    // Plik .json otwarty dwuklikiem / „Otwórz za pomocą” (zainstalowana strona, Chrome/Edge)
    if ('launchQueue' in window) {
        window.launchQueue.setConsumer(async (params) => {
            if (!params.files?.length) return;
            const files = await Promise.all(params.files.map((h) => h.getFile()));
            await handleFiles(files, files.map((f) => f.name).join(', '));
        });
    }

    // Link do APK tylko wtedy, gdy plik leży obok strony
    fetch('./DIAG-DyzurIT.apk', { method: 'HEAD' })
        .then((r) => { if (r.ok) $('#apk-link').classList.remove('hidden'); })
        .catch(() => {});
}

// =============================================================================
// 12. START
// =============================================================================
async function start() {
    migrateOldSettings();
    bindEvents();
    try {
        db = await openDB();
    } catch (e) {
        toast(`Nie można otworzyć bazy w przeglądarce: ${e?.message || e}`, true);
        return;
    }
    for (const m of await metaAll()) {
        if (m.key?.startsWith('daySel:')) state.daySel[m.key.slice(7)] = { extra: m.extra || [], excluded: m.excluded || [] };
    }
    await reloadEntries();
    renderSalaryField();
    let tab = 'calc';
    try { tab = localStorage.getItem(TAB_KEY) || 'calc'; } catch { /* */ }
    showTab(TAB_TITLES[tab] ? tab : 'calc');
    renderAll();
    initPwa();
    initFolder();
}

start();
