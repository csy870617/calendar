import { db, auth, signInAnonymously } from './firebase.js';
import { collection, query, where, getDocs, addDoc, updateDoc, doc } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import { state } from './store.js';

// SHA-256 해시 (브라우저 SubtleCrypto)
async function hashPassword(password) {
    const encoder = new TextEncoder();
    const data = encoder.encode(password);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

// 저장된 비밀번호가 이미 해싱된 형식인지 판별 (64 hex = SHA-256)
function isHashedPassword(pw) {
    return typeof pw === 'string' && /^[0-9a-f]{64}$/.test(pw);
}

// localStorage 안전 파싱
function getSavedAuth() {
    try {
        return JSON.parse(localStorage.getItem('churchAuthData'));
    } catch {
        localStorage.removeItem('churchAuthData');
        return null;
    }
}

// 공통 익명 인증 래퍼
async function authenticateAndQuery(callback) {
    try {
        if (!auth.currentUser) {
            await signInAnonymously(auth);
        }
        await callback();
    } catch (error) {
        console.error("Authentication Failed:", error);
        alert("인증 오류: " + error.message);
    }
}

// 로그인 수행: 이름으로 후보 그룹을 조회한 뒤 비밀번호는 클라이언트에서 대조.
// DB에 비밀번호가 해시로 저장됐든 평문(레거시)으로 저장됐든, 그리고 원문(rawPw)이
// 있든 없든(자동 로그인) 일관되게 매칭됨. 평문 저장은 로그인 후 해시로 업그레이드.
async function performLogin(name, hashedPw, saveOptions, rawPw) {
    const errorMsg = document.getElementById('error-msg');

    await authenticateAndQuery(async () => {
        const churchesRef = collection(db, "churches");

        try {
            // 이름으로만 조회(비밀번호 형식에 의존하지 않음). 동명 그룹이 여러 개여도 순회하며 대조
            const snapshot = await getDocs(query(churchesRef, where("name", "==", name)));

            let matchedDoc = null;
            let needsMigration = false;

            for (const d of snapshot.docs) {
                const stored = d.data().password;
                if (stored === hashedPw) {
                    // 이미 해시로 저장된 정상 케이스
                    matchedDoc = d;
                    needsMigration = false;
                    break;
                }
                // 해시로 저장된 값은 위에서만 대조(해시 문자열 자체를 비밀번호로 인정하거나 재해시하지 않도록)
                if (isHashedPassword(stored)) continue;
                if (rawPw && stored === rawPw) {
                    // 평문 저장 + 사용자가 입력한 원문 일치(수동 로그인)
                    matchedDoc = d;
                    needsMigration = true;
                    break;
                }
                // 원문이 없어도(자동 로그인) 저장값이 평문이면 해시해서 대조
                if (stored && (await hashPassword(stored)) === hashedPw) {
                    matchedDoc = d;
                    needsMigration = true;
                    break;
                }
            }

            if (!matchedDoc) {
                errorMsg.innerText = "그룹 정보가 올바르지 않습니다. (이름 또는 비밀번호 확인)";
                return;
            }

            // 레거시 평문 비밀번호를 해시로 업그레이드 (실패해도 로그인은 진행)
            if (needsMigration) {
                try {
                    await updateDoc(doc(db, "churches", matchedDoc.id), { password: hashedPw });
                } catch (migErr) {
                    console.warn("Password hash migration failed:", migErr);
                }
            }

            if (saveOptions) {
                const authData = {
                    name,
                    pw: hashedPw,
                    autoLogin: saveOptions.autoLogin,
                    remember: saveOptions.remember
                };
                localStorage.setItem('churchAuthData', JSON.stringify(authData));
            } else {
                localStorage.removeItem('churchAuthData');
            }

            window.enterService(matchedDoc.id, name, true);
        } catch (e) {
            console.error("Error:", e);
            errorMsg.innerText = "서버 연결 오류.";
        }
    });
}

// 그룹 등록 수행 (이름 중복 검사)
async function performRegister(name, hashedPw) {
    const errorMsg = document.getElementById('error-msg');

    await authenticateAndQuery(async () => {
        const churchesRef = collection(db, "churches");
        const nameQuery = query(churchesRef, where("name", "==", name));

        try {
            const querySnapshot = await getDocs(nameQuery);
            if (!querySnapshot.empty) {
                errorMsg.innerText = "이미 등록된 그룹 이름입니다. 다른 이름을 사용해주세요.";
            } else {
                const newDocRef = await addDoc(churchesRef, {
                    name: name,
                    password: hashedPw,
                    events: {}
                });
                alert("새로운 그룹이 생성되었습니다!");
                window.enterService(newDocRef.id, name, true);
            }
        } catch (e) {
            console.error("Error:", e);
            errorMsg.innerText = "서버 연결 오류.";
        }
    });
}

// 버튼 연타/중복 클릭으로 동일 요청(특히 그룹 등록)이 겹쳐 들어가는 것을 방지
let isAuthSubmitting = false;

function setAuthBusy(busy) {
    const actionBtn = document.getElementById('action-btn');
    const guestBtn = document.querySelector('.btn-text');
    if (actionBtn) actionBtn.disabled = busy;
    if (guestBtn) guestBtn.disabled = busy;
}

// '저장'으로 기억해 둔 자격(해시). 재방문 시 비밀번호 재입력 없이 로그인하기 위한 것.
// 평문은 저장하지 않으므로(보안) 저장된 해시로만 로그인함.
let savedCredential = null;

export async function handleAuthAction() {
    if (isAuthSubmitting) return;
    isAuthSubmitting = true;
    setAuthBusy(true);
    try {
        const name = document.getElementById('church-name').value.trim();
        const pw = document.getElementById('church-pw').value.trim();
        const errorMsg = document.getElementById('error-msg');

        const rememberCheck = document.getElementById('remember-check');
        const autoLoginCheck = document.getElementById('auto-login-check');

        if (!name) { errorMsg.innerText = "필수 정보를 입력해주세요."; return; }

        if (state.isRegisterMode) {
            if (!pw) { errorMsg.innerText = "필수 정보를 입력해주세요."; return; }
            const hashedPw = await hashPassword(pw);
            await performRegister(name, hashedPw);
        } else {
            // 비밀번호를 입력했으면 그 값으로, 비어 있으면 '저장'된 자격(해시)으로 로그인
            let hashedPw, rawPw;
            if (pw) {
                hashedPw = await hashPassword(pw);
                rawPw = pw; // 레거시(평문 저장) 그룹 폴백/해시 업그레이드용
            } else if (savedCredential && savedCredential.name === name && savedCredential.pw) {
                if (savedCredential.isHashed) {
                    hashedPw = savedCredential.pw;
                } else {
                    hashedPw = await hashPassword(savedCredential.pw);
                    rawPw = savedCredential.pw;
                }
            } else {
                errorMsg.innerText = "필수 정보를 입력해주세요.";
                return;
            }

            const saveOptions = (rememberCheck.checked || autoLoginCheck.checked)
                ? { autoLogin: autoLoginCheck.checked, remember: rememberCheck.checked }
                : null;
            await performLogin(name, hashedPw, saveOptions, rawPw);
        }
    } finally {
        isAuthSubmitting = false;
        setAuthBusy(false);
    }
}

// '로그인 없이 보기'는 특정 그룹을 조회하는 게 아니라, 그룹 데이터 없이
// 교회력(절기/공휴일)만 보여주는 미리보기 모드이므로 Firestore 조회가 필요 없음
export function handleGuestLogin() {
    window.enterGuestView();
}

export function logout() {
    const savedAuth = getSavedAuth();
    if (savedAuth) {
        if (savedAuth.remember) {
            // '저장'을 켠 경우: 자동 로그인만 해제하고 저장 정보는 유지
            savedAuth.autoLogin = false;
            localStorage.setItem('churchAuthData', JSON.stringify(savedAuth));
        } else {
            // '저장'을 켜지 않았으면 로그아웃 후 비밀번호 없이 다시 들어올 수 없도록 모두 삭제
            localStorage.removeItem('churchAuthData');
        }
    }
    location.reload();
}

export async function checkAutoLogin() {
    const savedAuth = getSavedAuth();
    if (!savedAuth) return;

    document.getElementById('church-name').value = savedAuth.name || "";

    // '저장'된 자격(해시)을 기억해두면, 재방문 시 비밀번호 재입력 없이 '입장하기'로 로그인 가능
    if (savedAuth.pw) {
        savedCredential = {
            name: savedAuth.name,
            pw: savedAuth.pw,
            isHashed: isHashedPassword(savedAuth.pw)
        };
    }

    if (savedAuth.remember) {
        document.getElementById('remember-check').checked = true;
    }

    if (savedAuth.autoLogin && savedAuth.pw) {
        document.getElementById('auto-login-check').checked = true;
        const saveOptions = { autoLogin: true, remember: !!savedAuth.remember };

        if (isHashedPassword(savedAuth.pw)) {
            // 이미 해시 형식: 그대로 사용
            performLogin(savedAuth.name, savedAuth.pw, saveOptions);
        } else {
            // 레거시 localStorage 평문: 해싱 후 로그인, 원문은 DB 폴백/업그레이드용으로 전달
            const hashedPw = await hashPassword(savedAuth.pw);
            performLogin(savedAuth.name, hashedPw, saveOptions, savedAuth.pw);
        }
    }
}

export function toggleMode() {
    state.isRegisterMode = !state.isRegisterMode;
    const title = document.getElementById('form-title');
    const subtitle = document.getElementById('form-subtitle');
    const btn = document.getElementById('action-btn');
    const toggleBtn = document.getElementById('toggle-btn');
    const errorMsg = document.getElementById('error-msg');

    const guestBtn = document.querySelector('.btn-text');
    if (guestBtn) guestBtn.style.display = state.isRegisterMode ? 'none' : 'block';

    document.querySelector('.checkbox-group').style.display = state.isRegisterMode ? 'none' : 'flex';

    const inviteBtn = document.querySelector('.btn-row .btn-outline');
    if(inviteBtn) inviteBtn.style.display = state.isRegisterMode ? 'none' : 'block';

    errorMsg.innerText = "";

    if (state.isRegisterMode) {
        title.innerText = "새 그룹 만들기";
        subtitle.innerText = "교회 이름과 비밀번호를 등록하세요";
        btn.innerText = "그룹 생성하고 입장";
        toggleBtn.innerText = "이미 그룹이 있으신가요? 입장하기";
    } else {
        title.innerText = "⛪ 쳐치 캘린더";
        subtitle.innerText = "교회력 확인 및 우리교회 일정 함께 만들기";
        btn.innerText = "입장하기";
        toggleBtn.innerText = "새 그룹 만들기";
    }
}

// clipboard API 미지원 환경에서도 동작하도록 폴백 포함
function copyInviteText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(() => {
            alert("초대 링크가 복사되었습니다.");
        }).catch(() => alert("복사에 실패했습니다. 링크를 직접 공유해주세요.\n" + text));
    } else {
        alert("복사를 지원하지 않는 환경입니다. 링크를 직접 공유해주세요.\n" + text);
    }
}

export function inviteUser() {
    const shareData = {
        text: '우리교회 일정 함께 만들어요\nhttps://csy870617.github.io/faiths/'
    };

    if (navigator.share) {
        navigator.share(shareData).catch((err) => {
            if (err.name !== 'AbortError') {
                copyInviteText(shareData.text);
            }
        });
    } else {
        copyInviteText(shareData.text);
    }
}
