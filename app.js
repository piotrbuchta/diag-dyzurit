// ======================================================
// 1. USTAWIENIA I DANE
// ======================================================
const SETTINGS = { flatRateWorkday: 105.00, flatRateWeekend: 150.00, netCalculationMode: 'UOP_EXACT' };
const PL_HOLIDAYS_2026 = ["2026-01-01", "2026-01-06", "2026-04-05", "2026-04-06", "2026-05-01", "2026-05-03", "2026-05-24", "2026-06-04", "2026-08-15", "2026-11-01", "2026-11-11", "2026-12-25", "2026-12-26"];

// ======================================================
// 2. NARZĘDZIA CZASOWE I LOGIKA BIZNESOWA
// ======================================================
function getLocalYYYYMMDD(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}
function getLocalIsoForInput(date) {
    const d = new Date(date.getTime());
    d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    return d.toISOString().slice(0, 16);
}
function formatDateTimeHR(ms) {
    const d = new Date(ms);
    return `${getLocalYYYYMMDD(d)} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
}
function resolveShiftDate(startDateObj) {
    const d = new Date(startDateObj.getTime());
    if (d.getHours() < 7) d.setDate(d.getDate() - 1);
    return getLocalYYYYMMDD(d);
}
function isWeekendOrHoliday(dateStr) {
    const d = new Date(dateStr);
    const dayOfWeek = d.getDay();
    if (dayOfWeek === 0 || dayOfWeek === 6) return true; 
    return PL_HOLIDAYS_2026.includes(dateStr);
}
function getBillingPeriod(dateStr) {
    const d = new Date(dateStr);
    let y = d.getFullYear(), m = d.getMonth() + 1;
    if (d.getDate() >= 26) { m += 1; if (m > 12) { m = 1; y += 1; } }
    return `${y}-${String(m).padStart(2, '0')}`;
}
function shiftPeriod(periodStr, deltaMonths) {
    const [y, m] = periodStr.split('-').map(Number);
    const d = new Date(y, m - 1 + deltaMonths, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function formatPeriodHtml(periodStr) {
    const [y, m] = periodStr.split('-').map(Number);
    const currentMonthDate = new Date(y, m - 1, 1);
    const prevMonthDate = new Date(y, m - 2, 1);
    const rawMonth = currentMonthDate.toLocaleDateString('pl-PL', { month: 'long', year: 'numeric' });
    const title = rawMonth.charAt(0).toUpperCase() + rawMonth.slice(1);
    const prevM = String(prevMonthDate.getMonth() + 1).padStart(2, '0');
    const currM = String(m).padStart(2, '0');
    return `<div class="period-title">${title}</div><div class="period-sub">26.${prevM} – 25.${currM}.${y}</div>`;
}
function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
}
function getWorkingHoursInMonth(year, month) {
    let workingDays = 0;
    const daysInMonth = new Date(year, month, 0).getDate();
    for (let d = 1; d <= daysInMonth; d++) {
        if (!isWeekendOrHoliday(getLocalYYYYMMDD(new Date(year, month - 1, d)))) workingDays++;
    }
    return workingDays * 8;
}
function calculateInterventionRates(startMs, endMs, isWeekend) {
    let min150 = 0, min200 = 0;
    for (let current = startMs; current < endMs; current += 60000) {
        const hour = new Date(current).getHours();
        if (isWeekend) min200++;
        else { if (hour >= 6 && hour < 22) min150++; else min200++; }
    }
    return { min150, min200 };
}
function calculateNetEarning(gross) {
    if (gross <= 0) return 0;
    const zusSocial = gross * 0.1371;
    const health = (gross - zusSocial) * 0.09;
    const ppkEmployer = gross * 0.015;
    const taxBase = Math.round(gross - zusSocial + ppkEmployer);
    const tax = Math.round(taxBase * 0.12);
    const ppkEmployee = gross * 0.02;
    return gross - zusSocial - health - tax - ppkEmployee;
}

// ======================================================
// 3. WARSTWA DANYCH (INDEXEDDB)
// ======================================================
const DB_NAME = 'OnCallDB';
let db;
let activePeriod = getBillingPeriod(getLocalYYYYMMDD(new Date()));

const initDB = () => new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = (e) => {
        const database = e.target.result;
        if (!database.objectStoreNames.contains('interventions')) {
            const store = database.createObjectStore('interventions', { keyPath: 'uuid' });
            store.createIndex('period', 'billingPeriod', { unique: false });
        }
    };
    request.onsuccess = (e) => { db = e.target.result; resolve(); };
    request.onerror = (e) => reject(e);
});
const saveIntervention = (data) => new Promise((resolve) => {
    const tx = db.transaction('interventions', 'readwrite');
    tx.objectStore('interventions').put(data);
    tx.oncomplete = resolve;
});
const deleteIntervention = (uuid) => new Promise((resolve) => {
    const tx = db.transaction('interventions', 'readwrite');
    tx.objectStore('interventions').delete(uuid);
    tx.oncomplete = resolve;
});
const getInterventionsByPeriod = (periodStr) => new Promise((resolve) => {
    const tx = db.transaction('interventions', 'readonly');
    const req = tx.objectStore('interventions').index('period').getAll(IDBKeyRange.only(periodStr));
    req.onsuccess = () => resolve(req.result);
});
const getAllInterventions = () => new Promise((resolve) => {
    const req = db.transaction('interventions', 'readonly').objectStore('interventions').getAll();
    req.onsuccess = () => resolve(req.result);
});

// ======================================================
// 4. KONTROLERY UI (FORMULARZ, USTAWIENIA, NAWIGACJA OKRESÓW)
// ======================================================
function generateDurationOptions() {
    const sel = document.getElementById('sel-duration');
    sel.innerHTML = ''; 
    for (let m = 30; m <= 180; m += 15) {
        const opt = document.createElement('option');
        opt.value = m;
        const h = Math.floor(m / 60); const mins = m % 60;
        let label = '';
        if (h > 0) label += `${h} godz. `;
        if (mins > 0 || h === 0) label += `${mins} min`;
        opt.innerText = label.trim(); sel.appendChild(opt);
    }
    const optOther = document.createElement('option');
    optOther.value = 'custom'; optOther.innerText = 'Inne (podaj ręcznie)...';
    sel.appendChild(optOther);

    sel.addEventListener('change', (e) => {
        const inpOther = document.getElementById('inp-end-other');
        if (e.target.value === 'custom') {
            inpOther.style.display = 'block';
            const startVal = document.getElementById('inp-start').value;
            inpOther.value = startVal ? startVal : getLocalIsoForInput(new Date());
        } else { inpOther.style.display = 'none'; }
    });
}

document.getElementById('btn-save').addEventListener('click', async () => {
    const startIso = document.getElementById('inp-start').value;
    const durationSel = document.getElementById('sel-duration').value;
    if (!startIso) return alert('Data początkowa jest wymagana!');
    const dStart = new Date(startIso); let dEnd;
    if (durationSel === 'custom') {
        const endIso = document.getElementById('inp-end-other').value;
        if (!endIso) return alert('Podaj własną datę i godzinę zakończenia!');
        dEnd = new Date(endIso);
    } else {
        dEnd = new Date(dStart.getTime() + (parseInt(durationSel, 10) * 60000));
    }
    if (dEnd <= dStart) return alert('Czas zakończenia musi być późniejszy!');
    
    const shiftDate = resolveShiftDate(dStart);
    const isWeekend = isWeekendOrHoliday(shiftDate);
    const period = getBillingPeriod(shiftDate);
    const rates = calculateInterventionRates(dStart.getTime(), dEnd.getTime(), isWeekend);
    
    await saveIntervention({
        uuid: crypto.randomUUID(), shiftDate, billingPeriod: period,
        startTime: dStart.getTime(), endTime: dEnd.getTime(), isWeekend,
        min150: rates.min150, min200: rates.min200,
        client: document.getElementById('inp-client').value, comment: document.getElementById('inp-comment').value,
        syncStatus: 'LOCAL'
    });
    
    document.getElementById('inp-client').value = ''; document.getElementById('inp-comment').value = '';
    document.getElementById('sel-duration').value = '30'; document.getElementById('inp-end-other').style.display = 'none';
    document.getElementById('inp-start').value = getLocalIsoForInput(new Date());

    activePeriod = period;
    await updatePeriodUI();
});

const elRateType = document.getElementById('sel-rate-type');
const elRateValue = document.getElementById('inp-rate-value');
const lblRateValue = document.getElementById('lbl-rate-value');

function loadLocalSettings() {
    const savedType = localStorage.getItem('userRateType');
    const savedValue = localStorage.getItem('userRateValue');
    if (savedType) elRateType.value = savedType;
    if (savedValue) elRateValue.value = savedValue;
    updateRateLabel();
}
function updateRateLabel() {
    if (elRateType.value === 'HOURLY') {
        lblRateValue.innerText = 'Stawka godzinowa (Brutto PLN):'; elRateValue.placeholder = 'np. 57.50';
    } else {
        lblRateValue.innerText = 'Pensja zasadnicza (Brutto PLN):'; elRateValue.placeholder = 'np. 7500.00';
    }
}
elRateType.addEventListener('change', updateRateLabel);
document.getElementById('btn-save-settings').addEventListener('click', () => {
    const val = parseFloat(elRateValue.value);
    if (!val || val <= 0) return alert('Wpisz poprawną kwotę większą od zera.');
    localStorage.setItem('userRateType', elRateType.value);
    localStorage.setItem('userRateValue', val);
    alert('Ustawienia zapisane.');
    loadSummary();
});

async function updatePeriodUI() {
    const html = formatPeriodHtml(activePeriod);
    const lblMain = document.getElementById('lbl-current-period');
    const lblModal = document.getElementById('lbl-modal-period');
    if (lblMain) lblMain.innerHTML = html;
    if (lblModal) lblModal.innerHTML = html;

    await loadSummary();
    if (modal.style.display === 'flex') {
        await populateModalTable();
    }
}

document.getElementById('btn-prev-period').addEventListener('click', async () => {
    activePeriod = shiftPeriod(activePeriod, -1);
    await updatePeriodUI();
});
document.getElementById('btn-next-period').addEventListener('click', async () => {
    activePeriod = shiftPeriod(activePeriod, 1);
    await updatePeriodUI();
});
document.getElementById('btn-modal-prev-period').addEventListener('click', async () => {
    activePeriod = shiftPeriod(activePeriod, -1);
    await updatePeriodUI();
});
document.getElementById('btn-modal-next-period').addEventListener('click', async () => {
    activePeriod = shiftPeriod(activePeriod, 1);
    await updatePeriodUI();
});

async function loadSummary() {
    const summaryStats = document.getElementById('summary-stats');
    if (!activePeriod) return;
    
    const rateType = localStorage.getItem('userRateType');
    const rateValue = parseFloat(localStorage.getItem('userRateValue'));
    if (!rateValue) {
        summaryStats.innerHTML = '<span style="color:#ff5252; font-weight:bold;">Uzupełnij i zapisz Ustawienia Wynagrodzenia powyżej, aby zobaczyć podsumowanie.</span>';
        return;
    }

    const records = await getInterventionsByPeriod(activePeriod);
    let totalGross = 0; let daysWorked = new Set(); let weekendsWorked = new Set();
    
    records.forEach(r => {
        let activeHourlyRate = rateValue;
        if (rateType === 'MONTHLY_BASE') {
            const shiftD = new Date(r.shiftDate);
            activeHourlyRate = rateValue / getWorkingHoursInMonth(shiftD.getFullYear(), shiftD.getMonth() + 1);
        }
        totalGross += (r.min150 * (activeHourlyRate * 1.5) / 60) + (r.min200 * (activeHourlyRate * 2.0) / 60);
        if (r.isWeekend) weekendsWorked.add(r.shiftDate); else daysWorked.add(r.shiftDate);
    });
    
    totalGross += (daysWorked.size * SETTINGS.flatRateWorkday) + (weekendsWorked.size * SETTINGS.flatRateWeekend);
    
    summaryStats.innerHTML = `
        Interwencji: <b>${records.length}</b><br>
        Dni dyżurowe: <b>${daysWorked.size + weekendsWorked.size}</b> (w tym weekend/święta: ${weekendsWorked.size})<br><br>
        Suma Brutto (Stawki + Ryczałt): <b>${totalGross.toFixed(2)} PLN</b><br>
        <span style="color:var(--accent);">Kalkulacja Netto (UoP): <b>${calculateNetEarning(totalGross).toFixed(2)} PLN</b></span>
    `;
}

// ======================================================
// 5. MODAL (HISTORIA, USUWANIE) I EKSPORT EXCEL
// ======================================================
const modal = document.getElementById('modal-history');
const historyTbody = document.getElementById('history-table-body');
let currentModalData = [];

document.getElementById('btn-open-history').addEventListener('click', async () => {
    document.getElementById('lbl-modal-period').innerHTML = formatPeriodHtml(activePeriod);
    await populateModalTable();
    modal.style.display = 'flex';
});

document.getElementById('btn-close-modal').addEventListener('click', () => {
    modal.style.display = 'none';
});

async function populateModalTable() {
    currentModalData = await getInterventionsByPeriod(activePeriod);
    currentModalData.sort((a, b) => b.startTime - a.startTime);
    
    historyTbody.innerHTML = currentModalData.map(r => `
        <tr>
            <td>${escapeHtml(r.shiftDate)} ${r.isWeekend ? '(W)' : ''}</td>
            <td>${formatDateTimeHR(r.startTime)}</td>
            <td>${formatDateTimeHR(r.endTime)}</td>
            <td>${r.min150}</td>
            <td>${r.min200}</td>
            <td>${escapeHtml(r.client || '-')}</td>
            <td>${escapeHtml(r.comment || '-')}</td>
            <td style="text-align: center;">
                <button type="button" class="btn-delete-row" data-uuid="${escapeHtml(r.uuid)}" title="Usuń wpis">🗑️</button>
            </td>
        </tr>
    `).join('');
    
    if (currentModalData.length === 0) {
        historyTbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#888;">Brak wpisów w tym okresie.</td></tr>`;
    }
}

// Obsługa kliknięcia przycisku usuwania w tabeli historii
historyTbody.addEventListener('click', async (e) => {
    const deleteBtn = e.target.closest('.btn-delete-row');
    if (!deleteBtn) return;

    const uuid = deleteBtn.getAttribute('data-uuid');
    const item = currentModalData.find(r => r.uuid === uuid);
    const label = item ? `${item.shiftDate} (${item.client || 'brak klienta'})` : uuid;

    if (!confirm(`Czy na pewno usunąć interwencję z dnia ${label}?`)) return;

    await deleteIntervention(uuid);
    await populateModalTable();
    await loadSummary();
});

document.getElementById('btn-export-excel').addEventListener('click', () => {
    if (currentModalData.length === 0) return alert('Brak danych do eksportu.');
    
    const excelData = currentModalData.map(r => ({
        "Dzień Dyżurowy": r.shiftDate,
        "Typ Dnia": r.isWeekend ? "Weekend/Święto" : "Roboczy",
        "Początek Interwencji": formatDateTimeHR(r.startTime),
        "Koniec Interwencji": formatDateTimeHR(r.endTime),
        "Czas 150% (Minuty)": r.min150,
        "Czas 200% (Minuty)": r.min200,
        "Klient": r.client,
        "Komentarz": r.comment
    }));
    
    const worksheet = XLSX.utils.json_to_sheet(excelData);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Zestawienie_Interwencji");
    
    XLSX.writeFile(workbook, `Dyzury_${activePeriod}.xlsx`);
});

document.getElementById('btn-export-json').addEventListener('click', async () => {
    const data = await getAllInterventions();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = `dyzury-${getLocalYYYYMMDD(new Date())}.json`; a.click();
});

// ======================================================
// 6. INTEGRACJA Z ANDROIDEM (NATYWNY SKANER QR + JSON -> INDEXEDDB)
// ======================================================
let activeCameraStream = null;
let qrScanTimer = null;

async function decompressGzipBase64(base64) {
    const binaryStr = atob(base64);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) {
        bytes[i] = binaryStr.charCodeAt(i);
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
}

async function importRecordsToDB(rawArray) {
    if (!Array.isArray(rawArray)) throw new Error('Nieprawidłowa struktura danych.');

    const existingAll = await getAllInterventions();
    const existingIds = new Set(existingAll.map(r => r.uuid));

    let added = 0;
    let updated = 0;
    let latestPeriod = null;

    for (const item of rawArray) {
        let record;

        if (Array.isArray(item)) {
            const [uuid, shiftDate, startTime, endTime, min150, min200, client, comment] = item;
            if (!uuid || !shiftDate || !endTime) continue;

            record = {
                uuid,
                shiftDate,
                billingPeriod: getBillingPeriod(shiftDate),
                startTime: Number(startTime),
                endTime: Number(endTime),
                isWeekend: isWeekendOrHoliday(shiftDate),
                min150: Number(min150) || 0,
                min200: Number(min200) || 0,
                client: (client || '').trim(),
                comment: (comment || '').trim(),
                syncStatus: 'ANDROID_QR'
            };
        } else {
            if (!item.uuid || !item.shiftDate || item.endTime === null) continue;

            record = {
                uuid: item.uuid,
                shiftDate: item.shiftDate,
                billingPeriod: item.billingPeriod || getBillingPeriod(item.shiftDate),
                startTime: Number(item.startTime),
                endTime: Number(item.endTime),
                isWeekend: item.isWeekend !== undefined ? Boolean(item.isWeekend) : isWeekendOrHoliday(item.shiftDate),
                min150: Number(item.min150) || 0,
                min200: Number(item.min200) || 0,
                client: (item.client || '').trim(),
                comment: (item.comment || '').trim(),
                syncStatus: 'ANDROID_JSON'
            };
        }

        if (existingIds.has(record.uuid)) updated++;
        else added++;

        latestPeriod = record.billingPeriod;
        await saveIntervention(record);
    }

    if (latestPeriod) activePeriod = latestPeriod;
    await updatePeriodUI();

    alert(`Synchronizacja zakończona!\nNowe interwencje: ${added}\nZaktualizowane: ${updated}`);
}

const qrModal = document.getElementById('modal-qr-scanner');
const qrReaderBox = document.getElementById('qr-reader');
const qrStatus = document.getElementById('qr-status');

function stopQrScanner() {
    if (qrScanTimer) {
        clearInterval(qrScanTimer);
        qrScanTimer = null;
    }
    if (activeCameraStream) {
        activeCameraStream.getTracks().forEach(track => track.stop());
        activeCameraStream = null;
    }
    if (qrReaderBox) qrReaderBox.innerHTML = '';
    if (qrModal) qrModal.style.display = 'none';
}

const btnScanQr = document.getElementById('btn-scan-qr');
if (btnScanQr) {
    btnScanQr.addEventListener('click', async () => {
        if (!qrModal || !qrStatus || !qrReaderBox) {
            alert('Brakuje elementu #modal-qr-scanner w index.html.');
            return;
        }

        qrModal.style.display = 'flex';
        qrReaderBox.innerHTML = '';

        if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            qrStatus.innerHTML = '<span style="color:#ff5252;">Przeglądarka zablokowała kamerę!</span><br>Upewnij się, że adres zaczyna się od <b>https://</b>.';
            return;
        }

        const hasNativeDetector = 'BarcodeDetector' in window;
        const hasJsQr = typeof jsQR === 'function';
        if (!hasNativeDetector && !hasJsQr) {
            qrStatus.innerHTML = '<span style="color:#ff5252;">Brak modułu dekodowania QR.</span> Odśwież stronę (Ctrl+Shift+R).';
            return;
        }

        qrStatus.innerText = 'Zaakceptuj dostęp do kamery w oknie przeglądarki...';

        try {
            let stream;
            try {
                stream = await navigator.mediaDevices.getUserMedia({
                    video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
                    audio: false
                });
            } catch (constraintErr) {
                // Fallback dla kamerek USB/wirtualnych odrzucających facingMode
                stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
            }

            activeCameraStream = stream;

            const video = document.createElement('video');
            video.srcObject = activeCameraStream;
            video.setAttribute('playsinline', 'true');
            video.style.width = '100%';
            video.style.display = 'block';
            qrReaderBox.appendChild(video);
            await video.play();

            qrStatus.innerText = 'Skieruj kod QR z aplikacji DIAG DyżurIT na kamerkę';

            const detector = hasNativeDetector ? new BarcodeDetector({ formats: ['qr_code'] }) : null;
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d', { willReadFrequently: true });

            qrScanTimer = setInterval(async () => {
                if (video.readyState !== video.HAVE_ENOUGH_DATA) return;
                try {
                    let decodedText = null;

                    if (detector) {
                        const barcodes = await detector.detect(video);
                        if (barcodes.length > 0) decodedText = barcodes[0].rawValue;
                    } else if (hasJsQr) {
                        canvas.width = video.videoWidth;
                        canvas.height = video.videoHeight;
                        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
                        const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
                        const code = jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: 'dontInvert' });
                        if (code) decodedText = code.data;
                    }

                    if (decodedText) {
                        if (!decodedText.startsWith('DIAG1:')) {
                            qrStatus.innerText = 'Nierozpoznany kod QR. Użyj przycisku „Kod QR” w zakładce Historia.';
                            return;
                        }

                        stopQrScanner();
                        const compressedBase64 = decodedText.slice(6);
                        const jsonString = await decompressGzipBase64(compressedBase64);
                        const parsedData = JSON.parse(jsonString);
                        await importRecordsToDB(parsedData);
                    }
                } catch (scanErr) {
                    console.warn('Błąd klatki skanowania:', scanErr);
                }
            }, 250);

        } catch (err) {
            console.error('Błąd kamery:', err);
            const hint = err.name === 'NotReadableError'
                ? 'Kamera jest zajęta przez inną aplikację (np. MS Teams).'
                : 'Sprawdź uprawnienia kamery przy ikonie kłódki na pasku adresu.';
            qrStatus.innerHTML = `<span style="color:#ff5252;">Błąd kamery (${err.name}):</span> ${err.message}<br>${hint}`;
        }
    });
}

const btnCloseQr = document.getElementById('btn-close-qr');
if (btnCloseQr) btnCloseQr.addEventListener('click', stopQrScanner);

const fileInput = document.getElementById('androidJsonInput');
const dropZone = document.getElementById('androidImportZone');
const importBtn = document.getElementById('androidImportBtn');

if (importBtn && fileInput) {
    importBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', (e) => {
        if (e.target.files.length > 0) {
            readJsonFile(e.target.files[0]);
            fileInput.value = '';
        }
    });
}

if (dropZone) {
    dropZone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropZone.style.backgroundColor = 'rgba(76, 175, 80, 0.15)';
    });
    dropZone.addEventListener('dragleave', () => {
        dropZone.style.backgroundColor = '';
    });
    dropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropZone.style.backgroundColor = '';
        if (e.dataTransfer.files.length > 0) readJsonFile(e.dataTransfer.files[0]);
    });
}

function readJsonFile(file) {
    const reader = new FileReader();
    reader.onload = async (ev) => {
        try {
            const data = JSON.parse(ev.target.result);
            await importRecordsToDB(data);
        } catch (err) {
            alert('Błąd wczytywania pliku JSON: ' + err.message);
        }
    };
    reader.readAsText(file);
}

// ======================================================
// 7. START APLIKACJI
// ======================================================
window.onload = async () => {
    await initDB();
    loadLocalSettings();
    document.getElementById('inp-start').value = getLocalIsoForInput(new Date());
    generateDurationOptions();
    await updatePeriodUI();
};
