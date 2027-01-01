import { db } from './firebase.js';
import { doc, onSnapshot, runTransaction, deleteField } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import { state } from './store.js';
import { generateUUID, calculateYearlyData } from './utils.js'; 
import { handleAuthAction, handleGuestLogin, logout, checkAutoLogin, toggleMode, inviteUser } from './auth.js';

// ==========================================
// [1] 핵심 유틸리티
// ==========================================

function formatDateKey(year, month, day) {
    if (year instanceof Date) {
        const d = year;
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        return `${yyyy}-${mm}-${dd}`;
    }
    const mm = String(month + 1).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    return `${year}-${mm}-${dd}`;
}

function parseDateStr(dateStr) {
    if (!dateStr) return new Date();
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d);
}

function sanitizeColor(color) {
    return /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/.test(color) ? color : '#4285F4';
}

// 배열 위치가 아니라 내용 기반으로 고정 id를 만들어, 같은 날짜의 다른 항목이
// 삭제/이동되어 배열 인덱스가 밀려도 이 항목의 id는 바뀌지 않도록 함
function hashString(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = (hash * 31 + str.charCodeAt(i)) | 0;
    }
    return (hash >>> 0).toString(36);
}

// 제목/날짜가 빠진 옛 데이터를 해당 날짜의 일정으로 보정(수정·이동이 정상 동작하도록)
function fillEventDefaults(e, dateKey) {
    const startDate = e.startDate || dateKey;
    return { ...e, title: e.title ?? "", startDate, endDate: e.endDate || startDate };
}

function parseEventsArray(rawData, dateKey) {
    if (!rawData || typeof rawData !== 'string') return [];
    try {
        if (rawData.startsWith('[')) {
            const parsed = JSON.parse(rawData);
            if (!Array.isArray(parsed)) return [];
            // 배열 내 항목에 id가 없으면 내용 기반 고정 id 부여(수정/삭제/이동 가능하도록)
            return parsed.filter(e => e && typeof e === 'object').map((e) => {
                if (e.id) return fillEventDefaults(e, dateKey);
                const content = `${dateKey}|${e.title}|${e.startTime}|${e.endTime}|${e.desc}`;
                return { ...fillEventDefaults(e, dateKey), id: `legacy-${hashString(content)}` };
            });
        }
        if (rawData.startsWith('{')) {
            const obj = JSON.parse(rawData);
            // 단일 객체 레거시 일정에 id가 없으면 고정 id 부여
            if (!obj.id) obj.id = `legacy-${dateKey}`;
            return [fillEventDefaults(obj, dateKey)];
        }
    } catch (e) {
        console.error(`이벤트 데이터 파싱 실패 (${dateKey}):`, e);
        return [];
    }
    // 레거시 평문 일정: id가 호출마다 바뀌면 수정/삭제/이동이 불가능하므로 날짜 기반 고정 id 사용
    return [{
        id: `legacy-${dateKey}`,
        title: rawData,
        isAllDay: true,
        color: "#4285F4",
        startDate: dateKey,
        endDate: dateKey
    }];
}

function getEventsArray(dateKey) {
    return parseEventsArray(state.eventsCache[dateKey], dateKey);
}

// 트랜잭션에서 막 읽어온 최신 events 맵을 기준으로 파싱(로컬 캐시 지연 회피용)
function getEventsArrayFromMap(eventsMap, dateKey) {
    return parseEventsArray(eventsMap[dateKey], dateKey);
}

function closeAndReturnToCalendar() {
    const listModal = document.getElementById('list-modal');
    const eventModal = document.getElementById('event-modal');
    // 저장/삭제 처리 중 사용자가 이미 창을 닫았다면 더 뒤로 가지 않음(앱 이탈 방지)
    if (eventModal.style.display !== 'flex') return;
    if (listModal.style.display === 'flex') {
        eventModal.style.display = 'none';
        listModal.style.display = 'none';
        history.go(-2);
    } else {
        history.back();
    }
}

// [수정] 시간 선택기 초기화 및 이벤트 리스너 추가
function initTimeSelects() {
    const hours = document.querySelectorAll('#start-hour, #end-hour');
    const mins = document.querySelectorAll('#start-min, #end-min');
    const ampms = document.querySelectorAll('#start-ampm, #end-ampm');

    ampms.forEach(sel => {
        sel.innerHTML = `<option value="AM">오전</option><option value="PM">오후</option>`;
    });

    let hOptions = "";
    for(let i=1; i<=12; i++) hOptions += `<option value="${i}">${i}</option>`;
    hours.forEach(sel => sel.innerHTML = hOptions);

    let mOptions = "";
    for(let i=0; i<60; i+=10) {
        const val = String(i).padStart(2, '0');
        mOptions += `<option value="${val}">${val}</option>`;
    }
    mins.forEach(sel => sel.innerHTML = mOptions);

    // [New] 시작 시간이 '오후'로 바뀌면 종료 시간도 자동으로 '오후'로 변경
    document.getElementById('start-ampm').addEventListener('change', function() {
        if (this.value === 'PM') {
            document.getElementById('end-ampm').value = 'PM';
        }
    });
}

function getTimeStringFromSelects(prefix) {
    const ampm = document.getElementById(`${prefix}-ampm`).value;
    let hour = parseInt(document.getElementById(`${prefix}-hour`).value);
    const min = document.getElementById(`${prefix}-min`).value;

    if (ampm === "PM" && hour < 12) hour += 12;
    if (ampm === "AM" && hour === 12) hour = 0;

    return `${String(hour).padStart(2, '0')}:${min}`;
}

function setSelectsFromTimeString(prefix, timeStr) {
    if (!timeStr) timeStr = "09:00";
    
    let [h, m] = timeStr.split(':').map(Number);
    if (isNaN(h) || isNaN(m)) { h = 9; m = 0; }

    m = Math.floor(m / 10) * 10;

    let ampm = "AM";
    if (h >= 12) {
        ampm = "PM";
        if (h > 12) h -= 12;
    }
    if (h === 0) h = 12;

    document.getElementById(`${prefix}-ampm`).value = ampm;
    document.getElementById(`${prefix}-hour`).value = h;
    document.getElementById(`${prefix}-min`).value = String(m).padStart(2, '0');
}


// ==========================================
// [2] 일정 이동 및 저장 로직
// ==========================================

async function moveEvent(eventData, newStartDateStr) {
    if (!state.isAdmin) { alert("일정을 이동할 권한이 없습니다."); return; }
    const eventId = eventData.id;
    if (!eventId) { alert("데이터 오류: ID가 없습니다."); return; }

    const churchRef = doc(db, "churches", state.churchInfo.id);

    try {
        // 서버 최신 데이터를 다시 읽어 그 위에서 계산 → 동시 편집으로 인한 데이터 유실 방지
        await runTransaction(db, async (tx) => {
            const snap = await tx.get(churchRef);
            if (!snap.exists()) throw new Error("문서를 찾을 수 없습니다.");
            const freshEvents = snap.data().events || {};

            // 이동 대상은 드래그 시작 시점의 날짜가 아니라 id로 최신 데이터 전체에서 찾음
            // (그사이 다른 사용자가 날짜를 바꿨거나 삭제했어도 중복/부활이 생기지 않도록)
            let freshEventObj = null;
            const tempUpdates = {};
            Object.keys(freshEvents).forEach(key => {
                const arr = getEventsArrayFromMap(freshEvents, key);
                const found = arr.find(e => e.id === eventId);
                if (found) {
                    freshEventObj = freshEventObj || found;
                    tempUpdates[key] = arr.filter(e => e.id !== eventId);
                }
            });
            if (!freshEventObj) throw new Error("이미 삭제된 일정입니다.");

            const diffTime = parseDateStr(freshEventObj.endDate) - parseDateStr(freshEventObj.startDate);
            const durationDays = Math.round(diffTime / (1000 * 60 * 60 * 24));
            const newStart = parseDateStr(newStartDateStr);
            const newEnd = new Date(newStart);
            newEnd.setDate(newEnd.getDate() + durationDays);

            const updatedEvent = { ...freshEventObj, startDate: formatDateKey(newStart), endDate: formatDateKey(newEnd) };

            let loopDate = new Date(newStart);
            while (loopDate <= newEnd) {
                const key = formatDateKey(loopDate);
                const currentArr = tempUpdates[key] !== undefined ? tempUpdates[key] : getEventsArrayFromMap(freshEvents, key);
                tempUpdates[key] = [...currentArr, updatedEvent];
                loopDate.setDate(loopDate.getDate() + 1);
            }

            const finalUpdates = {};
            for (const [key, arr] of Object.entries(tempUpdates)) {
                finalUpdates[`events.${key}`] = arr.length === 0 ? deleteField() : JSON.stringify(arr);
            }
            tx.update(churchRef, finalUpdates);
        });
    } catch(e) {
        alert("이동 실패: " + e.message);
    }
}

// 저장/삭제 버튼 연타로 같은 요청이 겹쳐 실행되는 것을 방지
let isScheduleSubmitting = false;

async function saveSchedule() {
    if (isScheduleSubmitting) return;
    const titleVal = document.getElementById('input-title').value.trim();
    const startDateVal = document.getElementById('start-date').value;
    const endDateVal = document.getElementById('end-date').value;

    const startTimeVal = getTimeStringFromSelects('start');
    const endTimeVal = getTimeStringFromSelects('end');

    const isAllDay = document.getElementById('all-day-check').checked;
    const colorVal = document.getElementById('selected-color').value;
    const descVal = document.getElementById('input-desc').value.trim();

    if (!state.isAdmin) { alert("일정을 저장할 권한이 없습니다."); return; }
    if (!titleVal) { alert("제목을 입력해주세요."); return; }
    if (!startDateVal) { alert("시작일을 입력해주세요."); return; }
    if (!endDateVal) { alert("종료일을 입력해주세요."); return; }

    const startDateTime = new Date(`${startDateVal}T${startTimeVal}`);
    const endDateTime = new Date(`${endDateVal}T${endTimeVal}`);

    if (isNaN(startDateTime.getTime()) || isNaN(endDateTime.getTime())) {
        alert("날짜 형식이 올바르지 않습니다.");
        return;
    }

    // 하루 종일 일정은 (숨겨진) 시간 값과 무관하게 날짜만 비교
    if (isAllDay ? endDateVal < startDateVal : endDateTime < startDateTime) {
        alert("종료 일시가 시작 일시보다 빠를 수 없습니다.");
        return;
    }

    const newId = state.currentEditingId || generateUUID();
    const eventObj = {
        id: newId,
        title: titleVal,
        startDate: startDateVal,
        endDate: endDateVal,
        startTime: startTimeVal,
        endTime: endTimeVal,
        isAllDay: isAllDay,
        color: colorVal,
        desc: descVal
    };

    const editingId = state.currentEditingId;
    const churchRef = doc(db, "churches", state.churchInfo.id);

    isScheduleSubmitting = true;
    try {
        // 서버 최신 데이터를 다시 읽어 그 위에서 계산 → 동시 편집으로 인한 데이터 유실 방지
        await runTransaction(db, async (tx) => {
            const snap = await tx.get(churchRef);
            if (!snap.exists()) throw new Error("문서를 찾을 수 없습니다.");
            const freshEvents = snap.data().events || {};

            let tempUpdates = {};

            if (editingId) {
                Object.keys(freshEvents).forEach(key => {
                    const arr = getEventsArrayFromMap(freshEvents, key);
                    if (arr.find(e => e.id === editingId)) {
                        tempUpdates[key] = arr.filter(e => e.id !== editingId);
                    }
                });
            }

            let loopDate = parseDateStr(startDateVal);
            const finalEndObj = parseDateStr(endDateVal);

            while (loopDate <= finalEndObj) {
                const key = formatDateKey(loopDate);
                const currentArr = tempUpdates[key] !== undefined ? tempUpdates[key] : getEventsArrayFromMap(freshEvents, key);
                tempUpdates[key] = [...currentArr, eventObj];
                loopDate.setDate(loopDate.getDate() + 1);
            }

            const finalUpdates = {};
            for (const [key, arr] of Object.entries(tempUpdates)) {
                finalUpdates[`events.${key}`] = arr.length === 0 ? deleteField() : JSON.stringify(arr);
            }
            tx.update(churchRef, finalUpdates);
        });
        closeAndReturnToCalendar();
    } catch(e) {
        alert("저장 실패: " + e.message);
    } finally {
        isScheduleSubmitting = false;
    }
}

async function deleteSchedule() {
    if (isScheduleSubmitting) return;
    if (!state.isAdmin) { alert("일정을 삭제할 권한이 없습니다."); return; }
    if(!confirm("이 일정을 삭제하시겠습니까?")) return;
    if (!state.currentEditingId) return;

    const editingId = state.currentEditingId;
    const churchRef = doc(db, "churches", state.churchInfo.id);

    isScheduleSubmitting = true;
    try {
        // 서버 최신 데이터를 다시 읽어 그 위에서 계산 → 동시 편집으로 인한 데이터 유실 방지
        await runTransaction(db, async (tx) => {
            const snap = await tx.get(churchRef);
            if (!snap.exists()) throw new Error("문서를 찾을 수 없습니다.");
            const freshEvents = snap.data().events || {};

            const finalUpdates = {};
            Object.keys(freshEvents).forEach(key => {
                const arr = getEventsArrayFromMap(freshEvents, key);
                if (arr.find(e => e.id === editingId)) {
                    const newArr = arr.filter(e => e.id !== editingId);
                    finalUpdates[`events.${key}`] = newArr.length === 0 ? deleteField() : JSON.stringify(newArr);
                }
            });

            if (Object.keys(finalUpdates).length > 0) {
                tx.update(churchRef, finalUpdates);
            }
        });
        closeAndReturnToCalendar();
    } catch(e) {
        alert("삭제 실패: " + e.message);
    } finally {
        isScheduleSubmitting = false;
    }
}

// ==========================================
// [3] 화면 렌더링
// ==========================================

function enterService(docId, name, isManager) {
    state.churchInfo = { id: docId, name: name };
    state.isAdmin = isManager; 
    
    document.getElementById('auth-view').style.display = 'none';
    document.getElementById('calendar-view').style.display = 'flex';
    document.getElementById('display-church-name').innerText = name;
    
    // 재입장 시 이전 리스너가 남아 중복 렌더링되지 않도록 기존 구독 해제
    if (state.unsubscribeSnapshot) state.unsubscribeSnapshot();
    state.unsubscribeSnapshot = onSnapshot(doc(db, "churches", docId), (docSnap) => {
        if (docSnap.exists()) {
            const data = docSnap.data();
            state.eventsCache = data.events || {};
            calculateYearlyData(state.currentYear, state);
            renderCalendar();

            if (document.getElementById('list-modal').style.display === 'flex') {
                const dateKey = document.getElementById('list-modal').getAttribute('data-key');
                if (dateKey) openListModal(dateKey);
            }
        }
    }, (error) => {
        console.error("실시간 동기화 오류:", error);
        alert("일정 동기화 중 오류가 발생했습니다. 네트워크 상태를 확인해주세요.");
    });

    initGestures();
}

// '로그인 없이 보기': 특정 그룹 데이터 없이 교회력(절기/공휴일)만 보여주는 미리보기.
// Firestore 조회/구독이 필요 없으므로 실시간 리스너를 걸지 않음
function enterGuestView() {
    if (state.unsubscribeSnapshot) { state.unsubscribeSnapshot(); state.unsubscribeSnapshot = null; }

    state.churchInfo = { id: null, name: "" };
    state.isAdmin = false;
    state.eventsCache = {};

    document.getElementById('auth-view').style.display = 'none';
    document.getElementById('calendar-view').style.display = 'flex';
    document.getElementById('display-church-name').innerText = "게스트 보기";

    calculateYearlyData(state.currentYear, state);
    renderCalendar();
    initGestures();
}

function renderCalendar() {
    removeExpandedBadge();

    calculateYearlyData(state.currentYear, state);
    const grid = document.getElementById('calendar-grid');
    const monthDisplay = document.getElementById('current-month-year');
    const seasonDisplay = document.getElementById('liturgical-season');
    
    document.getElementById('move-guide').onclick = exitMoveMode;

    grid.innerHTML = ''; 

    monthDisplay.innerText = `${state.currentYear}년 ${state.currentMonth + 1}월`;
    updateLiturgicalBadge(seasonDisplay);

    const dayNames = ['일', '월', '화', '수', '목', '금', '토'];
    dayNames.forEach((name, index) => {
        const header = document.createElement('div');
        header.className = 'day-name';
        if (index === 0) header.classList.add('sun');
        header.innerText = name;
        grid.appendChild(header);
    });

    const firstDayOfMonth = new Date(state.currentYear, state.currentMonth, 1);
    const lastDayOfMonth = new Date(state.currentYear, state.currentMonth + 1, 0);
    
    const startDayOfWeek = firstDayOfMonth.getDay();
    const totalDays = lastDayOfMonth.getDate();
    const prevMonthLastDate = new Date(state.currentYear, state.currentMonth, 0).getDate();

    for (let i = 0; i < startDayOfWeek; i++) {
        const dayNum = prevMonthLastDate - startDayOfWeek + i + 1;
        let pm = state.currentMonth - 1;
        let py = state.currentYear;
        if (pm < 0) { pm = 11; py--; }
        createDayCell(grid, py, pm, dayNum, true);
    }

    for (let i = 1; i <= totalDays; i++) {
        createDayCell(grid, state.currentYear, state.currentMonth, i, false);
    }

    const filledCells = startDayOfWeek + totalDays;
    const remainingCells = 42 - filledCells;
    
    for (let i = 1; i <= remainingCells; i++) {
        let nm = state.currentMonth + 1;
        let ny = state.currentYear;
        if (nm > 11) { nm = 0; ny++; }
        createDayCell(grid, ny, nm, i, true);
    }
}

function createDayCell(grid, year, month, day, isOtherMonth) {
    const dayEl = document.createElement('div');
    dayEl.className = 'day';
    if (isOtherMonth) dayEl.classList.add('other-month');

    const dateKey = formatDateKey(year, month, day);
    
    dayEl.setAttribute('data-date', dateKey);

    if (state.isAdmin) {
        dayEl.ondragover = (e) => { e.preventDefault(); dayEl.classList.add('drag-over'); };
        dayEl.ondragleave = () => { dayEl.classList.remove('drag-over'); };
        dayEl.ondrop = (e) => {
            e.preventDefault();
            dayEl.classList.remove('drag-over');
            const json = e.dataTransfer.getData('text/plain');
            if (json) {
                try {
                    const data = JSON.parse(json);
                    if (data && data.id) moveEvent(data, dateKey);
                } catch {
                    // 외부에서 드래그된 일반 텍스트 등은 무시
                }
            }
        };
    }

    dayEl.onclick = (e) => {
        removeExpandedBadge();

        // 길게 눌러 이동 모드에 들어간 직후 손을 뗄 때 발생하는 클릭은 무시
        if (Date.now() - state.longPressReleasedAt < 250) return;

        if (state.isMovingMode && state.movingEventData) {
            moveEvent(state.movingEventData, dateKey);
            exitMoveMode();
            return;
        }

        const dayEvents = getEventsArray(dateKey);
        if (dayEvents.length > 0) {
            openListModal(dateKey);
        } else {
            if (state.isAdmin) openModal(year, month + 1, day);
        }
    };
    
    const dateNum = document.createElement('span');
    dateNum.className = 'date-num';
    dateNum.innerText = day;
    dayEl.appendChild(dateNum);

    if (!isOtherMonth) {
        const currentDayOfWeek = new Date(year, month, day).getDay();
        const shortKey = `${year}-${month+1}-${day}`;
        let isRedDay = currentDayOfWeek === 0;
        const dayInfos = state.cachedHolidays[shortKey];

        const badgeContainer = document.createElement('div');
        badgeContainer.className = 'badge-container';

        if (dayInfos) {
            dayInfos.forEach(info => {
                const badge = document.createElement('div');
                badge.className = 'badge';
                badge.innerText = info.name;
                
                let bg, txt;
                if (info.color) {
                    bg = info.color; txt = "#fff";
                    if (info.isHoliday) isRedDay = true; 
                } else if (info.isHoliday) {
                    badge.classList.add('holiday-badge');
                    bg = "var(--holiday-bg)"; txt = "var(--holiday)";
                    isRedDay = true;
                } else if (info.type === 'lit') {
                    badge.classList.add('lit-badge');
                    bg = "var(--lit-bg)"; txt = "var(--lit-text)";
                }
                
                if(bg) badge.style.backgroundColor = bg;
                if(txt) badge.style.color = txt;

                badge.onclick = (e) => {
                    // 이동 모드에서는 배지를 눌러도 날짜 칸 클릭(이동)으로 처리되도록 전파 허용
                    if (state.isMovingMode) return;
                    e.stopPropagation();
                    const computedStyle = getComputedStyle(badge);
                    showExpandedBadge(badge, info.name, computedStyle.backgroundColor, computedStyle.color);
                };
                badgeContainer.appendChild(badge);
            });
        }
        
        if (isRedDay) dayEl.classList.add('sun');
        dayEl.appendChild(badgeContainer);
    } else {
        const badgeContainer = document.createElement('div');
        badgeContainer.className = 'badge-container';
        dayEl.appendChild(badgeContainer);
    }

    const events = state.eventsCache;
    if (events[dateKey]) { 
        const dayEvents = getEventsArray(dateKey);
        const container = dayEl.querySelector('.badge-container');
        
        dayEvents.forEach(data => {
            const eventBadge = document.createElement('div');
            eventBadge.className = 'badge';
            
            let displayTitle = data.title;
            if(!data.isAllDay && data.startTime) {
                let [h, m] = data.startTime.split(':').map(Number);
                let ampm = h >= 12 ? '오후' : '오전';
                if (h > 12) h -= 12;
                if (h === 0) h = 12;
                displayTitle = `${displayTitle} ${ampm} ${h}:${String(m).padStart(2,'0')}`;
            }
            
            eventBadge.style.backgroundColor = sanitizeColor(data.color);
            eventBadge.style.color = "#fff";
            eventBadge.innerText = displayTitle;
            
            if (state.isMovingMode && state.movingEventData && state.movingEventData.id === data.id) {
                eventBadge.classList.add('moving-selected');
            }

            if (state.isAdmin) {
                eventBadge.setAttribute('draggable', 'true');
                eventBadge.ondragstart = (e) => {
                    e.stopPropagation();
                    e.dataTransfer.setData('text/plain', JSON.stringify(data));
                    eventBadge.classList.add('dragging');
                };
                eventBadge.ondragend = () => { eventBadge.classList.remove('dragging'); };
                let longPressed = false;
                eventBadge.addEventListener('touchstart', (e) => {
                    state.longPressTimer = setTimeout(() => { longPressed = true; enterMoveMode(data); }, 600);
                }, {passive: true});
                const cancelLongPress = () => {
                    if (state.longPressTimer) {
                        clearTimeout(state.longPressTimer);
                        state.longPressTimer = null;
                    }
                };
                // 스크롤(터치 이동) 중에는 길게누름 이동 모드가 발동하지 않도록 취소
                eventBadge.addEventListener('touchmove', cancelLongPress, {passive: true});
                const endPress = () => {
                    cancelLongPress();
                    if (longPressed) { longPressed = false; state.longPressReleasedAt = Date.now(); }
                };
                eventBadge.addEventListener('touchend', endPress, {passive: true});
                eventBadge.addEventListener('touchcancel', endPress, {passive: true});
            }

            eventBadge.onclick = (e) => {
                // 이동 모드에서는 날짜 칸 클릭(이동)으로 처리되도록 전파 허용
                if (state.isMovingMode) return;
                e.stopPropagation();
                openListModal(dateKey);
            };

            container.appendChild(eventBadge);
        });
    }

    const today = new Date();
    if (year === today.getFullYear() && month === today.getMonth() && day === today.getDate()) {
        dayEl.classList.add('today');
    }
    
    grid.appendChild(dayEl);
}

// ==========================================
// [4] 모달 로직
// ==========================================

function openListModal(dateKey) {
    const modal = document.getElementById('list-modal');
    const container = document.getElementById('event-list-container');
    const title = document.getElementById('list-date-title');
    
    // 이미 열려 있는 목록을 갱신(실시간 동기화)할 때는 히스토리를 쌓지 않음
    if (modal.style.display !== 'flex') {
        history.pushState({ modal: 'list' }, null, '');
    }

    const [y, m, d] = dateKey.split('-').map(Number);
    title.innerText = `${m}월 ${d}일 일정`;
    modal.setAttribute('data-key', dateKey); 
    
    container.innerHTML = ""; 
    
    const dayEvents = getEventsArray(dateKey);

    if (dayEvents.length === 0) {
        container.innerHTML = `<div class="empty-list-msg">일정이 없습니다.</div>`;
    } else {
        dayEvents.forEach(evt => {
            const item = document.createElement('div');
            item.className = 'event-list-item';
            
            let timeStr = "하루 종일";
            if (!evt.isAllDay && evt.startTime) {
                let [h, min] = evt.startTime.split(':').map(Number);
                let ampm = h >= 12 ? '오후' : '오전';
                if (h > 12) h -= 12;
                if (h === 0) h = 12;
                
                timeStr = `${ampm} ${h}:${String(min).padStart(2,'0')}`;
                if (evt.endTime) {
                    let [eh, emin] = evt.endTime.split(':').map(Number);
                    let eampm = eh >= 12 ? '오후' : '오전';
                    if (eh > 12) eh -= 12;
                    if (eh === 0) eh = 12;
                    timeStr += ` ~ ${eampm} ${eh}:${String(emin).padStart(2,'0')}`;
                }
            }

            const dot = document.createElement('div');
            dot.className = 'event-color-dot';
            dot.style.backgroundColor = sanitizeColor(evt.color);

            const info = document.createElement('div');
            info.className = 'event-info';

            const titleSpan = document.createElement('span');
            titleSpan.className = 'event-title';
            titleSpan.textContent = evt.title;

            const timeSpan = document.createElement('span');
            timeSpan.className = 'event-time';
            timeSpan.textContent = timeStr;

            info.appendChild(titleSpan);
            info.appendChild(timeSpan);
            item.appendChild(dot);
            item.appendChild(info);

            item.onclick = () => {
                history.pushState({ modal: 'edit' }, null, ''); 
                openEditModal(evt);
            };

            container.appendChild(item);
        });
    }

    modal.style.display = 'flex';
}

function closeListModal() {
    history.back();
}

window.openAddModalFromList = function() {
    if (!state.isAdmin) { alert("일정을 추가할 권한이 없습니다. 비밀번호로 입장해주세요."); return; }
    const dateKey = document.getElementById('list-modal').getAttribute('data-key');
    if(!dateKey) return;
    const [y, m, d] = dateKey.split('-').map(Number);
    openModal(y, m, d);
}

function openModal(year, month, day) {
    if(state.isMovingMode) return;

    const modal = document.getElementById('event-modal');
    // 모달이 실제로 닫혀 있을 때만 히스토리 추가(새로고침 후 남은 history.state에 영향받지 않도록)
    if (modal.style.display !== 'flex') {
        history.pushState({ modal: 'add' }, null, '');
    }

    modal.style.display = 'flex';
    document.getElementById('modal-title').innerText = "일정 추가";
    document.getElementById('btn-delete').style.display = 'none'; 

    state.currentEditingId = null;
    const dateStr = formatDateKey(year, month-1, day); 
    
    setModalValues(dateStr, dateStr, "", "", "", true, "#4285F4", "");
}

function openEditModal(evt) {
    const modal = document.getElementById('event-modal');
    modal.style.display = 'flex';
    document.getElementById('modal-title').innerText = "일정 수정";
    document.getElementById('btn-delete').style.display = 'block'; 

    state.currentEditingId = evt.id;
    
    setModalValues(
        evt.startDate, 
        evt.endDate, 
        evt.title, 
        evt.startTime, 
        evt.endTime, 
        evt.isAllDay, 
        evt.color, 
        evt.desc
    );
}

function setModalValues(sDate, eDate, title, sTime, eTime, allDay, color, desc) {
    document.getElementById('input-title').value = title;
    document.getElementById('start-date').value = sDate;
    document.getElementById('end-date').value = eDate;
    
    setSelectsFromTimeString('start', sTime);
    setSelectsFromTimeString('end', eTime);

    document.getElementById('all-day-check').checked = allDay;
    toggleTimeInputs();
    document.getElementById('input-desc').value = desc || "";
    
    const colorVal = color || "#4285F4";
    document.querySelectorAll('.color-option').forEach(o => {
        o.classList.remove('selected');
        if(o.getAttribute('data-color') === colorVal) o.classList.add('selected');
    });
    document.getElementById('selected-color').value = colorVal;
}

function closeModal() {
    history.back();
}

function toggleTimeInputs() {
    const isAllDay = document.getElementById('all-day-check').checked;
    
    const startGroup = document.getElementById('start-time-group');
    const endGroup = document.getElementById('end-time-group');
    
    if(isAllDay) {
        startGroup.classList.add('disabled-time');
        endGroup.classList.add('disabled-time');
    } else {
        startGroup.classList.remove('disabled-time');
        endGroup.classList.remove('disabled-time');
    }
}

function changeMonth(step) {
    if(step === 0) { 
        const now = new Date();
        state.currentMonth = now.getMonth();
        state.currentYear = now.getFullYear();
    } else {
        state.currentMonth += step;
        if (state.currentMonth < 0) { state.currentMonth = 11; state.currentYear--; } 
        else if (state.currentMonth > 11) { state.currentMonth = 0; state.currentYear++; }
    }
    renderCalendar();
}

async function shareMonth() {
    const events = state.eventsCache;
    const churchName = state.churchInfo.name || "우리교회";
    let monthEvents = [];
    // 여러 날 일정이 날짜별로 중복 등장하므로 id 기준 한 번만 수록(해당 월 첫 등장일 기준)
    const seenIds = new Set();

    // 날짜순으로 처리해야 "첫 등장일"이 가장 빠른 날로 잡힘
    Object.keys(events).sort().forEach(key => {
        const [y, m, d] = key.split('-').map(Number);
        if (y === state.currentYear && m === (state.currentMonth + 1)) {
            const dayEvents = getEventsArray(key);
            dayEvents.forEach(data => {
                if (data.id) {
                    if (seenIds.has(data.id)) return;
                    seenIds.add(data.id);
                }
                monthEvents.push({
                    day: d,
                    title: data.title,
                    time: data.isAllDay ? "종일" : (data.startTime || ""),
                    desc: data.desc || ""
                });
            });
        }
    });

    monthEvents.sort((a, b) => a.day - b.day);

    let shareText = `[${churchName} ${state.currentMonth + 1}월 일정]\n\n`;
    if (monthEvents.length === 0) {
        shareText += "등록된 일정이 없습니다.";
    } else {
        monthEvents.forEach(e => {
            let line = `${state.currentMonth+1}월 ${e.day}일`;
            if (e.time) line += ` (${e.time})`;
            line += `: ${e.title}`;
            shareText += `${line}\n`;
        });
    }
    
    shareText += "\n\nFAITHS 크리스천 성장 도구 플랫폼\nhttps://csy870617.github.io/faiths/";

    if (navigator.share) {
        try {
            await navigator.share({ text: shareText });
        } catch (err) {
            if (err.name !== 'AbortError') copyToClipboard(shareText);
        }
    } else {
        copyToClipboard(shareText);
    }
}

function copyToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(() => {
            alert("일정이 클립보드에 복사되었습니다.");
        }).catch(() => fallbackCopy(text));
    } else {
        fallbackCopy(text);
    }
}

// clipboard API 미지원(비보안 컨텍스트, 구형 브라우저) 환경 대비
function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
        if (!document.execCommand('copy')) throw new Error('copy failed');
        alert("일정이 클립보드에 복사되었습니다.");
    } catch {
        alert("복사에 실패했습니다.");
    }
    ta.remove();
}

function updateLiturgicalBadge(element) {
    const m = state.currentMonth + 1;
    let name = "창조절 (평년)";
    let color = "#e6f4ea";
    let text = "#137333";

    if (m === 12) { name = "대림절"; color = "#f3e8fd"; text = "#9333ea"; }
    else if (m === 1 || m === 2) { name = "주현절"; color = "#f1f3f4"; text = "#3c4043"; }
    else if (m === 3) { name = "사순절"; color = "#f3e8fd"; text = "#9333ea"; }
    else if (m === 4) { name = "부활절기"; color = "#fef7e0"; text = "#b06000"; }
    // 창조절은 9월 첫 주일부터 시작(utils.js의 '창조절 시작'과 일치)하므로 6~8월은 성령강림절기
    else if (m >= 5 && m <= 8) { name = "성령강림절기"; color = "#fce8e6"; text = "#c5221f"; }
    
    element.innerText = name;
    element.style.backgroundColor = color;
    element.style.color = text;
}

// showExpandedBadge가 등록한 임시 document 클릭 리스너(카드 바깥 클릭 시 닫기용) 참조.
// 카드가 사용자 클릭이 아닌 다른 경로(달력 재렌더링 등)로 제거될 때도 함께 정리하기 위함
let expandedBadgeCloseHandler = null;

function removeExpandedBadge() {
    const existing = document.querySelector('.expanded-badge-card');
    if (existing) existing.remove();
    if (expandedBadgeCloseHandler) {
        document.removeEventListener('click', expandedBadgeCloseHandler);
        expandedBadgeCloseHandler = null;
    }
}

function showExpandedBadge(element, text, bgColor, textColor) {
    removeExpandedBadge();

    const rect = element.getBoundingClientRect();
    const card = document.createElement('div');
    card.className = 'expanded-badge-card';
    card.innerText = text;

    if(bgColor) card.style.backgroundColor = bgColor;
    if(textColor) card.style.color = textColor;

    card.style.top = `${rect.top}px`;
    card.style.left = `${rect.left}px`;

    card.onclick = (e) => { e.stopPropagation(); removeExpandedBadge(); };
    document.body.appendChild(card);

    setTimeout(() => {
        expandedBadgeCloseHandler = (e) => {
            if (e.target !== card) removeExpandedBadge();
        };
        document.addEventListener('click', expandedBadgeCloseHandler);
    }, 0);
}

function enterMoveMode(data) {
    state.isMovingMode = true;
    state.movingEventData = data;
    document.getElementById('move-guide').style.display = 'block';
    renderCalendar(); 
}

function exitMoveMode() {
    state.isMovingMode = false;
    state.movingEventData = null;
    document.getElementById('move-guide').style.display = 'none';
    renderCalendar();
}

function initGestures() {
    const container = document.getElementById('calendar-grid');
    if(!container) return;
    // 재입장 시 리스너가 중복 등록되어 한 번에 여러 달이 넘어가는 것 방지
    if (state.gesturesInitialized) return;
    state.gesturesInitialized = true;

    // 모달이 열려 있으면 달력 제스처(달 이동) 무시
    const isModalOpen = () =>
        document.getElementById('event-modal').style.display === 'flex' ||
        document.getElementById('list-modal').style.display === 'flex';

    container.addEventListener('wheel', (e) => {
        if (isModalOpen() || state.isAnimating || e.deltaY === 0) return;
        if (e.deltaY > 0) changeMonth(1); else changeMonth(-1);
        state.isAnimating = true; setTimeout(() => state.isAnimating = false, 500);
    }, {passive: true});

    container.addEventListener('touchstart', (e) => { state.touchStartX = e.changedTouches[0].screenX; }, {passive:true});
    container.addEventListener('touchend', (e) => {
        if (isModalOpen()) return;
        state.touchEndX = e.changedTouches[0].screenX;
        if (state.touchEndX < state.touchStartX - 50) changeMonth(1);
        if (state.touchEndX > state.touchStartX + 50) changeMonth(-1);
    }, {passive:true});
}

function setupColorPalette() {
    const palette = document.getElementById('color-palette');
    const hiddenInput = document.getElementById('selected-color');
    const options = palette.querySelectorAll('.color-option');
    options.forEach(opt => {
        opt.addEventListener('click', () => {
            options.forEach(o => o.classList.remove('selected'));
            opt.classList.add('selected');
            hiddenInput.value = opt.getAttribute('data-color');
        });
    });
}

function setupDateListeners() {
    const startDateInput = document.getElementById('start-date');
    const endDateInput = document.getElementById('end-date');
    startDateInput.addEventListener('change', function() {
        if (endDateInput.value < this.value) {
            endDateInput.value = this.value;
        }
    });
}

window.addEventListener('popstate', () => {
    const eventModal = document.getElementById('event-modal');
    const listModal = document.getElementById('list-modal');
    if (eventModal && eventModal.style.display === 'flex') {
        eventModal.style.display = 'none';
        // 입력 모달이 닫히면 편집 상태도 초기화(다음 추가/수정 진입 시 잔류 방지)
        state.currentEditingId = null;
        return;
    }
    if (listModal && listModal.style.display === 'flex') {
        listModal.style.display = 'none';
    }
});

// [Global Link]
window.enterService = enterService;
window.enterGuestView = enterGuestView;
window.handleAuthAction = handleAuthAction;
window.handleGuestLogin = handleGuestLogin;
window.inviteUser = inviteUser;
window.toggleMode = toggleMode;
window.changeMonth = changeMonth;
window.logout = logout;
window.shareMonth = shareMonth;
window.saveSchedule = saveSchedule;
window.deleteSchedule = deleteSchedule;
window.closeModal = closeModal;
window.closeListModal = closeListModal;
window.toggleTimeInputs = toggleTimeInputs;
window.exitMoveMode = exitMoveMode;
window.openAddModalFromList = openAddModalFromList;

// Init
checkAutoLogin();
setupColorPalette();
setupDateListeners();
initTimeSelects(); // [New]