// 📎 [file-open-link] 添付の open_url に前置する API の origin (添付ダウンロードハンドラと同じ判定)
function apiBaseForFiles() {
  return (window.location.origin.includes(':8090') || window.location.origin.includes('localhost:8090'))
    ? 'http://localhost:8000' : window.location.origin;
}
var _msgsLoadedAt = 0, _msgsDlTtl = 1800;   // 📎 メッセージ添付 open_url のトークン期限判定用
// 📎 PDF・画像はブラウザ内でそのまま表示できる。Word/Excel 等はサーバが保存扱いで返すのでラベルを分ける
function fileOpenLabel(mime) {
  var m = String(mime || '').toLowerCase();
  return (m === 'application/pdf' || m.indexOf('image/') === 0) ? '📄 開く' : '⬇ 取得';
}
// 🚨 2026-08-07: AI 系 fetch の失敗を、生徒に見せてよい文言へ変換する共通ヘルパ。
//   サーバは日次上限を 429 + detail "AI_BUDGET_<TIER>:<本文>" で返す。接頭辞は内部識別子なので
//   必ず剥がすこと (app.js 側は showQuotaExhaustedDialog が同じことをしている)。
function _mpAiErrorMessage(status, bodyText) {
  // 原文は console に残す。整形後だけだと 500 系の切り分け材料が消える。
  try { console.warn('[ai] raw error:', status, String(bodyText || '').slice(0, 300)); } catch (_) {}
  let detail = '';
  try { detail = String((JSON.parse(bodyText) || {}).detail || ''); } catch (_) { detail = ''; }
  if (status === 429 && detail.startsWith('AI_BUDGET_')) {
    return detail.replace(/^AI_BUDGET_[A-Z0-9_]+:/, '');
  }
  if (status === 429) return '混み合っています。少し時間をおいて、もう一度お試しください。';
  if (status === 401) return 'ログインの有効期限が切れています。ログインし直してください。';
  // 403 は「AIなし枠」だけでなく Origin 不許可・jailbreak 判定でも返る。プランのせいだと
  // 断定すると、解約されたと誤解させたうえ塾長も設定を疑って空振りする。detail で見分ける。
  if (status === 403 && detail.indexOf('塾生アプリ') >= 0) {
    return 'このアカウントは塾生アプリ専用のため、AI 機能は使えません。宿題・予定・出欠・授業動画はこれまでどおり使えます。';
  }
  // ★サーバが日本語で理由を返しているならそれを出す。捨てて「開き直して」と言うと、
  //   プランの制限 (押しても永久に直らない) を一時的な不具合と誤認させる。
  if (status === 403) {
    // ★日本語の detail だけを出す (英語の内部文字列 "Origin not allowed" 等は出さない)。
    //   ★さらに内部 enum の露出も落とす: サーバは「契約状態が無効です (status=past_due)」の
    //     ように内部値を括弧書きで足すことがある。生徒には意味が無いので削る。
    const _jp = /[ぁ-んァ-ン一-龥]/.test(String(detail || ''));
    if (_jp) {
      return String(detail)
        .replace(/^AI_BUDGET_[A-Z0-9_]+:/, '')
        .replace(/\s*\((?:status|code|reason)=[^)]*\)/g, '')
        .trim();
    }
    return 'この操作は許可されていません。画面を開き直してもう一度お試しください。';
  }
  return `うまくいきませんでした。少し時間をおいて、もう一度お試しください。(コード ${status})`;
}

// ==========================================================================
// Student Mypage - Gamified Learning Dashboard
// ==========================================================================

const KEYS = {
  STUDENTS: 'ai_juku_students',
  CURRENT: 'ai_juku_current_student',
  STATS: 'ai_juku_stats',
  MYPAGE: 'ai_juku_mypage',
};

// ==========================================================================
// 学習管理機能 (学習記録・カリキュラム・模試分析・弱点プリント) アクセス判定
// 新プラン体系 2026-05-06 (通塾生優遇方針):
//   - course='kokuritsu_nankan' (本クラス所属生徒) → 解放
//   - plan='premium' (¥19,800) / 'family' (¥39,800) / 'founder_special' (¥14,500 永年) → 解放
//   - plan='student_addon' (通塾生 ¥5,000・招待制限定) → 解放 (塾長指示 2026-05-06)
//   - plan='standard' (旧 ¥24,980・募集停止) のみ NG
// ==========================================================================
const _STUDY_MGMT_PLANS = ['premium', 'family', 'founder_special', 'student_addon'];
function _canUseStudyMgmt(student) {
  if (!student) return false;
  if (student.course === 'kokuritsu_nankan') return true;
  const plan = String(student.plan || '').toLowerCase();
  return _STUDY_MGMT_PLANS.indexOf(plan) >= 0;
}
// 塾長との双方向メッセージ・授業ファイル送受信は本クラス所属生徒のみ (有料プランは対象外)
function _canUseTeacherMessaging(student) {
  return !!(student && student.course === 'kokuritsu_nankan');
}

// Levels & XP progression
const LEVELS = [
  { lv: 1, name: '新米学習者', xp: 0 },
  { lv: 2, name: '初心者', xp: 100 },
  { lv: 3, name: '習慣ビギナー', xp: 250 },
  { lv: 4, name: '習慣化達人', xp: 500 },
  { lv: 5, name: '学習者', xp: 800 },
  { lv: 6, name: '上級学習者', xp: 1200 },
  { lv: 7, name: '見習い受験生', xp: 1700 },
  { lv: 8, name: '実力受験生', xp: 2300 },
  { lv: 9, name: '猛者', xp: 3000 },
  { lv: 10, name: '合格戦士', xp: 4000 },
  { lv: 11, name: '伝説の受験生', xp: 5500 },
  { lv: 12, name: 'レジェンド', xp: 7500 },
];

function getLevel(xp) {
  let current = LEVELS[0];
  let next = LEVELS[1];
  for (let i = 0; i < LEVELS.length; i++) {
    if (xp >= LEVELS[i].xp) { current = LEVELS[i]; next = LEVELS[i + 1] || current; }
  }
  return { current, next };
}

function getCurrentStudent() {
  const students = JSON.parse(localStorage.getItem(KEYS.STUDENTS) || '[]');
  let currentId = JSON.parse(localStorage.getItem(KEYS.CURRENT) || 'null');
  // 🔑 2026-06-14 [trust-identity] ai_juku_session_student (= サーバ署名トークンを
  //   /api/auth/me で検証した本人・氏名込み) を常に権威ソースにする。これがあれば戻り値は
  //   必ず本人 (氏名等は session で上書き) になり、表示ポインタずれによる別生徒の氏名表示
  //   (過去の別生徒名表示事故) を構造的に排除する。ハードリロードや非同期 /api/auth/me 解決を
  //   待たずに開いた瞬間から本人表示。書き戻しは初回のみ (定常は read-only)。
  try {
    const sess = JSON.parse(localStorage.getItem('ai_juku_session_student') || 'null');
    if (sess && sess.id != null) {
      const idx = students.findIndex(s => s && s.id === sess.id);
      if (currentId !== sess.id || idx < 0) {
        if (idx >= 0) students[idx] = { ...students[idx], ...sess };
        else students.push(sess);
        localStorage.setItem(KEYS.STUDENTS, JSON.stringify(students));
        localStorage.setItem(KEYS.CURRENT, JSON.stringify(sess.id));
      }
      // 戻り値は write 有無に関わらず常に「本人」を返す (氏名/学年/志望校は session を優先)。
      const base = students.find(s => s && s.id === sess.id) || {};
      return { ...base, ...sess };
    }
  } catch (e) {}
  return students.find(s => s.id === currentId) || students[0] || { name: 'ゲスト', grade: '未設定', goal: '未設定' };
}

// 家族プランで兄弟が同端末を使うとマイページデータが混線していたため、
// 生徒IDでキーをスコープする（旧 KEYS.MYPAGE 単一キーからの移行）。
function mypageKeyForCurrentStudent() {
  const s = getCurrentStudent();
  const sid = s && s.id != null ? String(s.id) : 'guest';
  return `${KEYS.MYPAGE}__${sid}`;
}

// 日付を JST (Asia/Tokyo) 基準の 'YYYY-MM-DD' で返す。UTC の toISOString だと
// 日本の深夜学習が前日扱いになりストリークが誤って切れる問題を防ぐ。
function todayKeyJST() {
  const jst = new Date(Date.now() + 9 * 3600 * 1000);
  return jst.toISOString().slice(0, 10);
}

// 🔰 2026-06-11 塾長指示 (低学力層オンボーディング改修): 旧コードは新規生徒に
// 架空の進捗 (xp680/streak7/今日45分/週次グラフ) を seed していた。何もしていないのに
// 「7日連続学習・Lv.4」が出る嘘は信頼を壊すため廃止し、正直に 0 から開始する。
// streak/XP は「コーチの今日の一手」の ✅達成 で実際に増える本物の値になった。
function _zeroMypageData() {
  return {
    xp: 0,
    streak: 0,
    streakHistory: [0, 0, 0, 0, 0, 0, 0],
    todayMinutes: 0,
    todayQuestions: 0,
    weeklyMinutes: [0, 0, 0, 0, 0, 0, 0],
    lastLogin: todayKeyJST(),
  };
}

function getMypageData() {
  const key = mypageKeyForCurrentStudent();
  const saved = JSON.parse(localStorage.getItem(key) || 'null');
  if (saved) {
    // 旧 seed の架空値が localStorage に保存済みの既存生徒を 1 回だけ 0 にリセット。
    // 署名 = streak7 + 今日45分 + 固定週次配列の完全一致。xp は旧クエスト機能 (2026-05-15 廃止)
    // が ±変更していた時期があるため署名に含めない (review 指摘: xp 条件があると当時の
    // クエスト操作者だけ偽 streak/グラフが残る)。streak/todayMinutes/weeklyMinutes に
    // 書き込む経路は seed 以外に存在しなかったことを git 履歴で確認済み → 誤爆しない。
    const _legacySeed = saved.streak === 7 && saved.todayMinutes === 45 &&
      Array.isArray(saved.weeklyMinutes) && saved.weeklyMinutes.join(',') === '60,45,80,30,90,75,45';
    if (_legacySeed) {
      const reset = _zeroMypageData();
      localStorage.setItem(key, JSON.stringify(reset));
      return reset;
    }
    return saved;
  }
  const data = _zeroMypageData();
  localStorage.setItem(key, JSON.stringify(data));
  return data;
}

// 🔰 初回訪問日の記録 (新規生徒判定用・比較セクションの「最下位通告」を初週は出さない)
function _firstSeenKey() { return 'aj-first-seen:' + mypageKeyForCurrentStudent(); }
function _markFirstSeen() {
  try { if (!localStorage.getItem(_firstSeenKey())) localStorage.setItem(_firstSeenKey(), todayKeyJST()); } catch (_) { /* noop */ }
}
function _isFreshStudent(days = 7) {
  try {
    const first = localStorage.getItem(_firstSeenKey());
    if (!first) return true;
    const diff = (new Date(todayKeyJST()) - new Date(first)) / 86400000;
    return diff < days;
  } catch (_) { return false; }
}

function saveMypageData(data) {
  localStorage.setItem(mypageKeyForCurrentStudent(), JSON.stringify(data));
}

// ==========================================================================
// Render
// ==========================================================================
function render() {
  const student = getCurrentStudent();
  _markFirstSeen(); // 🔰 新規生徒判定 (比較セクションの初週ゲート) 用に初回訪問日を記録
  const data = getMypageData();
  const { current, next } = getLevel(data.xp);
  const xpInLevel = data.xp - current.xp;
  const xpNeeded = next.xp - current.xp;
  const pct = Math.min(100, (xpInLevel / xpNeeded) * 100);

  // Header
  document.getElementById('userName').textContent = `${student.name}さん`;
  document.getElementById('userLevel').textContent = `Lv.${current.lv} ${current.name}`;
  document.getElementById('userAvatar').textContent = guessAvatar(student);

  // Streak
  document.getElementById('streakDays').textContent = data.streak;
  renderStreakBars(data.streakHistory);

  // XP
  document.getElementById('xpCurrent').textContent = xpInLevel;
  document.getElementById('xpNext').textContent = xpNeeded;
  document.getElementById('xpGap').textContent = xpNeeded - xpInLevel;
  document.getElementById('xpBar').style.width = `${pct}%`;

  // Quests: 塾長指示 2026-05-15 でクエスト機能廃止

  // Today stats
  // 学習管理機能 (kokuritsu_nankan / premium 以上) の生徒は CTA の refreshSlQuickCtaToday が
  // /api/study-logs/me から実データを書き込むので、ここでは demo を出さず "—" 表示にして
  // demo "45" が一瞬出る flicker を防ぐ。getCurrentStudent() は localStorage の旧データなので
  // AuthGuard.getStudent() (server から取得した最新セッション) を優先。
  const todayMinEl = document.getElementById('todayMinutes');
  if (todayMinEl) {
    const authStudent = (window.AuthGuard && window.AuthGuard.getStudent && window.AuthGuard.getStudent()) || null;
    if (authStudent && _canUseStudyMgmt(authStudent)) {
      todayMinEl.textContent = '—';
    } else {
      todayMinEl.textContent = data.todayMinutes;
    }
  }
  document.getElementById('todayQ').textContent = data.todayQuestions;
  // todayDone / todayXp は塾長指示 2026-05-15 でクエスト機能廃止に伴い削除済
  // AI 質問数を backend events から取得して上書き (端末跨ぎでも正確)
  _refreshAiQuestionsFromBackend();

  // Weekly chart
  renderWeeklyChart(data.weeklyMinutes);

  // 🏆 アチーブメントを実データで再判定 (2026-06-11: 静的 HTML の架空「獲得済み」を廃止)
  refreshAchievements(data);

  // 🔰 シンプルモード適用 (Phase 2)。✅達成→render() のたびに開放 tier を再評価。
  // AuthGuard の student 取得 (created_at) が初回ロードで遅れるケースに備え 1.5s 後にも 1 回再適用。
  applyUiLevel();
  if (!window._ajUiLevelRetried) {
    window._ajUiLevelRetried = true;
    setTimeout(applyUiLevel, 1500);
    setTimeout(applyUiLevel, 4000); // 低速回線で /api/auth/me が遅れるケースの取りこぼし防止
  }

  // Motivation
  rotateMotivation();
}

// ==========================================================================
// 🏆 アチーブメント (2026-06-11 塾長指示: 偽の「4/12 獲得」固定表示を実データ判定に置換)
//   - ルール判定できるもの (streak 系) は getMypageData() の実値から自動判定
//   - イベント由来 (初質問など) は _unlockAchievement(key) で生徒ごとに永続化
//   - 判定材料が無いものは locked のまま (嘘の点灯はしない)
// ==========================================================================
const _ACH_RULES = {
  streak3: (d) => (d.streak || 0) >= 3,
  streak7: (d) => (d.streak || 0) >= 7,
};
function _achStoreKey(k) { return 'aj-ach:' + k + ':' + mypageKeyForCurrentStudent(); }
function refreshAchievements(data) {
  try {
    const els = document.querySelectorAll('.achievement[data-ach]');
    if (!els.length) return;
    let unlocked = 0;
    els.forEach((el) => {
      const k = el.dataset.ach;
      let on = false;
      try { on = localStorage.getItem(_achStoreKey(k)) === '1'; } catch (_) { /* noop */ }
      const rule = _ACH_RULES[k];
      if (!on && rule && data && rule(data)) {
        on = true;
        // 一度獲得したバッジは streak が途切れても剥奪しない (アチーブメントの普遍ルール・review 指摘)
        try { localStorage.setItem(_achStoreKey(k), '1'); } catch (_) { /* noop */ }
      }
      el.classList.toggle('unlocked', on);
      el.classList.toggle('locked', !on);
      const icon = el.querySelector('.ach-icon');
      if (icon) icon.textContent = on ? (el.dataset.achIcon || '🏅') : '🔒';
      if (on) unlocked++;
    });
    const prog = document.getElementById('achProgress');
    // 0 個のときは「0/8 獲得」より HTML 初期文言「これから獲得しよう」の方が新規生徒に冷たくない
    if (prog && unlocked > 0) prog.textContent = unlocked + '/' + els.length + ' 獲得';
  } catch (_) { /* 表示系のみ・失敗しても他機能に影響させない */ }
}
function _unlockAchievement(k) {
  try {
    if (localStorage.getItem(_achStoreKey(k)) === '1') return;
    localStorage.setItem(_achStoreKey(k), '1');
    refreshAchievements(getMypageData());
  } catch (_) { /* noop */ }
}

// AI 質問数を /api/usage/me から取得して #todayQ を上書き
async function _refreshAiQuestionsFromBackend() {
  try {
    const token = (window.AuthGuard && window.AuthGuard.getToken && window.AuthGuard.getToken()) || localStorage.getItem('ai_juku_session_token');
    if (!token) return;
    const apiBase = (window.location.origin.includes(':8090') || window.location.origin.includes('localhost:8090'))
      ? 'http://localhost:8000' : window.location.origin;
    const res = await fetch(apiBase + '/api/usage/me', { headers: { 'Authorization': 'Bearer ' + token } });
    if (!res.ok) return;
    const data = await res.json();
    const aiq = data.ai_questions || {};
    const todayEl = document.getElementById('todayQ');
    if (todayEl && typeof aiq.today === 'number') todayEl.textContent = aiq.today;
    // 🏆 初質問アチーブメント: 実際に AI へ質問した実績がある生徒のみ点灯 (2026-06-11)
    if ((Number(aiq.today) || 0) > 0 || (Number(aiq.total) || 0) > 0) _unlockAchievement('first_question');
  } catch (e) { console.warn('[AI質問数] backend 同期失敗:', e); }
}

function guessAvatar(student) {
  const name = student.name || '';
  if (name.includes('花子') || name.includes('美') || name.includes('結') || name.includes('あゆみ')) return '👧';
  if (student.grade?.includes('中学')) return '🧒';
  return '👦';
}

function renderStreakBars(history) {
  const container = document.getElementById('streakChart');
  container.innerHTML = '';
  // Show last 14 days（古い保存データに streakHistory が無い場合の安全策）
  const days = Array.isArray(history) ? history.slice(-14) : [];
  while (days.length < 14) days.unshift(0);
  days.forEach((d, i) => {
    const bar = document.createElement('div');
    bar.className = 'streak-bar' + (d ? '' : ' empty');
    bar.style.height = d ? `${30 + Math.random() * 20}px` : '10px';
    container.appendChild(bar);
  });
}

// renderQuests / toggleQuest は塾長指示 2026-05-15 でクエスト機能廃止に伴い削除

function celebrate() {
  const celebration = document.createElement('div');
  celebration.textContent = '✨';
  celebration.style.cssText = `
    position: fixed; top: 50%; left: 50%;
    font-size: 5rem; z-index: 999;
    pointer-events: none;
    animation: pop 0.8s ease-out forwards;
  `;
  document.body.appendChild(celebration);
  setTimeout(() => celebration.remove(), 800);

  if (!document.getElementById('popKeyframes')) {
    const style = document.createElement('style');
    style.id = 'popKeyframes';
    style.textContent = `@keyframes pop {
      0% { transform: translate(-50%, -50%) scale(0); opacity: 0; }
      50% { transform: translate(-50%, -50%) scale(1.5); opacity: 1; }
      100% { transform: translate(-50%, -100%) scale(1); opacity: 0; }
    }`;
    document.head.appendChild(style);
  }
}

let weeklyChart = null;
function renderWeeklyChart(minutes) {
  const ctx = document.getElementById('weeklyChart');
  if (weeklyChart) weeklyChart.destroy();
  Chart.defaults.color = '#9ca3af';

  const labels = ['月', '火', '水', '木', '金', '土', '日'];
  // 古い保存データに weeklyMinutes が無い場合の安全策
  const safeMinutes = Array.isArray(minutes) && minutes.length === 7 ? minutes : [0, 0, 0, 0, 0, 0, 0];
  weeklyChart = new Chart(ctx, {
    type: 'bar',
    data: {
      labels,
      datasets: [{
        label: '学習時間 (分)',
        data: safeMinutes,
        backgroundColor: safeMinutes.map((m, i) => {
          const today = new Date().getDay();
          const dayIdx = today === 0 ? 6 : today - 1;
          return i === dayIdx ? 'rgba(236, 72, 153, 0.8)' : 'rgba(99, 102, 241, 0.5)';
        }),
        borderRadius: 8,
      }]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: { y: { beginAtZero: true, grid: { color: 'rgba(255,255,255,0.05)' } } }
    }
  });
}

const MOTIVATIONS = [
  { q: '千里の道も一歩から。今日もあなたは確実に成長しています。', a: 'AIコーチ' },
  { q: '今日の1時間は、未来の1年分の差になります。', a: 'AIコーチ' },
  { q: '昨日の自分と比べて、今日はできなかったことが1つできるようになっていますか？', a: 'AIコーチ' },
  { q: '合格は才能ではなく、習慣です。その習慣を今、作っています。', a: 'AIコーチ' },
  { q: 'AIに質問するのは「逃げ」ではなく「成長の近道」です。', a: 'AIコーチ' },
  { q: 'あなたが今日やらなかったことを、ライバルはやっているかもしれません。', a: 'AIコーチ' },
  { q: '完璧を目指さない。ただ昨日より1%前進することを目指そう。', a: 'AIコーチ' },
];

function rotateMotivation() {
  const m = MOTIVATIONS[Math.floor(Math.random() * MOTIVATIONS.length)];
  document.getElementById('motivationText').textContent = `"${m.q}"`;
  document.querySelector('.motivation-author').textContent = m.a;
}

function escapeHtml(s) {
  if (s == null) return '';
  return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

// ==========================================================================
// Activity Tracking (for alert system)
// ==========================================================================
function logActivity(type) {
  // 🧒 塾長プレビュー (2026-06-04): プレビュー閲覧を生徒の活動ログに記録しない
  if (typeof window.ajPreviewMode === 'function' && window.ajPreviewMode()) return;
  const student = getCurrentStudent();
  if (!student.id) return;
  const BACKEND = window.location.hostname === 'localhost' && window.location.port === '8090'
    ? 'http://localhost:8000' : window.location.origin;
  // 🛡️ IDOR fix 2026-06-23: activity/log が token 必須化されたため Bearer 送出(backend が token 由来 id を採用)
  const _alToken = (window.AuthGuard && window.AuthGuard.getToken && window.AuthGuard.getToken()) || localStorage.getItem('ai_juku_session_token') || '';
  const _alHeaders = { 'Content-Type': 'application/json' };
  if (_alToken) _alHeaders['Authorization'] = 'Bearer ' + _alToken;
  fetch(`${BACKEND}/api/activity/log`, {
    method: 'POST',
    headers: _alHeaders,
    body: JSON.stringify({ student_id: student.id, type, timestamp: new Date().toISOString() }),
  }).catch(() => {});
}

// ==========================================================================
// 10日間トライアル体験導線 (Trial Onboarding) は塾長指示 2026-05-15 で削除
// (本契約生徒の mypage に体験プログラムを表示する意味がないため)
// ==========================================================================
// (Trial Onboarding 関連の全関数を削除: getTrialState / saveTrialState /
//  getTrialDayNumber / renderTrialOnboarding / bindTrialOnboarding / TRIAL_DAYS / TRIAL_KEY)
// 本契約生徒の mypage には体験プログラムを表示しないため不要

document.addEventListener('DOMContentLoaded', () => {
  // 🛡️ 2026-05-13 塾長指示「学習管理が絶対に消えない」: MutationObserver で能動的に防御
  // 万一どこかのコードが section.style.display='none' に setしても自動で復元する。
  // ブラウザ拡張・Service Worker・第三者 JS・将来追加コードの暴走でも消えない設計。
  try {
    _installNeverHideGuard([
      '.study-log-section',
      '.study-log-quick-cta',
      '.study-plan-section',
      '.curriculum-section',
      '.exam-section',
    ]);
  } catch (e) { console.error('never-hide guard install failed:', e); }

  // 各初期化を独立に try/catch して、1つの失敗で以降の初期化が連鎖停止しないようにする
  try { render(); } catch (e) { console.error('render failed:', e); }
  try { logActivity('mypage_view'); } catch (e) { console.error('logActivity failed:', e); }
  try { initStudyLog(); } catch (e) { console.error('initStudyLog failed:', e); }
  try { initStudyLogQuickCta(); } catch (e) { console.error('initStudyLogQuickCta failed:', e); }
  try { initExamResults(); } catch (e) { console.error('initExamResults failed:', e); }
  try { initCurriculum(); } catch (e) { console.error('initCurriculum failed:', e); }
  try { initStudyPlan(); } catch (e) { console.error('initStudyPlan failed:', e); }
  try { initMessages(); } catch (e) { console.error('initMessages failed:', e); }
  try { initReferralSection(); } catch (e) { console.error('initReferralSection failed:', e); }
  // Custom GPT 案内 block は塾長指示 2026-07-22 で削除 (生徒が使っていない)
  try { initHomeworkSection(); } catch (e) { console.error('initHomeworkSection failed:', e); }
  try { initGrammarDrillSection(); } catch (e) { console.error('initGrammarDrillSection failed:', e); }
  try { initComparisonSection(); } catch (e) { console.error('initComparisonSection failed:', e); }
});

function _escapeHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 🛡️ 「絶対に消えない」能動的防御: MutationObserver で display:none を阻止
// 教育アプリの可用性として、学習管理セクションが消えた状態をユーザーに見せない
function _installNeverHideGuard(selectors) {
  if (!('MutationObserver' in window)) return;
  const targets = [];
  selectors.forEach(sel => {
    document.querySelectorAll(sel).forEach(el => targets.push({ el, sel }));
  });
  if (targets.length === 0) return;
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type !== 'attributes' || m.attributeName !== 'style') continue;
      const el = m.target;
      // display:none / visibility:hidden / opacity:0 を検出 → 復元
      const cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') {
        const sel = targets.find(t => t.el === el)?.sel || el.className;
        console.warn(`[never-hide-guard] 学習管理 ${sel} が hide されました → 自動復元`);
        el.style.display = '';
        el.style.visibility = '';
        // 監視用 event 記録 (デバッグ + 塾長の CEO ダッシュで可視化可能)
        try {
          if (window.AuthGuard?.getToken && navigator.sendBeacon) {
            const ev = JSON.stringify({
              event: 'study_mgmt_hide_blocked',
              selector: sel,
              ts: Date.now(),
              ua: navigator.userAgent.slice(0, 200),
            });
            navigator.sendBeacon('/api/events/client', ev);
          }
        } catch (_) {}
      }
    }
  });
  targets.forEach(({ el }) => {
    observer.observe(el, { attributes: true, attributeFilter: ['style', 'class'] });
  });
  console.info(`[never-hide-guard] ${targets.length} 学習管理セクションを能動監視中 (display:none 自動復元)`);
}

// ==========================================================================
// 🎁 紹介ループ UI
// ==========================================================================
async function initReferralSection() {
  const linkInput = document.getElementById('referralLinkInput');
  const copyBtn = document.getElementById('copyReferralBtn');
  const invitedEl = document.getElementById('referralInvited');
  const paidEl = document.getElementById('referralPaid');
  const rewardEl = document.getElementById('referralReward');
  if (!linkInput) return;

  const apiBase = window.location.hostname === 'localhost' && window.location.port === '8090'
    ? 'http://localhost:8000' : window.location.origin;
  const token = (window.AuthGuard && window.AuthGuard.getToken()) || localStorage.getItem('ai_juku_session_token');
  if (!token) { linkInput.value = 'ログイン後に表示されます'; return; }

  try {
    const res = await fetch(`${apiBase}/api/referral/my-link`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) {
      linkInput.value = '取得に失敗しました';
      return;
    }
    const data = await res.json();
    linkInput.value = data.link || '';
    if (invitedEl) invitedEl.textContent = data.invited || 0;
    if (paidEl) paidEl.textContent = data.paid || 0;
    if (rewardEl) rewardEl.textContent = '¥' + (data.reward_yen || 0).toLocaleString();
  } catch (e) {
    console.error('referral fetch failed:', e);
    linkInput.value = '取得エラー';
  }

  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      const url = linkInput.value;
      if (!url || url.startsWith('取得') || url.startsWith('ログイン')) return;
      try {
        await navigator.clipboard.writeText(url);
        const orig = copyBtn.textContent;
        copyBtn.textContent = '✅ コピー完了';
        copyBtn.style.background = 'linear-gradient(135deg, #22c55e, #16a34a)';
        setTimeout(() => {
          copyBtn.textContent = orig;
          copyBtn.style.background = 'linear-gradient(135deg, #6366f1, #8b5cf6)';
        }, 2000);
      } catch (e) {
        linkInput.select();
        document.execCommand('copy');
      }
    });
  }

  // 🚀 SNS シェアボタン (review 指摘の友達紹介シェア摩擦を下げる)
  // user の plan により share text を出し分ける
  const student = (window.AuthGuard && window.AuthGuard.getStudent && window.AuthGuard.getStudent()) || null;
  const isStudentAddon = student && student.plan === 'student_addon';

  function _shareText() {
    const url = linkInput.value;
    if (!url || url.startsWith('取得') || url.startsWith('ログイン')) return null;
    if (isStudentAddon) {
      return {
        url,
        text: '塾の友達に教えたい📣 AIコーチング — 入塾金¥10,000免除キャンペーン中！\n24時間 AI 質問対応・東大/京大レベルの問題AI自動生成。\n紹介で僕も¥3,000 OFF (Stripe 自動適用)',
      };
    }
    return {
      url,
      text: 'AIコーチング — 友達紹介で入塾金¥10,000免除！\n24時間 AI 質問対応・個別カリキュラム自動設計。\n\n👇 紹介URLから登録するとお得',
    };
  }
  const wireShare = (id, builder) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.addEventListener('click', () => {
      const s = _shareText();
      if (!s) return;
      const target = builder(s);
      if (target) window.open(target, '_blank', 'noopener');
    });
  };
  wireShare('shareLineBtn', s => `https://line.me/R/msg/text/?${encodeURIComponent(s.text + '\n' + s.url)}`);
  wireShare('shareThreadsBtn', s => `https://www.threads.net/intent/post?text=${encodeURIComponent(s.text + '\n' + s.url)}`);
  wireShare('shareXBtn', s => `https://twitter.com/intent/tweet?text=${encodeURIComponent(s.text)}&url=${encodeURIComponent(s.url)}`);
  wireShare('shareEmailBtn', s => `mailto:?subject=${encodeURIComponent('AIコーチング 紹介URL')}&body=${encodeURIComponent(s.text + '\n\n' + s.url)}`);

  // 既存リアル塾生 (student_addon プラン) には専用の audience copy
  // FIX (review): localStorage key 修正 — 'ai_juku_user' は存在しない、AuthGuard.getStudent() を使用
  try {
    const copyEl = document.getElementById('referralAudienceCopy');
    if (copyEl && isStudentAddon) {
      copyEl.innerHTML = '🏫 <strong>リアル塾の友達・クラスメイト</strong>に紹介すれば、あなたは <strong style="color:#a78bfa;">¥3,000 OFF</strong>、相手は <strong style="color:#ec4899;">入塾金 ¥10,000 免除</strong>。塾生プラン限定 永年¥5,000 で広めましょう。';
    }
  } catch (e) { /* noop */ }
}

// ==========================================================================
// 📚 学習記録 (Studyplus 代替・Phase 1)
// 国公立難関大学コース受講生のみ表示。他コースの場合は section 自動非表示。
// ==========================================================================
const SL_API_BASE = window.location.hostname === 'localhost' && window.location.port === '8090'
  ? 'http://localhost:8000' : window.location.origin;

let _slDailyChart = null;

// JST (Asia/Tokyo) 基準で YYYY-MM-DD を返す。Intl 経由でブラウザのローカル TZ に依存しない。
function _slJstDate(offsetDays = 0) {
  const d = new Date(Date.now() - offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(d);
}

function _slToken() {
  return (window.AuthGuard && window.AuthGuard.getToken()) || localStorage.getItem('ai_juku_session_token');
}

// 🔧 2026-05-14 塾長指示「[object Object] エラー修正」: FastAPI 422 validation の detail
// は配列形式で返ることがあり new Error(arr) が [object Object] 化する。整形 helper。
function _slFormatErrDetail(detail) {
  if (detail == null) return '';
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail)) {
    return detail.map(d => {
      if (typeof d === 'string') return d;
      if (d && typeof d === 'object') {
        const loc = Array.isArray(d.loc) ? d.loc.join('.') : (d.loc || '');
        const msg = d.msg || d.message || '';
        if (loc && msg) return `${loc}: ${msg}`;
        return msg || JSON.stringify(d);
      }
      return String(d);
    }).join('; ');
  }
  if (typeof detail === 'object') {
    return detail.msg || detail.message || JSON.stringify(detail);
  }
  return String(detail);
}


// ⏱ 2026-10-19 塾長「ギャップ分析を直して」「弱点プリントも直して」: AI のカリキュラム生成・ギャップ分析・弱点プリントは、
//   Gemini が途中で切れたらサーバが Sonnet でやり直す。既定の 30 秒で打ち切ると、サーバは答えを作れているのに
//   画面が「タイムアウト」になる (画面には「15-40秒」「15-30秒」と出していた)。
//   ★Vercel の中継 (/api/:path* の rewrite) は最初の 1 バイトを 120 秒しか待たない (全プラン・変えられない) ので、
//   この 4 か所は Railway に直接送る (longApi: true → SL_LONG_API_BASE。english-exam.js のカリキュラム生成と同じ・
//   CORS は trillion-ai-juku.com / www とも許可済み)。
//   ★Railway の入口も「5 分データが流れない要求は切る」(公式 Specs & Limits)。待ち時間は、サーバの 1 回分より長く・
//   Railway の 300 秒より短くする (先に日本語のタイムアウトを出す): ギャップ分析 = Gemini 75 秒 (打ち切り) + Sonnet 180 秒 /
//   弱点プリント = 60 + 210 / カリキュラム生成 = 100 + 180 (どれも 280 秒以下) → 画面は 285 秒。
const SL_GAP_ANALYZE_TIMEOUT_MS = 285000;
const SL_CURRICULUM_AI_TIMEOUT_MS = 285000;
const SL_WORKSHEET_AI_TIMEOUT_MS = 285000;
const SL_LONG_API_BASE = window.location.hostname === 'localhost' && window.location.port === '8090'
  ? 'http://localhost:8000' : 'https://ai-juku-api-production.up.railway.app';
// 🛰 Railway 直に届くかを、長い呼び出しの前に 1 回だけ確かめる (GET /api/health・ヘッダなし = preflight なし・5 秒)。
//   届かない (失敗・5 秒で返らない・ok でない) ならこのページの間は Vercel 経由 (120 秒まで) で送る。
//   重い POST そのものを途中で打ち切って別の経路でやり直すことはしない (サーバが作り始めていると二重に課金)。
const SL_LONG_API_PROBE_MS = 5000;
let _slLongBaseProbe = null;
function _slPickLongBase() {
  if (SL_LONG_API_BASE === SL_API_BASE) return Promise.resolve(SL_API_BASE);
  if (!_slLongBaseProbe) {
    _slLongBaseProbe = (async function () {
      const c = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      const t = c ? setTimeout(function () { c.abort(); }, SL_LONG_API_PROBE_MS) : null;
      try {
        const r = await fetch(SL_LONG_API_BASE + '/api/health', Object.assign({ cache: 'no-store' }, c ? { signal: c.signal } : {}));
        return (r && r.ok) ? SL_LONG_API_BASE : SL_API_BASE;
      } catch (e) {
        return SL_API_BASE;
      } finally {
        if (t) clearTimeout(t);
      }
    })();
  }
  return _slLongBaseProbe;
}
async function slApiFetch(path, options = {}) {
  // 🧒 塾長プレビュー (2026-06-04): ?preview_mode= 中は実 API を一切叩かない (no-op)。
  //   実生徒データを表示せず、session token も触らない (401→clearSession による session 破壊を防止)。
  //   既存の throw 失敗パスに合流し、各 widget の try/catch が空表示で耐える。
  if (typeof window.ajPreviewMode === 'function' && window.ajPreviewMode()) {
    const e = new Error('プレビュー表示中のためデータは取得しません'); e.status = 0; e.preview = true; throw e;
  }
  const token = _slToken();
  const headers = Object.assign({'Content-Type': 'application/json'}, options.headers || {});
  if (token) headers['Authorization'] = 'Bearer ' + token;
  // ⏱ 2026-09-09: 応答が返らないと各セクションが「⏳ 読み込み中…」のまま固まっていた (AbortController 0 件)。
  //   既定 30 秒で打ち切り、呼び出し側の catch に「タイムアウト」として落とす。AI 生成など長い呼び出しは
  //   options.timeoutMs で個別に延ばす (0 で無効)。
  const timeoutMs = (options.timeoutMs != null) ? Number(options.timeoutMs) : 30000;
  const ctrl = (timeoutMs > 0 && typeof AbortController !== 'undefined' && !options.signal) ? new AbortController() : null;
  const timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs) : null;
  // 🛰 2026-10-19: options.longApi = Vercel の 120 秒の中継を通さず Railway に直接送る (長い AI 生成だけ・届くかは先に確かめる)。
  const base = options.longApi ? await _slPickLongBase() : SL_API_BASE;
  const fetchOpts = Object.assign({}, options, { headers }, ctrl ? { signal: ctrl.signal } : {});
  delete fetchOpts.timeoutMs; delete fetchOpts.longApi;
  const t0 = Date.now();
  let res;
  try {
    try {
      res = await fetch(base + path, fetchOpts);
    } catch (e1) {
      // 🛟 Railway 直がすぐ失敗した (DNS・TLS・CORS など 10 秒以内の TypeError = 送る前の失敗) ときだけ、Vercel 経由で 1 回
      //   やり直す (そちらは 120 秒まで)。10 秒より後の失敗とタイムアウトはサーバが作り始めている恐れがあるのでやり直さない
      //   (二重に作って二重に課金しない)。★詰まって返ってこない形 (2026-05-21 の「永久 pending」) は、このやり直しでは救えない
      //   → 送る前の _slPickLongBase (5 秒の到達確認) で「その時点で届かない」形だけ避ける。確認の結果はページの間覚えるので、
      //   確認が通った後に Railway 直が詰まる形は救えず 285 秒でタイムアウトになる (Vercel に回すと二重に作るので回さない・許容)。
      if (base !== SL_API_BASE && !(ctrl && ctrl.signal.aborted) && (Date.now() - t0) < 10000) {
        res = await fetch(SL_API_BASE + path, fetchOpts);
      } else {
        throw e1;
      }
    }
  } catch (e) {
    if (ctrl && ctrl.signal.aborted) {
      const te = new Error('サーバの応答がありません（タイムアウト）。時間をおいて再読み込みしてください');
      te.status = 0; te.timeout = true; throw te;
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!res.ok) {
    let detailRaw = '';
    try { const j = await res.json(); detailRaw = j.detail; } catch {}
    if (res.status === 401 && window.AuthGuard) {
      // session expired
      try { window.AuthGuard.clearSession && window.AuthGuard.clearSession(); } catch {}
    }
    const msg = _slFormatErrDetail(detailRaw) || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.detail = detailRaw;
    throw err;
  }
  return res.json();
}

// 📌 要対応チップ (2026-09-09 生徒画面レビュー反映): 宿題 / 塾長からのメッセージ / 復習カードは画面のずっと下に
//   あって気づけなかった。未提出・未読・期限到来があるときだけ、コーチカード直下 (#cnmTodo) にチップを並べる。
//   各ローダーが AJ_TODO.set(key, item|null) を呼ぶだけ。item = { label, target(=セクション id) | href, order, urgent }。
window.AJ_TODO = (function () {
  const items = {};
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]); }); }
  function render() {
    const box = document.getElementById('cnmTodo');
    if (!box) return;
    const list = Object.keys(items).map(function (k) { return items[k]; }).filter(Boolean)
      .sort(function (a, b) { return (a.order || 9) - (b.order || 9); });
    if (list.length === 0) { box.style.display = 'none'; box.innerHTML = ''; return; }
    box.innerHTML = '<span style="font-size:0.72rem; font-weight:800; color:#fde68a; margin-right:0.2rem;">📌 要対応</span>' + list.map(function (it) {
      const href = it.href ? esc(it.href) : ('#' + esc(it.target || ''));
      const bg = it.urgent ? 'rgba(239,68,68,0.25)' : 'rgba(255,255,255,0.12)';
      const bd = it.urgent ? 'rgba(239,68,68,0.6)' : 'rgba(255,255,255,0.25)';
      return '<a href="' + href + '" data-target="' + esc(it.target || '') + '" style="display:inline-flex; align-items:center; min-height:34px; padding:0.3rem 0.7rem; border-radius:999px; background:' + bg + '; border:1px solid ' + bd + '; color:#fff; font-size:0.78rem; font-weight:700; text-decoration:none;">' + esc(it.label) + '</a>';
    }).join('');
    box.style.display = 'flex';
    Array.prototype.forEach.call(box.querySelectorAll('a[data-target]'), function (a) {
      a.addEventListener('click', function (e) {
        const id = a.getAttribute('data-target');
        const t = id ? document.getElementById(id) : null;
        if (t) { e.preventDefault(); t.style.display = t.style.display === 'none' ? '' : t.style.display; t.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
      });
    });
  }
  return {
    set: function (key, item) { items[key] = item || null; try { render(); } catch (_) { /* noop */ } },
    render: render,
  };
})();

function initStudyLog() {
  // 🚨 2026-05-13 塾長指示「絶対に消えない」: section の display は **絶対に none にしない**。
  // - eligible: 元の HTML (chart/history/form) をそのまま表示
  // - ineligible: innerHTML を upgrade banner に置換
  // - auth pending: 元の HTML のまま表示 (空 chart は loadMyStudyLogs で埋まる)
  // - auth fail (10 retry 後も student 不明): 元の HTML のまま + 上部に notice 表示
  const section = document.querySelector('.study-log-section');
  if (!section) return;
  // 絶対に display:none にしない (常に visible)
  section.style.display = '';

  // 元の HTML を保存 (eligible 状態で復元可能にする)
  if (!section._originalHTML) {
    section._originalHTML = section.innerHTML;
  }

  const renderUpgradeBanner = () => {
    section.innerHTML = `
      <div class="section-title"><h2>📚 学習記録 <span style="font-size:0.65em;background:linear-gradient(135deg,#fbbf24,#ec4899);-webkit-background-clip:text;-webkit-text-fill-color:transparent;font-weight:800;">プレミアム限定</span></h2></div>
      <div style="padding:1.2rem; background:rgba(251,191,36,0.06); border:1px dashed rgba(251,191,36,0.35); border-radius:12px; text-align:center;">
        <div style="font-size:2.5rem; margin-bottom:0.5rem;">🎯</div>
        <div style="color:#fbbf24; font-weight:700; font-size:1.05rem; margin-bottom:0.5rem;">プレミアム以上で利用可</div>
        <p style="color:#a1a1aa; font-size:0.88rem; margin:0.5rem 0 1rem 0;">毎日の学習時間・教材・科目を記録し、AI が学習進捗を分析。プレミアムプラン以上で利用可能です。</p>
        <button type="button" class="course-inquiry-btn" data-course="kokuritsu_nankan" data-source="study-log" style="display:inline-block; padding:0.85rem 1.5rem; background:linear-gradient(135deg,#fbbf24,#ec4899); color:#fff; border:0; border-radius:10px; font-weight:700; font-size:0.95rem; cursor:pointer; box-shadow:0 4px 12px rgba(236,72,153,0.3);">⭐ プレミアムにアップグレード</button>
        <div class="course-inquiry-msg" style="margin-top:0.7rem; font-size:0.82rem;"></div>
      </div>`;
    bindCourseInquiryButtons(section);
  };

  // auth pending → 元の HTML 表示・bind は skip (再試行で bind する)
  // auth fail → 元の HTML 表示 + 上部に notice
  const showAuthRetryNotice = () => {
    // 既存 HTML の上部に notice を挿入
    const notice = document.createElement('div');
    notice.id = 'studyLogAuthNotice';
    notice.style.cssText = 'padding:0.7rem 1rem; background:rgba(245,158,11,0.10); border:1px solid rgba(245,158,11,0.35); border-radius:10px; margin-bottom:1rem; font-size:0.85rem; color:#fbbf24; display:flex; align-items:center; gap:0.5rem; flex-wrap:wrap;';
    notice.innerHTML = `
      <span>⚠️ 認証情報の取得に時間がかかっています。表示が崩れている場合は再読込してください。</span>
      <button type="button" onclick="window.location.reload()" style="padding:0.35rem 0.8rem; background:rgba(245,158,11,0.2); border:1px solid rgba(245,158,11,0.5); border-radius:6px; color:#fbbf24; font-weight:700; cursor:pointer; font-size:0.8rem;">🔄 再読込</button>
    `;
    // section の先頭に挿入 (既に挿入済ならスキップ)
    if (!document.getElementById('studyLogAuthNotice')) {
      section.insertBefore(notice, section.firstChild);
    }
  };

  const bindStudyLogForm = () => {
    const dateInput = document.getElementById('slDate');
    if (dateInput) dateInput.value = _slJstDate(0);
    const btn = document.getElementById('slSubmitBtn');
    if (btn && !btn._slBound) {
      btn.addEventListener('click', submitStudyLog);
      btn._slBound = true;
    }
    const photoBtn = document.getElementById('slMaterialPhotoBtn');
    const photoInput = document.getElementById('slMaterialPhotoInput');
    if (photoBtn && !photoBtn._slBound) {
      photoBtn.addEventListener('click', () => photoInput && photoInput.click());
      photoBtn._slBound = true;
    }
    if (photoInput && !photoInput._slBound) {
      photoInput.addEventListener('change', handleMaterialPhoto);
      photoInput._slBound = true;
    }
  };

  const tryInit = (retries) => {
    const student = (window.AuthGuard && window.AuthGuard.getStudent && window.AuthGuard.getStudent()) || null;
    if (!student) {
      if (retries > 0) {
        setTimeout(() => tryInit(retries - 1), 200);
      } else {
        // 認証情報取得失敗: 元 HTML のまま + notice 表示 (絶対に hide しない)
        showAuthRetryNotice();
      }
      return;
    }
    // course フィールドが未取得 (auth refresh 待ち) の場合は polling 継続
    if (typeof student.course === 'undefined' && retries > 0) {
      setTimeout(() => tryInit(retries - 1), 200);
      return;
    }
    // 新プラン体系 2026-05-06: 国公立難関本クラス OR プレミアム以上で学習管理機能を解放
    const isTarget = _canUseStudyMgmt(student);
    if (!isTarget) {
      // 一般生徒には機能の存在告知 + 申込導線 (機会損失防止)
      renderUpgradeBanner();
      return;
    }
    // Eligible: 元の HTML がそのまま表示されているはず・form を bind して logs ロード
    bindStudyLogForm();
    loadMyStudyLogs();
  };
  tryInit(10);
}

// ==========================================================================
// 📝 学習記録 クイック CTA (上部配置・engagement 改善 2026-05-11)
// 入力フォームが下部 9 section 下に埋もれていた問題への対処。
// 国公立難関大学コース or プレミアム以上で表示・1-tap quick log + 詳細フォーム導線
// ==========================================================================
function initStudyLogQuickCta() {
  const section = document.querySelector('.study-log-quick-cta');
  if (!section) return;
  // 🚨 2026-05-13 塾長指示「絶対に消えない」: section の display は **絶対に none にしない**。
  // - eligible: 「今日の学習を記録しよう」+ 1-tap buttons
  // - ineligible: 「📚 学習記録 (プレミアム限定)」案内 + アップグレード導線
  // - auth pending: eligible の見た目で polling (button 押下は loadMyStudyLogs 内 auth check で弾く)
  // - auth fail: eligible の見た目でそのまま (再読込導線は study-log-section に表示)
  section.style.display = '';

  // 元の HTML を保存 (ineligible → eligible に変化した時の復元用)
  if (!section._originalHTML) {
    section._originalHTML = section.innerHTML;
  }

  // ineligible 用: 「プレミアム限定」アップグレード CTA に置換
  const renderUpgradeCta = () => {
    section.style.background = 'linear-gradient(135deg, rgba(251,191,36,0.12), rgba(236,72,153,0.10))';
    section.style.borderColor = 'rgba(251,191,36,0.4)';
    section.innerHTML = `
      <div style="display:flex; align-items:center; justify-content:space-between; gap:0.9rem; flex-wrap:wrap;">
        <div style="flex:1 1 220px; min-width:200px;">
          <div style="display:inline-block; padding:0.18rem 0.65rem; background: linear-gradient(135deg,#fbbf24,#ec4899); border-radius:999px; font-size:0.7rem; font-weight:800; color:#fff; margin-bottom:0.4rem; letter-spacing:0.02em;">⭐ プレミアム限定</div>
          <h3 style="margin:0 0 0.25rem 0; font-size:1.1rem; color:#fff; font-weight:800; line-height:1.35;">📚 学習記録で日々の頑張りを可視化</h3>
          <p style="margin:0; font-size:0.82rem; color:#fef3c7; line-height:1.5;">毎日の学習時間・教材を記録 → 30 日グラフと履歴で振り返り。プレミアム以上で開放。</p>
        </div>
        <div style="display:flex; gap:0.45rem; flex-wrap:wrap; align-items:center;">
          <button type="button" class="course-inquiry-btn" data-course="kokuritsu_nankan" data-source="study-log-quick" style="padding:0.6rem 1.1rem; background: linear-gradient(135deg,#fbbf24,#ec4899); border:0; border-radius:10px; color:#fff; font-weight:800; font-size:0.88rem; cursor:pointer; min-height:44px; box-shadow:0 4px 12px rgba(236,72,153,0.3);">⭐ アップグレード →</button>
        </div>
      </div>
      <div class="course-inquiry-msg" style="margin-top:0.55rem; font-size:0.82rem;"></div>
    `;
    bindCourseInquiryButtons(section);
  };

  const tryShow = (retries) => {
    const student = (window.AuthGuard && window.AuthGuard.getStudent && window.AuthGuard.getStudent()) || null;
    if (!student) {
      if (retries > 0) setTimeout(() => tryShow(retries - 1), 200);
      // 認証取得失敗時も section は visible のまま (元 HTML 表示・button は loadMyStudyLogs 等で弾かれる)
      return;
    }
    // course フィールドが auth refresh 待ちの場合は polling 継続
    if (typeof student.course === 'undefined' && retries > 0) {
      setTimeout(() => tryShow(retries - 1), 200);
      return;
    }
    // 学習管理機能と同じ判定 (kokuritsu_nankan / premium / family / founder_special / student_addon)
    if (!_canUseStudyMgmt(student)) {
      renderUpgradeCta();
      return;
    }

    // 今日の学習時間を表示 + #todayMinutes (上部 stats) も real data に上書き
    refreshSlQuickCtaToday();

    // 🚨 streak 途切れ banner: 3 日以上未記録の active 生徒に表示 (塾長指示 2026-05-19)
    _slStreakBannerCheck();
    _slBindStreakDismiss();

    // 「詳しく記録」 → study-log section へ smooth scroll + 分入力欄 focus
    const detailBtn = document.getElementById('slqcDetailBtn');
    if (detailBtn && !detailBtn._slBound) {
      detailBtn.addEventListener('click', () => {
        const target = document.querySelector('.study-log-section');
        if (!target) return;
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        // scroll 完了を待ってから minutes 欄に focus (UX: 開いてすぐ入力できる)
        setTimeout(() => {
          const min = document.getElementById('slMinutes');
          if (min && typeof min.focus === 'function') {
            try { min.focus({ preventScroll: true }); } catch (_) { min.focus(); }
          }
        }, 600);
        try { window.track && window.track('sl_quick_cta_detail_open'); } catch (_) {}
      });
      detailBtn._slBound = true;
    }

    // 1-tap quick log buttons
    section.querySelectorAll('.slqc-quick-btn').forEach(btn => {
      if (btn._slBound) return;
      btn.addEventListener('click', () => {
        const m = parseInt(btn.dataset.min, 10);
        if (!Number.isFinite(m) || m < 1) return;
        quickLogMinutes(m, btn);
      });
      btn._slBound = true;
    });
  };
  tryShow(10);
}

// 今日の学習時間を /api/study-logs/me から取得して CTA + 上部 #todayMinutes を更新
// 🛡️ retry button cleanup helper (2026-05-19 audit re-review): orphan setInterval 防止
// 任意 path から msgEl の retry timer を解除 (success cleanup / 連続失敗 path で必須)
function _slClearRetryTimer(msgEl) {
  if (!msgEl) return;
  if (msgEl._slRetryTimer) {
    clearInterval(msgEl._slRetryTimer);
    msgEl._slRetryTimer = null;
  }
  msgEl.onkeydown = null;
}

// 🛡️ retry button helper (2026-05-19): iPhone Safari でも「タップ可能」が伝わるよう
// underline + 背景色 + padding + border-radius で物理ボタン化。429/5xx は countdown 付き disable で連打防止。
// audit re-review fix:
//   - msgEl._slRetryTimer に保存 → 連続呼出で前回 clearInterval (orphan 防止)
//   - 内部 span#_slRetryInner の textContent だけ毎秒更新 (innerHTML 全書換 reflow 回避)
//   - keydown (Enter/Space) で click 発火 (accessibility)
function _slMakeRetryButton(msgEl, label, opts) {
  if (!msgEl) return;
  _slClearRetryTimer(msgEl);
  opts = opts || {};
  const countdown = Math.max(0, Number(opts.countdown || 0));
  const color = opts.color || '#fbbf24';
  const bg = opts.bg || 'rgba(251,191,36,0.15)';
  msgEl.style.color = color;
  msgEl.setAttribute('role', 'button');
  msgEl.setAttribute('tabindex', '0');
  // span 構造を 1 度だけ生成 (毎秒 reflow を避ける)
  msgEl.innerHTML = '<span id="_slRetryInner" style="display:inline-block; padding:6px 12px; background:' + bg + '; border-radius:6px; text-decoration:underline; cursor:pointer;"></span>';
  const inner = msgEl.querySelector('#_slRetryInner');
  if (!inner) return;
  const setText = (sec) => {
    inner.textContent = (sec > 0) ? (label + ' (' + sec + '秒)') : label;
  };
  const enable = () => {
    msgEl.style.pointerEvents = '';
    msgEl.style.opacity = '';
    setText(0);
    msgEl.onclick = () => {
      _slClearRetryTimer(msgEl);
      msgEl.textContent = '読込中...';
      window._slqcInflight = false;
      refreshSlQuickCtaToday();
    };
    msgEl.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (typeof msgEl.onclick === 'function') msgEl.onclick();
      }
    };
  };
  let remaining = countdown;
  if (remaining > 0) {
    msgEl.style.pointerEvents = 'none';
    msgEl.style.opacity = '0.7';
    msgEl.onclick = null;
    msgEl.onkeydown = null;
    setText(remaining);
    msgEl._slRetryTimer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        _slClearRetryTimer(msgEl);
        enable();
      } else {
        setText(remaining);
      }
    }, 1000);
  } else {
    enable();
  }
}

// 🚨 streak 途切れ warning banner check (塾長指示 2026-05-19): 「使ってるが記録ゼロ」85% 現象対応
// 表示条件: 3 日以上連続で記録なし AND 過去 14 日に 1 件以上の記録あり (= かつて記録した経験あり)
// 非表示条件: ①今日記録あり ②今日 dismiss 済 ③新規生徒 (記録 0 件)
// ポジティブ訴求 (「今日記録すると streak 再スタート」) で罪悪感誘導は避ける
async function _slStreakBannerCheck() {
  const banner = document.getElementById('slStreakWarning');
  const daysEl = document.getElementById('slStreakDays');
  if (!banner || !daysEl) return;
  try {
    // 今日 dismiss 済か (localStorage)
    const dismissKey = 'ai_juku_streak_warning_dismissed';
    const dismissedDate = (function() {
      try { return localStorage.getItem(dismissKey) || ''; } catch (_) { return ''; }
    })();
    const today = _slJstDate(0);
    if (dismissedDate === today) {
      banner.style.display = 'none';
      return;
    }
    // 過去 14 日の学習記録を取得
    const data = await slApiFetch('/api/study-logs/me?days=14&limit=200');
    const daily = (data && data.daily) || [];
    if (daily.length === 0) {
      // 新規生徒 (記録 0 件) → 表示しない
      banner.style.display = 'none';
      return;
    }
    // 日付別に min を合計 (JST date string)
    const dayMap = {};
    daily.forEach(function(d) {
      if (!d || !d.date) return;
      const k = String(d.date).slice(0, 10);
      dayMap[k] = (dayMap[k] || 0) + (d.minutes || 0);
    });
    // 過去 14 日で記録があった日が 1 つもないなら「実質新規」扱いで非表示
    const recordedDays = Object.keys(dayMap).filter(function(k) { return dayMap[k] > 0; });
    if (recordedDays.length === 0) {
      banner.style.display = 'none';
      return;
    }
    // 今日 (JST) を起点に連続未記録日数を計算
    let streakBroken = 0;
    for (let i = 0; i < 14; i++) {
      const d = _slJstDate(i);
      if ((dayMap[d] || 0) > 0) break;
      streakBroken += 1;
    }
    if (streakBroken >= 3) {
      daysEl.textContent = String(streakBroken);
      banner.style.display = 'block';
    } else {
      banner.style.display = 'none';
    }
  } catch (e) {
    // 失敗時は banner 表示せず (silent skip OK · 既存 CTA で代替可能)
    console.warn('[Streak] banner check failed:', e && e.message);
    banner.style.display = 'none';
  }
}

// 🚨 streak 途切れ banner dismiss button handler (今日中は閉じる)
function _slBindStreakDismiss() {
  const btn = document.getElementById('slStreakDismiss');
  const banner = document.getElementById('slStreakWarning');
  if (!btn || !banner || btn._slStreakBound) return;
  btn._slStreakBound = true;
  btn.addEventListener('click', function() {
    try {
      localStorage.setItem('ai_juku_streak_warning_dismissed', _slJstDate(0));
    } catch (_) {}
    banner.style.display = 'none';
  });
}

async function refreshSlQuickCtaToday() {
  // 🛡️ race condition guard (audit #7 / 2026-05-19): concurrent 呼出で
  // 「成功してるのに retry CTA 残留」を防ぐ。in-flight 中は即 return。
  if (window._slqcInflight) return;
  window._slqcInflight = true;
  const titleEl = document.getElementById('slqcTitle');
  const subEl = document.getElementById('slqcSub');
  const badgeEl = document.getElementById('slqcBadge');
  const todayStatEl = document.getElementById('todayMinutes');
  const msgEl = document.getElementById('slqcMessage');
  let todayMin = 0;
  // 🛡️ try/finally で inflight guard を保証 (regression audit #6 / 2026-05-19):
  // unhandled exception path でも _slqcInflight=false にして tab 切替後 stuck を防止
  try {
    try {
      // days=2 にして 0 件でも空配列が返る (days=0 は backend バリデーションで拒否)
      const data = await slApiFetch('/api/study-logs/me?days=2&limit=20');
      const today = _slJstDate(0);
      (data.daily || []).forEach(d => {
        if (d && String(d.date).slice(0, 10) === today) todayMin += (d.minutes || 0);
      });
    } catch (e) {
      console.warn('[StudyLog] today refresh failed:', e && e.message, 'status=', e && e.status);
      // 🛡️ silent fail 修正 (塾長指示 2026-05-19): API 失敗を生徒に可視化
      // audit #5 fix: status code 優先で判定 (regex on message は脆弱 / 403/429/500 取りこぼし防止)
      if (msgEl) {
        const status = (e && typeof e.status === 'number') ? e.status : 0;
        const errStr = (e && e.message) || '';
        const isAuth = (status === 401) || /401|unauthorized|expired/i.test(errStr);
        const isPerm = (status === 403);
        const isRate = (status === 429);
        const isServer = (status >= 500 && status < 600);
        // audit re-review: orphan timer 防止と a11y state clean
        _slClearRetryTimer(msgEl);
        msgEl.removeAttribute('role');
        msgEl.removeAttribute('tabindex');
        msgEl.style.pointerEvents = '';
        msgEl.style.opacity = '';
        if (isAuth) {
          msgEl.innerHTML = '⚠️ ログイン状態が切れたようです — <a href="login.html" style="display:inline-block; padding:6px 12px; background:rgba(125,211,252,0.15); border-radius:6px; color:#7dd3fc; text-decoration:underline;">再ログイン</a>';
          msgEl.style.color = '#fca5a5';
          msgEl.style.cursor = '';
          msgEl.onclick = null;
        } else if (isPerm) {
          msgEl.innerHTML = '⚠️ アクセス権がありません — <a href="mailto:info@trillion-ai-juku.com" style="display:inline-block; padding:6px 12px; background:rgba(252,165,165,0.15); border-radius:6px; color:#fca5a5; text-decoration:underline;">塾長にメール</a>';
          msgEl.style.color = '#fca5a5';
          msgEl.style.cursor = '';
          msgEl.onclick = null;
        } else if (isRate) {
          // 429: 30 秒 countdown 付き disable で連打防止 (UX 致命 #2 fix / サーバ保護も兼ねる)
          _slMakeRetryButton(msgEl, '⚠️ アクセスが集中しています — 待ってから再試行', { countdown: 30 });
        } else if (isServer) {
          // 5xx: 10 秒 countdown で過剰連打防止 (中学生でも分かる言葉に変換)
          _slMakeRetryButton(msgEl, '⚠️ いまサーバーで問題が発生しました — タップで再試行', { countdown: 10 });
        } else {
          _slMakeRetryButton(msgEl, '⚠️ 学習記録の読込に失敗 — タップで再試行', { countdown: 0 });
        }
      }
      return;
    }
    // 上部 stats #todayMinutes を実データで上書き (これまで demo の 45 が固定表示されていた)
    if (todayStatEl) todayStatEl.textContent = String(todayMin);
    // 🛡️ silent fail fix (2026-05-19): retry 成功時の状態 cleanup (前回エラー残留防止)
    if (msgEl) {
      // audit re-review: setInterval orphan 防止 (success path で必ず clearInterval)
      _slClearRetryTimer(msgEl);
      msgEl.onclick = null;
      msgEl.style.cursor = '';
      msgEl.style.color = '#a78bfa';
      msgEl.style.pointerEvents = '';
      msgEl.style.opacity = '';
      msgEl.removeAttribute('role');
      msgEl.removeAttribute('tabindex');
      // ⚠️ アイコン残留判定 — innerHTML/textContent 両方を check (link 含む 401 ケース対応)
      const txt = (msgEl.textContent || '');
      if (txt.includes('⚠️') || txt === '読込中...') {
        msgEl.innerHTML = '';
      }
    }
    if (todayMin > 0) {
      if (badgeEl) badgeEl.textContent = '⚡ 今日 進行中';
      if (titleEl) titleEl.textContent = `今日 ${todayMin} 分 学習中`;
      if (subEl) subEl.textContent = '追加で記録すれば塾長への報告も自動。1日の合計が積み上がります。';
    } else {
      if (badgeEl) badgeEl.textContent = '📝 今日の学習';
      if (titleEl) titleEl.textContent = '今日の学習を記録しよう';
      if (subEl) subEl.textContent = '塾長があなたの頑張りを見て、いいねやコメントを送ります。';
    }
  } finally {
    // 🛡️ inflight guard release (audit #7 + regression #6 / 2026-05-19):
    // 全 path (success / catch / unhandled exception) で必ず解除して stuck を防止
    window._slqcInflight = false;
  }
}

// 1-tap で minutes だけ送信。subject は直近の log から推定。
// 直近の記録が無い場合は誤った subject が混入しないよう、詳細フォームに誘導 (kokuritsu_nankan は複数科目)
async function quickLogMinutes(minutes, btn) {
  if (!minutes || minutes < 1) return;
  const msg = document.getElementById('slqcMessage');
  // audit re-review: retry button 中の orphan timer 防止 (msg を上書きする前に clearInterval)
  _slClearRetryTimer(msg);
  // 直近 14 日の最新 log から subject を推定。なければ「詳しく記録」に誘導 (UX review: 英語デフォは複数科目生徒で誤分類リスク)
  let subject = null;
  try {
    const recent = await slApiFetch('/api/study-logs/me?days=14&limit=10');
    const logs = recent && recent.logs ? recent.logs : [];
    if (logs.length > 0 && logs[0].subject) subject = logs[0].subject;
  } catch (e) {
    // recent fetch 失敗時はネットワークエラー扱いで一旦中断
    if (msg) { msg.textContent = '⚠️ ネットワークエラー。少し待って再試行してください'; msg.style.color = '#fca5a5'; }
    return;
  }
  if (!subject) {
    // 初回 (履歴なし) → 詳細フォームへ誘導して科目選択を促す
    if (msg) {
      msg.style.color = '#fbbf24';
      msg.innerHTML = '📚 まずは科目を選んで1件目を記録しよう → <a href="#" id="slqcGoDetail" style="color:#a78bfa; text-decoration:underline;">詳しい記録を開く</a>';
      const goDetail = document.getElementById('slqcGoDetail');
      if (goDetail) {
        goDetail.addEventListener('click', (ev) => {
          ev.preventDefault();
          const target = document.querySelector('.study-log-section');
          if (target) {
            target.scrollIntoView({ behavior: 'smooth', block: 'start' });
            setTimeout(() => {
              const minEl = document.getElementById('slMinutes');
              if (minEl) minEl.value = String(minutes);
              const subjEl = document.getElementById('slSubject');
              if (subjEl && typeof subjEl.focus === 'function') {
                try { subjEl.focus({ preventScroll: true }); } catch (_) { subjEl.focus(); }
              }
            }, 600);
          }
        }, { once: true });
      }
    }
    return;
  }
  // confirm でユーザに最終確認 (誤クリックで意図しない記録が残るのを防止)
  // iOS Safari 互換のため \n\n は使わず 1 行ずつシンプルに
  const ok = window.confirm(`今日「${subject}」を ${minutes} 分 記録しますか?\n(教材名・メモは「詳しく記録」から後で追加できます)`);
  if (!ok) return;

  if (msg) { msg.textContent = '保存中...'; msg.style.color = '#a78bfa'; }
  if (btn) btn.disabled = true;
  // 同時押し対策: 全 quick btn を一時 disable
  const allBtns = document.querySelectorAll('.slqc-quick-btn');
  allBtns.forEach(b => b.disabled = true);

  try {
    const resp = await slApiFetch('/api/study-logs', {
      method: 'POST',
      body: JSON.stringify({ subject, minutes }),
    });
    const newId = resp && resp.id;
    // ✅ 成功メッセージ + 取り消しリンク (誤タップ救済)
    if (msg) {
      msg.style.color = '#86efac';
      const baseText = `✅ ${subject} ${minutes}分 を記録しました`;
      if (newId) {
        msg.innerHTML = `${baseText} <a href="#" id="slqcUndo" data-id="${newId}" style="color:#fca5a5; text-decoration:underline; margin-left:0.5rem;">取り消す</a>`;
        const undoLink = document.getElementById('slqcUndo');
        if (undoLink) undoLink.addEventListener('click', (ev) => { ev.preventDefault(); undoQuickLog(newId); }, { once: true });
      } else {
        msg.textContent = baseText;
      }
    }
    try { window.track && window.track('sl_quick_log', { minutes, subject }); } catch (_) {}
    // CTA 上部表示・stats・詳細セクション全部 refresh
    await refreshSlQuickCtaToday();
    // streak banner 再計算 (今日記録したので消えるはず)
    _slStreakBannerCheck();
    if (typeof loadMyStudyLogs === 'function') {
      try { await loadMyStudyLogs(); } catch (_) {}
    }
  } catch (e) {
    const detail = (e && e.message) || '保存失敗';
    if (msg) { msg.textContent = '❌ ' + detail; msg.style.color = '#fca5a5'; }
  } finally {
    allBtns.forEach(b => b.disabled = false);
  }
}

// 誤タップ救済: クイックログ直後の取り消し
async function undoQuickLog(logId) {
  const msg = document.getElementById('slqcMessage');
  if (!logId) return;
  // audit re-review: retry button 中の orphan timer 防止
  _slClearRetryTimer(msg);
  if (msg) { msg.textContent = '取り消し中...'; msg.style.color = '#a78bfa'; }
  try {
    await slApiFetch('/api/study-logs/' + encodeURIComponent(logId), { method: 'DELETE' });
    if (msg) { msg.textContent = '🗑️ 取り消しました'; msg.style.color = '#a1a1aa'; }
    await refreshSlQuickCtaToday();
    // streak banner 再計算 (取り消しで今日 0 分に戻った場合の表示判定)
    _slStreakBannerCheck();
    if (typeof loadMyStudyLogs === 'function') {
      try { await loadMyStudyLogs(); } catch (_) {}
    }
  } catch (e) {
    if (msg) { msg.textContent = '❌ 取り消し失敗: ' + ((e && e.message) || ''); msg.style.color = '#fca5a5'; }
  }
}

// 教材写真を圧縮 → Claude Vision で教材名/科目を抽出して form に auto-fill
async function handleMaterialPhoto(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const photoBtn = document.getElementById('slMaterialPhotoBtn');
  const msg = document.getElementById('slMaterialPhotoMsg');
  const matInput = document.getElementById('slMaterial');
  const subjSel = document.getElementById('slSubject');
  if (msg) { msg.style.color = '#a78bfa'; msg.textContent = '🔍 AI が読み取り中... (5-15秒)'; }
  if (photoBtn) { photoBtn.disabled = true; photoBtn.textContent = '⏳'; }
  try {
    // 圧縮 (max 1024px, JPEG q0.8)
    const dataUrl = await _compressImage(file, 1024, 0.8);
    const base64 = dataUrl.split(',')[1];
    const mime = dataUrl.match(/data:(image\/[^;]+);/)[1];
    const token = (window.AuthGuard && window.AuthGuard.getToken()) || localStorage.getItem('ai_juku_session_token');
    const student = (window.AuthGuard && window.AuthGuard.getStudent && window.AuthGuard.getStudent()) || {};
    const sid = student.id || 'guest';
    const res = await fetch(SL_API_BASE + '/api/ai/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (token || '') },
      body: JSON.stringify({
        student_id: sid,
        model: 'claude-sonnet-4-6',
        max_tokens: 500,
        system: 'あなたは日本の中高生向け教材を画像から識別する専門家です。必ず純粋な JSON だけ返答します。',
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: '画像から教材を識別し、以下の JSON で返してください (フェンスや前置きなし):\n{\n  "title": "教材名 (例: ターゲット1900・青チャート数学IA・新数学スタンダード演習)",\n  "subject": "次のいずれか一致: 英語/数学/国語/現代文/古文/漢文/理科/物理/化学/生物/地学/社会/日本史/世界史/地理/倫理/政経/情報/小論文/面接対策/その他",\n  "confidence": "high|mid|low"\n}\n判別不能なら title:"" にしてください。' },
            { type: 'image', source: { type: 'base64', media_type: mime, data: base64 } }
          ]
        }],
      }),
    });
    if (!res.ok) {
      const errTxt = await res.text();
      // 🚨 2026-08-07: mypage.html は app.js を読まないので showQuotaExhaustedDialog が無い。
      //   429 の body をそのまま Error に載せると「HTTP 429: {"detail":"AI_BUDGET_PREMIUM:…」という
      //   内部文字列つきの生 JSON が文の途中で切れて生徒の画面に出る。
      throw new Error(_mpAiErrorMessage(res.status, errTxt));
    }
    const data = await res.json();
    const txt = (data.content || []).map(c => c.text || '').join('').trim();
    const jsonStr = txt.replace(/^```(?:json)?\s*|\s*```$/g, '');
    let parsed;
    try { parsed = JSON.parse(jsonStr); }
    catch { const m = jsonStr.match(/\{[\s\S]*\}/); if (m) parsed = JSON.parse(m[0]); else throw new Error('JSON 解析失敗'); }
    if (!parsed.title) {
      if (msg) { msg.style.color = '#fca5a5'; msg.textContent = '❌ 教材を識別できませんでした。手動で入力してください。'; }
      return;
    }
    if (matInput) matInput.value = parsed.title;
    let subjMsg = '';
    if (parsed.subject && subjSel) {
      const opts = Array.from(subjSel.options).map(o => o.value);
      if (opts.includes(parsed.subject)) {
        subjSel.value = parsed.subject;
        subjMsg = ` / 科目: ${parsed.subject}`;
      }
    }
    const conf = parsed.confidence || 'mid';
    const confLabel = { high: '✅ 高精度', mid: '👍 確からしい', low: '⚠️ 低精度・確認推奨' }[conf] || '';
    if (msg) { msg.style.color = '#86efac'; msg.textContent = `${confLabel} 教材名: ${parsed.title}${subjMsg}`; }
  } catch (err) {
    console.error('material photo failed:', err);
    if (msg) { msg.style.color = '#fca5a5'; msg.textContent = '❌ ' + (err.message || '読取失敗'); }
  } finally {
    if (photoBtn) { photoBtn.disabled = false; photoBtn.textContent = '📷'; }
    if (e.target) e.target.value = '';  // 同じファイル再選択を許可
  }
}

// PDF → Claude Vision 用 image parts 配列。pdf.js でページを canvas に描画 → JPEG 化
async function _pdfToImageParts(file, opts) {
  const { maxPages = 3, scale = 2.0, quality = 0.82, maxSide = 1400 } = opts || {};
  if (file.size > 10_000_000) {
    throw new Error(`ファイルサイズが大きすぎます (${(file.size / 1_000_000).toFixed(1)}MB)。10MB以下の PDF をご利用ください`);
  }
  if (typeof pdfjsLib === 'undefined') throw new Error('PDF ライブラリの読込に失敗しました (ページを再読込してください)');
  if (!pdfjsLib.GlobalWorkerOptions.workerSrc) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }
  const arrayBuffer = await file.arrayBuffer();
  let pdf;
  try {
    pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  } catch (err) {
    const m = (err && err.message) || '';
    if (/password|encrypt/i.test(m) || (err && err.name === 'PasswordException')) {
      throw new Error('PDF がパスワード保護されています。保護を解除してから再アップロードしてください');
    }
    if (/Invalid PDF|InvalidPDF/i.test(m)) {
      throw new Error('PDF が破損しているか、有効な PDF ではありません');
    }
    throw err;
  }
  const totalPages = Math.min(pdf.numPages, maxPages);
  const parts = [];
  for (let p = 1; p <= totalPages; p++) {
    const page = await pdf.getPage(p);
    let viewport = page.getViewport({ scale });
    // long edge を maxSide に合わせる (ペイロード抑制)
    const longSide = Math.max(viewport.width, viewport.height);
    if (longSide > maxSide) {
      const adjustedScale = scale * (maxSide / longSide);
      viewport = page.getViewport({ scale: adjustedScale });
    }
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    const base64 = dataUrl.split(',')[1];
    parts.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: base64 } });
  }
  if (!parts.length) throw new Error('PDF にページがありません');
  return parts;
}

// canvas で画像をリサイズ + JPEG 圧縮 (Resend / Anthropic 経由のペイロード上限対策)
function _compressImage(file, maxSide, quality) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('画像読込失敗'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('画像復号失敗'));
      img.onload = () => {
        const ratio = Math.min(1, maxSide / Math.max(img.width, img.height));
        const w = Math.round(img.width * ratio);
        const h = Math.round(img.height * ratio);
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function submitStudyLog() {
  const msg = document.getElementById('slMessage');
  const btn = document.getElementById('slSubmitBtn');
  if (!btn || btn.disabled) return;  // 二重送信防止
  if (msg) { msg.textContent = ''; msg.style.color = '#a1a1aa'; }

  const date = document.getElementById('slDate').value;
  const subject = document.getElementById('slSubject').value;
  const material = document.getElementById('slMaterial').value.trim();
  const minutes = parseInt(document.getElementById('slMinutes').value, 10);
  const pagesRaw = document.getElementById('slPages').value;
  const pages = pagesRaw ? parseInt(pagesRaw, 10) : null;
  const note = document.getElementById('slNote').value.trim();

  if (!subject) { if (msg) { msg.textContent = '科目を選択してください'; msg.style.color = '#fca5a5'; } return; }
  if (!minutes || minutes < 1 || minutes > 1440) { if (msg) { msg.textContent = '勉強時間は 1〜1440 分で入力してください'; msg.style.color = '#fca5a5'; } return; }

  const editingId = _slEditingId;
  btn.disabled = true;
  btn.textContent = '保存中...';
  try {
    if (editingId) {
      // ✏️ 修正モード: 渡した項目だけ更新 (教材/メモは空にした場合も空として送る)
      await slApiFetch('/api/study-logs/' + encodeURIComponent(editingId), {
        method: 'PATCH',
        body: JSON.stringify({
          studied_date: date || undefined,
          subject, material,
          minutes, pages: (pages == null ? undefined : pages), note,
        }),
      });
      if (msg) { msg.textContent = '✅ 記録を更新しました'; msg.style.color = '#86efac'; }
      cancelStudyLogEdit();
    } else {
      await slApiFetch('/api/study-logs', {
        method: 'POST',
        body: JSON.stringify({
          studied_date: date || undefined,
          subject, material: material || undefined,
          minutes, pages, note: note || undefined,
        }),
      });
      if (msg) { msg.textContent = '✅ 記録しました！'; msg.style.color = '#86efac'; }
      document.getElementById('slMaterial').value = '';
      document.getElementById('slMinutes').value = '';
      document.getElementById('slPages').value = '';
      document.getElementById('slNote').value = '';
    }
    await loadMyStudyLogs();
  } catch (e) {
    if (msg) { msg.textContent = '❌ ' + (e.message || '保存に失敗しました'); msg.style.color = '#fca5a5'; }
  } finally {
    btn.disabled = false;
    btn.textContent = _slEditingId ? '✏️ 更新を保存' : '📝 記録を保存';
  }
}

async function loadMyStudyLogs() {
  const list = document.getElementById('slLogList');
  const summary = document.getElementById('slSummary');
  // 🚨 2026-05-13: chart / list の skeleton を hide (loadMyStudyLogs が走ったら本物データへ遷移)
  const chartSkel = document.getElementById('slDailyChartSkeleton');
  if (chartSkel) chartSkel.style.display = 'none';
  const listSkel = document.getElementById('slLogListSkeleton');
  if (listSkel) listSkel.style.display = 'none';
  try {
    const data = await slApiFetch('/api/study-logs/me?days=30&limit=200');
    const logs = data.logs || [];
    const daily = data.daily || [];
    const totEl = document.getElementById('slTotalMin');
    const daEl = document.getElementById('slDaysActive');
    const lcEl = document.getElementById('slLogCount');
    if (totEl) totEl.textContent = (data.total_minutes || 0).toLocaleString();
    if (daEl) daEl.textContent = (data.days_active || 0);
    if (lcEl) lcEl.textContent = logs.length;
    // empty state: サマリーカードを「最初の1件を記録しよう」hint に置換
    if (summary) {
      if (logs.length === 0) {
        summary.style.gridTemplateColumns = '1fr';
        summary.innerHTML = `<div style="background:rgba(251,191,36,0.08); border:1px dashed rgba(251,191,36,0.3); border-radius:10px; padding:1rem; text-align:center;"><div style="color:#fbbf24; font-weight:700; font-size:0.95rem;">📝 まずは1件記録してみよう！</div><div style="font-size:0.78rem; color:#a1a1aa; margin-top:0.3rem;">毎日の積み重ねが志望校合格への最短ルート</div></div>`;
      } else {
        // re-render normal summary if previously empty
        if (!totEl) {
          summary.style.gridTemplateColumns = 'repeat(auto-fit, minmax(110px, 1fr))';
          summary.innerHTML = `
            <div style="background:rgba(99,102,241,0.1); border-radius:10px; padding:0.85rem; text-align:center;"><div style="font-size:0.72rem; color:#a1a1aa;">直近30日 合計</div><div style="font-size:1.4rem; font-weight:800; color:#c7d2fe;"><span id="slTotalMin">${(data.total_minutes || 0).toLocaleString()}</span>分</div></div>
            <div style="background:rgba(99,102,241,0.1); border-radius:10px; padding:0.85rem; text-align:center;"><div style="font-size:0.72rem; color:#a1a1aa;">学習日数</div><div style="font-size:1.4rem; font-weight:800; color:#c7d2fe;"><span id="slDaysActive">${data.days_active || 0}</span>日</div></div>
            <div style="background:rgba(99,102,241,0.1); border-radius:10px; padding:0.85rem; text-align:center;"><div style="font-size:0.72rem; color:#a1a1aa;">記録回数</div><div style="font-size:1.4rem; font-weight:800; color:#c7d2fe;"><span id="slLogCount">${logs.length}</span>回</div></div>`;
        }
      }
    }
    renderSlDailyChart(daily);
    renderSlLogList(logs);
    // 🎯 2026-09-06 科目の既定値: 空欄 (「科目を選ぶ」) のままなら直近の記録と同じ科目を入れておく。
    //   従来は先頭の「英語」が黙って選ばれ、複数科目の生徒が誤った科目で保存していた (3視点レビュー指摘)。
    const subjSel = document.getElementById('slSubject');
    if (subjSel && !subjSel.value && logs.length && logs[0].subject) {
      const opt = Array.from(subjSel.options).find(o => o.value === logs[0].subject);
      if (opt) subjSel.value = logs[0].subject;
    }
  } catch (e) {
    console.error('loadMyStudyLogs failed:', e);
    if (list) {
      list.innerHTML = `<div style="text-align:center; color:#fca5a5; padding:1rem;">⚠️ 記録の読み込みに失敗しました (${escapeHtml(e.message || '')}) <button id="slRetryBtn" style="margin-left:0.5rem; background:rgba(99,102,241,0.2); border:0; color:#c7d2fe; padding:0.3rem 0.6rem; border-radius:6px; cursor:pointer;">再試行</button></div>`;
      const retryBtn = document.getElementById('slRetryBtn');
      if (retryBtn) retryBtn.addEventListener('click', loadMyStudyLogs);
    }
  }
}

function renderSlDailyChart(daily) {
  const canvas = document.getElementById('slDailyChart');
  if (!canvas || !window.Chart) {
    if (canvas) canvas.parentElement.innerHTML = '<div style="text-align:center; color:#71717a; padding:1rem; font-size:0.85rem;">グラフを読み込めません</div>';
    return;
  }
  // JST 30 日分 (Intl 経由で TZ 安全)
  const map = {};
  (daily || []).forEach(d => { if (d && d.date) map[String(d.date).slice(0, 10)] = d.minutes || 0; });
  const labels = [];
  const values = [];
  for (let i = 29; i >= 0; i--) {
    const key = _slJstDate(i);
    labels.push(key.slice(5));
    values.push(map[key] || 0);
  }
  if (_slDailyChart) _slDailyChart.destroy();
  _slDailyChart = new Chart(canvas, {
    type: 'bar',
    data: { labels, datasets: [{ label: '分', data: values, backgroundColor: 'rgba(99,102,241,0.6)', borderColor: 'rgba(99,102,241,1)', borderWidth: 1 }] },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        x: { ticks: { color: '#a1a1aa', font: { size: 9 } }, grid: { color: 'rgba(255,255,255,0.05)' } },
        y: { ticks: { color: '#a1a1aa' }, grid: { color: 'rgba(255,255,255,0.05)' }, beginAtZero: true },
      },
    },
  });
}

function renderSlLogList(logs) {
  const list = document.getElementById('slLogList');
  if (!list) return;
  if (!logs.length) {
    list.innerHTML = '<div style="text-align:center; color:#71717a; padding:2rem;">まだ記録がありません。今日勉強した内容を記録してみよう！</div>';
    return;
  }
  list.innerHTML = logs.map(l => {
    const reactions = l.reactions || { likes: 0, comments: [] };
    const commentsHtml = (reactions.comments || []).map(c =>
      `<div style="background:rgba(255,255,255,0.04); padding:0.5rem 0.75rem; border-radius:8px; margin-top:0.4rem; font-size:0.82rem;">
        <span style="color:#fbbf24; font-weight:700;">塾長:</span>
        <span style="color:#e4e4e7;">${escapeHtml(c.comment)}</span>
      </div>`
    ).join('');
    const likeBadge = reactions.likes > 0
      ? `<span style="background:rgba(236,72,153,0.18); color:#f9a8d4; padding:0.15rem 0.5rem; border-radius:999px; font-size:0.72rem; margin-left:0.5rem;" aria-label="いいね ${reactions.likes} 件">❤️ ${reactions.likes}</span>`
      : '';
    const hasAdminComment = (reactions.comments || []).some(c => c.actor_type === 'admin');
    return `
      <div style="background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.06); border-radius:10px; padding:0.85rem; margin-bottom:0.5rem;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.4rem;">
          <div>
            <span style="font-weight:700; color:#c7d2fe;">${escapeHtml(l.subject)}</span>
            ${l.material ? `<span style="color:#a1a1aa; font-size:0.85rem;"> - ${escapeHtml(l.material)}</span>` : ''}
            ${likeBadge}
          </div>
          <div style="font-size:0.75rem; color:#71717a;">
            ${escapeHtml(l.date)} · ${l.minutes}分${l.pages ? ' · ' + l.pages + 'p' : ''}
            <button data-log-id="${l.id}" class="sl-edit-btn" aria-label="この記録を編集" title="編集 (時間・科目・教材・メモを直す)" style="background:none; border:0; color:#a5b4fc; cursor:pointer; margin-left:0.5rem; font-size:0.9rem;">✏️</button>${hasAdminComment ? '' : `<button data-log-id="${l.id}" class="sl-delete-btn" aria-label="この記録を削除" title="削除" style="background:none; border:0; color:#71717a; cursor:pointer; margin-left:0.25rem; font-size:0.9rem;">🗑</button>`}
          </div>
        </div>
        ${l.note ? `<div style="font-size:0.85rem; color:#d4d4d8; margin-top:0.3rem;">${escapeHtml(l.note)}</div>` : ''}
        ${commentsHtml}
      </div>`;
  }).join('');
  list.querySelectorAll('.sl-delete-btn').forEach(b => {
    b.addEventListener('click', async (e) => {
      const id = e.currentTarget.getAttribute('data-log-id');
      if (!confirm('この記録を削除しますか？\n（一度削除すると元に戻せません）')) return;
      try {
        await slApiFetch(`/api/study-logs/${encodeURIComponent(id)}`, { method: 'DELETE' });
        await loadMyStudyLogs();
      } catch (err) {
        alert('削除に失敗しました: ' + (err.message || ''));
      }
    });
  });
  // ✏️ 編集: フォームに値を戻して「更新を保存」モードへ
  list.querySelectorAll('.sl-edit-btn').forEach(b => {
    b.addEventListener('click', (e) => {
      const id = parseInt(e.currentTarget.getAttribute('data-log-id'), 10);
      const lg = logs.find(x => x.id === id);
      if (lg) startStudyLogEdit(lg);
    });
  });
}

// ✏️ 2026-09-06 記録の修正 (PATCH /api/study-logs/{id})。従来は削除→再投稿しかなく、
//   塾長コメントが付いた記録は削除もできないため打ち間違いが直せなかった (3視点レビュー指摘)。
let _slEditingId = null;
function startStudyLogEdit(lg) {
  _slEditingId = lg.id;
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = (v == null ? '' : v); };
  set('slDate', String(lg.date || '').slice(0, 10) || _slJstDate(0));
  set('slSubject', lg.subject || '');
  set('slMaterial', lg.material || '');
  set('slMinutes', lg.minutes || '');
  set('slPages', lg.pages == null ? '' : lg.pages);
  set('slNote', lg.note || '');
  const label = document.getElementById('slEditLabel');
  if (label) label.textContent = `${String(lg.date || '').slice(5, 10).replace('-', '/')} ${lg.subject || ''} ${lg.minutes || 0}分`;
  const bar = document.getElementById('slEditBar');
  if (bar) bar.style.display = '';
  const btn = document.getElementById('slSubmitBtn');
  if (btn) btn.textContent = '✏️ 更新を保存';
  const cancel = document.getElementById('slEditCancel');
  if (cancel && !cancel._slBound) { cancel.addEventListener('click', cancelStudyLogEdit); cancel._slBound = true; }
  const msg = document.getElementById('slMessage');
  if (msg) msg.textContent = '';
  const anchor = document.getElementById('slDate');
  if (anchor) { try { anchor.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {} }
}
function cancelStudyLogEdit() {
  _slEditingId = null;
  const bar = document.getElementById('slEditBar');
  if (bar) bar.style.display = 'none';
  const btn = document.getElementById('slSubmitBtn');
  if (btn) btn.textContent = '📝 記録を保存';
  ['slMaterial', 'slMinutes', 'slPages', 'slNote'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  const d = document.getElementById('slDate');
  if (d) d.value = _slJstDate(0);
}


// ==========================================================================
// 📅 学習計画 (Phase 2 - 国公立難関大学コース受講生限定)
// ==========================================================================
const SP_SUBJECTS = ['英語','数学','国語','現代文','古文','漢文','理科','物理','化学','生物','地学','社会','日本史','世界史','地理','倫理','政経','情報','小論文','面接対策','その他'];
let _spLastPlans = []; // editStudyPlan で再 fetch 不要 (Frontend M-5)

function initStudyPlan() {
  // 🚨 2026-05-13 塾長指示「絶対に消えない」: section の display は **絶対に none にしない**。
  const section = document.querySelector('.study-plan-section');
  if (section) section.style.display = '';  // 初期から表示
  const tryInit = (retries) => {
    const student = (window.AuthGuard && window.AuthGuard.getStudent && window.AuthGuard.getStudent()) || null;
    if (!student) {
      // ⚠️ auth pending: hide しない (元 HTML のまま polling 継続)
      if (retries > 0) setTimeout(() => tryInit(retries - 1), 200);
      return;
    }
    if (typeof student.course === 'undefined' && retries > 0) {
      setTimeout(() => tryInit(retries - 1), 200);
      return;
    }
    if (!_canUseStudyMgmt(student)) {
      // 一般生徒 (通塾生プラン等) には CTA 表示 (Frontend m-1: 機会損失防止)
      if (section) {
        section.style.display = '';
        section.innerHTML = `
          <div class="section-title"><h2>📅 学習計画 <span style="font-size:0.65em;background:linear-gradient(135deg,#fbbf24,#ec4899);-webkit-background-clip:text;-webkit-text-fill-color:transparent;font-weight:800;">プレミアム限定</span></h2></div>
          <div style="padding:1.2rem; background:rgba(251,191,36,0.06); border:1px dashed rgba(251,191,36,0.35); border-radius:12px; text-align:center;">
            <div style="font-size:2.5rem; margin-bottom:0.5rem;">📅</div>
            <div style="color:#fbbf24; font-weight:700; font-size:1.05rem; margin-bottom:0.5rem;">志望校合格までのロードマップを描こう</div>
            <p style="color:#a1a1aa; font-size:0.88rem; margin:0.5rem 0 1rem 0;">学習計画 + 進捗ガントチャート + 月間カレンダーで「いつまでに何を」を可視化。</p>
            <button type="button" class="course-inquiry-btn" data-course="kokuritsu_nankan" data-source="study-plan" style="display:inline-block; padding:0.85rem 1.5rem; background:linear-gradient(135deg,#fbbf24,#ec4899); color:#fff; border:0; border-radius:10px; font-weight:700; font-size:0.95rem; cursor:pointer; box-shadow:0 4px 12px rgba(236,72,153,0.3);">⭐ プレミアムにアップグレード</button>
            <div class="course-inquiry-msg" style="margin-top:0.7rem; font-size:0.82rem;"></div>
          </div>`;
        bindCourseInquiryButtons(section);
      }
      return;
    }
    if (section) section.style.display = '';
    // populate subject options
    const subjSel = document.getElementById('spSubject');
    if (subjSel && !subjSel.options.length) {
      SP_SUBJECTS.forEach(s => {
        const o = document.createElement('option');
        o.value = s; o.textContent = s;
        subjSel.appendChild(o);
      });
    }
    // default dates: today / today+30
    const today = _slJstDate(0);
    const future = _slJstDate(-30);  // _slJstDate(offsetDays) は -offsetDays するので future = -30 を渡す
    const sd = document.getElementById('spStart');
    const ed = document.getElementById('spEnd');
    if (sd && !sd.value) sd.value = today;
    if (ed && !ed.value) ed.value = future;
    // bind
    const toggle = document.getElementById('spToggleFormBtn');
    const wrap = document.getElementById('spFormWrap');
    const cancelBtn = document.getElementById('spCancelBtn');
    const saveBtn = document.getElementById('spSaveBtn');
    if (toggle && !toggle._spBound) {
      toggle.addEventListener('click', () => {
        const willOpen = wrap.style.display === 'none';
        wrap.style.display = willOpen ? '' : 'none';
        // 開く時に編集中だったらクリア (Frontend C-2: 別計画として複製作成事故防止)
        if (willOpen && wrap.dataset.editId) clearSpForm();
      });
      toggle._spBound = true;
    }
    if (cancelBtn && !cancelBtn._spBound) {
      cancelBtn.addEventListener('click', () => { wrap.style.display = 'none'; clearSpForm(); });
      cancelBtn._spBound = true;
    }
    if (saveBtn && !saveBtn._spBound) {
      saveBtn.addEventListener('click', submitStudyPlan);
      saveBtn._spBound = true;
    }
    // 📅 隔日学習計画 (2026-05-22 塾長指示): preset ボタン + checkbox の event bind
    _bindWeekPatternUI();
    // AI 機能 (A+B+C)
    bindStudyPlanAiButtons();
    loadMyStudyPlans();
    loadSapuriWatchedList();   // 📺 見たスタサプの一覧 (対象外・0 件なら隠れたまま)
    // 📚 マイ参考書 (塾長指示 2026-05-14): 学習計画タブ内 + カリキュラム生成画面 両方 init
    initMyMaterials('mm');
    initMyMaterials('cum');
    loadMyMaterials();  // 1 fetch で両 list ([data-mm-list]) 同時更新
  };
  tryInit(10);
}

// ==========================================================================
// 📚 マイ参考書/問題集 (塾長指示 2026-05-14)
// 生徒が自分で使っている参考書を登録 → カリキュラム AI 生成時に継続使用前提で組み込み
// ==========================================================================
const MM_SUBJECTS = [
  '英語', '数学', '国語', '現代文', '古文', '漢文',
  '理科', '物理', '化学', '生物', '地学',
  '社会', '日本史', '世界史', '地理', '倫理', '政経',
  '情報', '小論文', '面接対策', 'その他',
];
const MM_STATUS_LABEL = {using: '📖 使用中', completed: '✅ 完了', paused: '⏸ お休み中'};
const MM_STATUS_COLOR = {using: '#22d3ee', completed: '#34d399', paused: '#a1a1aa'};

// 🔧 2026-05-14 塾長指示「カリキュラムの欄にも入れる」: prefix で複数 UI 対応
// - prefix 'mm' = 学習計画タブ内 (mmList, mmName, mmSubject, mmStatus, mmNote, mmFormWrap, etc.)
// - prefix 'cum' = カリキュラム生成 AI フォーム内 (cumList, cumName, ...)
// 両 UI 同時動作: 一方で追加/削除/状態変更すると、loadMyMaterials() が両 [data-mm-list] を同時更新
function initMyMaterials(prefix) {
  prefix = prefix || 'mm';
  // populate subject dropdown
  const subjSel = document.getElementById(`${prefix}Subject`);
  if (subjSel && !subjSel.options.length) {
    MM_SUBJECTS.forEach(s => {
      const o = document.createElement('option');
      o.value = s; o.textContent = s;
      subjSel.appendChild(o);
    });
  }
  // toggle form
  const toggleBtn = document.getElementById(`${prefix}ToggleFormBtn`);
  const wrap = document.getElementById(`${prefix}FormWrap`);
  if (toggleBtn && !toggleBtn._mmBound) {
    toggleBtn.addEventListener('click', () => {
      if (!wrap) return;
      wrap.style.display = wrap.style.display === 'none' ? '' : 'none';
      if (wrap.style.display !== 'none') {
        const nameEl = document.getElementById(`${prefix}Name`);
        if (nameEl) nameEl.focus();
      }
    });
    toggleBtn._mmBound = true;
  }
  const cancelBtn = document.getElementById(`${prefix}CancelBtn`);
  if (cancelBtn && !cancelBtn._mmBound) {
    cancelBtn.addEventListener('click', () => {
      if (wrap) wrap.style.display = 'none';
      clearMmForm(prefix);
    });
    cancelBtn._mmBound = true;
  }
  const saveBtn = document.getElementById(`${prefix}SaveBtn`);
  if (saveBtn && !saveBtn._mmBound) {
    saveBtn.addEventListener('click', () => submitMyMaterial(prefix));
    saveBtn._mmBound = true;
  }
}

function clearMmForm(prefix) {
  prefix = prefix || 'mm';
  const name = document.getElementById(`${prefix}Name`);
  const note = document.getElementById(`${prefix}Note`);
  const status = document.getElementById(`${prefix}Status`);
  const msg = document.getElementById(`${prefix}FormMsg`);
  if (name) name.value = '';
  if (note) note.value = '';
  if (status) status.value = 'using';
  if (msg) msg.textContent = '';
}

async function submitMyMaterial(prefix) {
  prefix = prefix || 'mm';
  const name = (document.getElementById(`${prefix}Name`).value || '').trim();
  const subject = document.getElementById(`${prefix}Subject`).value;
  const status = document.getElementById(`${prefix}Status`).value;
  const note = (document.getElementById(`${prefix}Note`).value || '').trim() || null;
  const msg = document.getElementById(`${prefix}FormMsg`);
  const saveBtn = document.getElementById(`${prefix}SaveBtn`);
  if (!name) {
    if (msg) { msg.style.color = '#fca5a5'; msg.textContent = '⚠️ 参考書名を入力してください'; }
    return;
  }
  if (!subject) {
    if (msg) { msg.style.color = '#fca5a5'; msg.textContent = '⚠️ 科目を選択してください'; }
    return;
  }
  saveBtn.disabled = true; saveBtn.textContent = '登録中...';
  try {
    await slApiFetch('/api/student/materials', {
      method: 'POST',
      body: JSON.stringify({name, subject, status, note}),
    });
    if (msg) { msg.style.color = '#86efac'; msg.textContent = '✅ 登録しました'; }
    clearMmForm(prefix);
    const wrap = document.getElementById(`${prefix}FormWrap`);
    if (wrap) wrap.style.display = 'none';
    await loadMyMaterials();
  } catch (e) {
    if (msg) { msg.style.color = '#fca5a5'; msg.textContent = '❌ ' + (e.message || '登録失敗'); }
  } finally {
    saveBtn.disabled = false; saveBtn.textContent = '💾 登録';
  }
}

function _renderMmListInto(list, materials) {
  if (!materials.length) {
    list.innerHTML = '<div style="color:#71717a; font-size:0.78rem; padding:0.5rem;">📚 まだ登録された参考書がありません。「＋追加」から登録すると AI が継続使用前提でカリキュラムを組みます。</div>';
    return;
  }
  list.innerHTML = materials.map(m => {
    const c = MM_STATUS_COLOR[m.status] || '#22d3ee';
    const lab = MM_STATUS_LABEL[m.status] || m.status;
    return `
      <div class="mm-item" data-id="${m.id}" style="background:rgba(0,0,0,0.3); border:1px solid ${c}33; border-radius:8px; padding:0.45rem 0.6rem; display:inline-flex; align-items:center; gap:0.4rem;">
        <span style="color:${c}; font-weight:700; font-size:0.78rem;">${escapeHtml(m.subject)}</span>
        <span style="color:#e4e4e7; font-size:0.82rem;">${escapeHtml(m.name)}</span>
        <span style="color:${c}; font-size:0.7rem;">${lab}</span>
        ${m.note ? `<span style="color:#71717a; font-size:0.7rem;">(${escapeHtml(m.note)})</span>` : ''}
        <button class="mm-cycle-btn" data-id="${m.id}" data-status="${m.status}" aria-label="状態を変更" title="状態を変更 (使用中→完了→お休み→使用中)" style="background:rgba(255,255,255,0.08); border:0; color:#a1a1aa; padding:0.15rem 0.35rem; border-radius:4px; cursor:pointer; font-size:0.7rem;">↻</button>
        <button class="mm-delete-btn" data-id="${m.id}" data-name="${escapeHtml(m.name)}" data-subject="${escapeHtml(m.subject)}" aria-label="削除" title="削除" style="background:rgba(239,68,68,0.15); border:0; color:#fca5a5; padding:0.15rem 0.35rem; border-radius:4px; cursor:pointer; font-size:0.7rem;">✕</button>
      </div>`;
  }).join('');
  list.querySelectorAll('.mm-cycle-btn').forEach(b => b.addEventListener('click', () => cycleMaterialStatus(b.getAttribute('data-id'), b.getAttribute('data-status'), b)));
  list.querySelectorAll('.mm-delete-btn').forEach(b => b.addEventListener('click', () => deleteMyMaterial(b.getAttribute('data-id'), b.getAttribute('data-name'), b.getAttribute('data-subject'))));
}

async function loadMyMaterials() {
  // 全 [data-mm-list] containers (mmList + cumList) を同時更新
  const lists = document.querySelectorAll('[data-mm-list]');
  if (!lists.length) return;
  try {
    const data = await slApiFetch('/api/student/materials/me');
    const materials = data.materials || [];
    lists.forEach(list => _renderMmListInto(list, materials));
  } catch (e) {
    console.error('loadMyMaterials failed:', e);
    lists.forEach(list => {
      list.innerHTML = `<div style="color:#fca5a5; font-size:0.78rem;">⚠️ 読み込み失敗 (${escapeHtml(e.message || '')}) <button onclick="loadMyMaterials()" style="margin-left:0.4rem; background:rgba(99,102,241,0.2); border:0; color:#c7d2fe; padding:0.2rem 0.4rem; border-radius:4px; cursor:pointer; font-size:0.72rem;">再試行</button></div>`;
    });
  }
}

async function cycleMaterialStatus(id, currentStatus, btn) {
  // 連打防止 (★★★ Reviewer 2 #2 対応): ボタン disable + 通信中なら抜ける
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  const next = currentStatus === 'using' ? 'completed' : (currentStatus === 'completed' ? 'paused' : 'using');
  try {
    await slApiFetch(`/api/student/materials/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({status: next}),
    });
    await loadMyMaterials();
  } catch (e) {
    alert('状態変更失敗: ' + (e.message || ''));
    // エラー時も真の状態を反映するため refetch
    await loadMyMaterials();
  }
  // 注: loadMyMaterials が DOM を innerHTML で書き換えるので btn は GC される (disabled 解除不要)
}

async function deleteMyMaterial(id, name, subject) {
  // 対象名を明示して誤削除防止 (★★ Reviewer 2 #6 対応)
  const label = name ? `「${name}」(${subject || ''})` : 'この参考書';
  if (!confirm(`${label} を削除しますか?`)) return;
  try {
    await slApiFetch(`/api/student/materials/${encodeURIComponent(id)}`, {method: 'DELETE'});
    await loadMyMaterials();
  } catch (e) {
    alert('削除失敗: ' + (e.message || ''));
  }
}

// inline onclick から呼べるよう global export (memory: feedback_iife_onclick_pitfall.md)
if (typeof window !== 'undefined') {
  window.loadMyMaterials = loadMyMaterials;
  window.cycleMaterialStatus = cycleMaterialStatus;
  window.deleteMyMaterial = deleteMyMaterial;
}

// ==========================================================================
// 🤖 学習計画 AI 機能 (A: 計画自動生成 / B: 進捗診断 / C: 教材推薦)
// ==========================================================================
function bindStudyPlanAiButtons() {
  const aiGenBtn = document.getElementById('spAiGenBtn');
  const aiRecBtn = document.getElementById('spAiRecBtn');
  const aiGenSubmit = document.getElementById('spAiGenSubmit');
  const aiRecSubmit = document.getElementById('spRecSubmit');
  const recSubj = document.getElementById('spRecSubject');
  if (aiGenBtn && !aiGenBtn._spAiBound) {
    aiGenBtn.addEventListener('click', () => {
      const w = document.getElementById('spAiGenWrap');
      const w2 = document.getElementById('spAiRecWrap');
      const isOpen = w.style.display !== 'none';
      w.style.display = isOpen ? 'none' : '';
      if (!isOpen) {
        w2.style.display = 'none';
        // default values
        const today = _slJstDate(0);
        const future = _slJstDate(-90);  // 90 日後
        if (!document.getElementById('spAiStart').value) document.getElementById('spAiStart').value = today;
        if (!document.getElementById('spAiEnd').value) document.getElementById('spAiEnd').value = future;
        if (!document.getElementById('spAiDailyMin').value) document.getElementById('spAiDailyMin').value = '60';
      }
    });
    aiGenBtn._spAiBound = true;
  }
  if (aiRecBtn && !aiRecBtn._spAiBound) {
    aiRecBtn.addEventListener('click', () => {
      const w = document.getElementById('spAiRecWrap');
      const w2 = document.getElementById('spAiGenWrap');
      const isOpen = w.style.display !== 'none';
      w.style.display = isOpen ? 'none' : '';
      if (!isOpen) {
        w2.style.display = 'none';
        // populate subject options
        if (recSubj && !recSubj.options.length) {
          recSubj.innerHTML = '<option value="">-- 苦手科目を選択 --</option>' + SP_SUBJECTS.map(s => `<option value="${s}">${s}</option>`).join('');
        }
      }
    });
    aiRecBtn._spAiBound = true;
  }
  if (aiGenSubmit && !aiGenSubmit._spAiBound) {
    aiGenSubmit.addEventListener('click', generateStudyPlanWithAi);
    aiGenSubmit._spAiBound = true;
  }
  if (aiRecSubmit && !aiRecSubmit._spAiBound) {
    aiRecSubmit.addEventListener('click', recommendTextbooksWithAi);
    aiRecSubmit._spAiBound = true;
  }
  const aiGenCancel = document.getElementById('spAiGenCancelBtn');
  if (aiGenCancel && !aiGenCancel._spAiBound) {
    aiGenCancel.addEventListener('click', () => { document.getElementById('spAiGenWrap').style.display = 'none'; });
    aiGenCancel._spAiBound = true;
  }
  const aiRecCancel = document.getElementById('spAiRecCancelBtn');
  if (aiRecCancel && !aiRecCancel._spAiBound) {
    aiRecCancel.addEventListener('click', () => { document.getElementById('spAiRecWrap').style.display = 'none'; });
    aiRecCancel._spAiBound = true;
  }
}

async function _spCallAi(systemPrompt, userText, maxTokens) {
  const token = (window.AuthGuard && window.AuthGuard.getToken()) || localStorage.getItem('ai_juku_session_token');
  const student = (window.AuthGuard && window.AuthGuard.getStudent && window.AuthGuard.getStudent()) || {};
  const sid = student.id || 'guest';
  const res = await fetch(SL_API_BASE + '/api/ai/call', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (token || '') },
    body: JSON.stringify({
      student_id: sid,
      model: 'gemini-2.5-flash',
      max_tokens: maxTokens || 1500,
      system: systemPrompt,
      messages: [{ role: 'user', content: userText }],
    }),
  });
  if (!res.ok) {
    const errTxt = await res.text();
    throw new Error(_mpAiErrorMessage(res.status, errTxt));  // 同上 (429 の生 JSON を出さない)
  }
  const data = await res.json();
  const txt = (data.content || []).map(c => c.text || '').join('').trim();
  const jsonStr = txt.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  try { return JSON.parse(jsonStr); }
  catch (_e1) {
    // 2026-05-07: 再試行 1: 一番外側の [...]/{...} を抽出
    const m = jsonStr.match(/[\[\{][\s\S]*[\]\}]/);
    if (m) {
      try { return JSON.parse(m[0]); } catch (_e2) {}
    }
    // 2026-05-07: 再試行 2: truncated JSON 救済 (max_tokens で途中切れた場合)
    // 配列なら、最後の "完結した" } の位置までで切り、] を補完
    if (jsonStr.startsWith('[')) {
      // 最後の },\n  { や } } を探す
      const lastCompleteObj = jsonStr.lastIndexOf('},');
      if (lastCompleteObj > 0) {
        const truncated = jsonStr.slice(0, lastCompleteObj + 1) + ']';
        try {
          const arr = JSON.parse(truncated);
          if (Array.isArray(arr) && arr.length > 0) {
            console.warn(`[_spCallAi] truncated 検知 → ${arr.length} 件まで救済`);
            return arr;
          }
        } catch (_e3) {}
      }
    }
    throw new Error('AI 応答の解析に失敗しました。もう一度お試しください。');
  }
}

// ============ A: AI 計画自動生成 ============
async function generateStudyPlanWithAi() {
  const btn = document.getElementById('spAiGenSubmit');
  const msg = document.getElementById('spAiGenMsg');
  const proposalsEl = document.getElementById('spAiGenProposals');
  if (!btn || btn.disabled) return;
  const goal = document.getElementById('spAiGoal').value.trim();
  const material = document.getElementById('spAiMaterial').value.trim();
  const start = document.getElementById('spAiStart').value;
  const end = document.getElementById('spAiEnd').value;
  const dailyMin = parseInt(document.getElementById('spAiDailyMin').value, 10) || 60;
  if (!goal) { msg.style.color = '#fca5a5'; msg.textContent = '志望校は必須です'; return; }
  if (!start || !end) { msg.style.color = '#fca5a5'; msg.textContent = '期間を入力してください'; return; }
  if (end < start) { msg.style.color = '#fca5a5'; msg.textContent = '終了日は開始日以降にしてください'; return; }

  btn.disabled = true; btn.textContent = '🤖 AI 生成中... (10-30秒)';
  msg.style.color = '#c4b5fd'; msg.textContent = '🤖 受験戦略を考えています...';
  proposalsEl.innerHTML = '';
  try {
    const days = Math.max(1, Math.round((new Date(end) - new Date(start)) / 86400000) + 1);
    const totalMin = days * dailyMin;
    // 📚 マイ参考書 (使用中) を取得して AI prompt に注入 (塾長指示 2026-05-14)
    let ownMaterialsSnippet = '';
    try {
      const mm = await slApiFetch('/api/student/materials/me?status=using');
      const mats = (mm && mm.materials) || [];
      if (mats.length) {
        const bySubj = {};
        mats.forEach(m => { (bySubj[m.subject] = bySubj[m.subject] || []).push(m.name); });
        const lines = Object.entries(bySubj).map(([s, names]) => `- ${s}: ${names.slice(0, 8).join(', ')}`);
        ownMaterialsSnippet = `\n\n## 📚 生徒が現在使用中の参考書/問題集 (継続活用を前提とすること):\n${lines.join('\n')}\n→ これらの教材は既に持っている前提で計画に組み込み、不足分のみ新規提案すること。`;
      }
    } catch (_) { /* マイ参考書取得失敗時は無視して通常生成 */ }
    const sysPrompt = '受験戦略を立てる学習プランナーです。指定の志望校に必要な科目構成を考慮し、現実的な学習計画を立てます。教師名や塾名は出さず、純粋な JSON だけ返答します。';
    // 2026-05-07 致命修正: max_tokens を 2500→4500 に増量
    // (3〜5件 × 9 field の JSON は出力 3000-4000 token 必要・2500 だと途中で切れて parse 失敗していた)
    // 同時に rationale を 40 文字以内に短縮 + color は省略可に変更してトークン節約
    const userPrompt = `志望校: ${goal}\n${material ? '優先教材: ' + material + '\n' : ''}期間: ${start} 〜 ${end} (${days}日間)\n1日確保時間: ${dailyMin} 分 (期間総計 ${totalMin} 分)${ownMaterialsSnippet}\n\n上記期間に並列で進めるべき計画を 3〜4件 提案してください。各計画は study_plans に登録される単位 (1 教材 or 1 単元 単位)。\n\n出力形式 (フェンスや前置きなし、純粋な JSON だけ・改行最小):\n[\n  {\n    "title": "タイトル(40文字以内)",\n    "subject": "次から1つ: 英語/数学/国語/現代文/古文/漢文/理科/物理/化学/生物/地学/社会/日本史/世界史/地理/倫理/政経/情報/小論文/面接対策/その他",\n    "material": "推奨教材名(40文字以内)",\n    "start_date": "${start}",\n    "end_date": "YYYY-MM-DD",\n    "target_minutes": 整数,\n    "target_pages": 整数 or null,\n    "color": "#6366f1(英)/#10b981(数)/#ec4899(国)/#f59e0b(理)/#8b5cf6(社) 該当色",\n    "rationale": "理由(40文字以内)"\n  }\n]\n注: target_minutes 合計は期間総計の 80〜100%。期間 30日以下なら 3件、それ以上 4件。短文・簡潔に。`;
    // max_tokens を 4500 に増量 (Gemini truncation 対策)
    const proposals = await _spCallAi(sysPrompt, userPrompt, 4500);
    if (!Array.isArray(proposals) || !proposals.length) throw new Error('提案が空でした');

    msg.style.color = '#86efac'; msg.textContent = `✅ ${proposals.length} 件の計画案を生成しました`;
    proposalsEl.innerHTML = `
      <div style="margin-top:0.5rem; padding:0.7rem; background:rgba(0,0,0,0.25); border-radius:8px;">
        ${proposals.map((p, i) => `
          <label style="display:block; padding:0.6rem 0.7rem; background:rgba(255,255,255,0.04); border-left:3px solid ${escapeHtml(p.color || '#6366f1')}; border-radius:6px; margin-bottom:0.4rem; cursor:pointer;">
            <input type="checkbox" data-idx="${i}" class="sp-ai-prop-check" checked style="vertical-align:middle; margin-right:0.4rem;">
            <span style="font-weight:700; color:#e4e4e7;">${escapeHtml(p.title || '')}</span>
            <span style="font-size:0.72rem; color:#a1a1aa; margin-left:0.3rem;">[${escapeHtml(p.subject || '')}]</span>
            <div style="font-size:0.78rem; color:#a1a1aa; margin-top:0.2rem; margin-left:1.5rem;">
              ${escapeHtml(p.start_date || '')} 〜 ${escapeHtml(p.end_date || '')} ・ 目標 ${p.target_minutes || 0}分${p.target_pages ? ' / ' + p.target_pages + 'p' : ''} ・ ${escapeHtml(p.material || '教材未指定')}
            </div>
            ${p.rationale ? `<div style="font-size:0.75rem; color:#c4b5fd; margin-top:0.2rem; margin-left:1.5rem;">💡 ${escapeHtml(p.rationale)}</div>` : ''}
          </label>
        `).join('')}
        <button id="spAiAddSelected" type="button" style="width:100%; margin-top:0.5rem; padding:0.6rem; background:linear-gradient(135deg,#6366f1,#a78bfa); border:0; border-radius:8px; color:#fff; font-weight:700; cursor:pointer;">✨ 選択した計画を追加</button>
        <div id="spAiAddMsg" style="margin-top:0.4rem; font-size:0.78rem; min-height:1em;"></div>
      </div>`;
    document.getElementById('spAiAddSelected').addEventListener('click', () => addAiProposalsToPlans(proposals));
  } catch (e) {
    msg.style.color = '#fca5a5'; msg.textContent = '❌ ' + (e.message || '生成失敗');
  } finally {
    btn.disabled = false; btn.textContent = '✨ 計画を生成する';
  }
}

async function addAiProposalsToPlans(proposals) {
  const checks = Array.from(document.querySelectorAll('.sp-ai-prop-check:checked'));
  const addMsg = document.getElementById('spAiAddMsg');
  if (!checks.length) { addMsg.style.color = '#fca5a5'; addMsg.textContent = '少なくとも 1 件選択してください'; return; }
  const btn = document.getElementById('spAiAddSelected');
  btn.disabled = true;
  let ok = 0, fail = 0;
  for (const ck of checks) {
    const i = parseInt(ck.getAttribute('data-idx'), 10);
    const p = proposals[i];
    if (!p) { fail++; continue; }
    try {
      await slApiFetch('/api/study-plans', {
        method: 'POST',
        body: JSON.stringify({
          title: p.title, subject: p.subject, material: p.material || undefined,
          start_date: p.start_date, end_date: p.end_date,
          target_minutes: p.target_minutes || undefined, target_pages: p.target_pages || undefined,
          color: p.color || undefined, note: p.rationale || undefined,
        }),
      });
      ok++;
    } catch { fail++; }
  }
  addMsg.style.color = ok ? '#86efac' : '#fca5a5';
  addMsg.textContent = `✅ ${ok} 件追加${fail ? ` / ❌ ${fail} 件失敗` : ''}`;
  if (ok > 0) {
    document.getElementById('spAiGenWrap').style.display = 'none';
    await loadMyStudyPlans();
  }
  btn.disabled = false;
}

// ============ B: AI 進捗診断 ============
async function diagStudyPlanWithAi(planId) {
  const plan = (_spLastPlans || []).find(p => String(p.id) === String(planId));
  if (!plan) { alert('計画が見つかりません'); return; }
  // modal を作る (simple)
  let modal = document.getElementById('spDiagModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'spDiagModal';
    modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.7); z-index:9999; display:flex; align-items:flex-start; justify-content:center; padding:2rem; overflow-y:auto;';
    modal.innerHTML = `
      <div style="background:#0f172a; border:1px solid rgba(167,139,250,0.4); border-radius:14px; padding:1.5rem; max-width:600px; width:100%;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:1rem;">
          <h3 style="margin:0; color:#c4b5fd;">🤖 AI 進捗診断</h3>
          <button id="spDiagClose" type="button" style="background:none; border:0; color:#a1a1aa; font-size:1.5rem; cursor:pointer;">×</button>
        </div>
        <div id="spDiagBody"></div>
      </div>`;
    document.body.appendChild(modal);
    modal.querySelector('#spDiagClose').addEventListener('click', () => modal.style.display = 'none');
    modal.addEventListener('click', e => { if (e.target === modal) modal.style.display = 'none'; });
  }
  modal.style.display = 'flex';
  const body = modal.querySelector('#spDiagBody');
  body.innerHTML = '<div style="text-align:center; padding:2rem; color:#a1a1aa;">🤖 診断中... (5-15秒)</div>';

  try {
    const today = _slJstDate(0);
    const totalDays = Math.max(1, Math.round((new Date(plan.end_date) - new Date(plan.start_date)) / 86400000) + 1);
    const elapsedDays = Math.max(0, Math.min(totalDays, Math.round((new Date(today) - new Date(plan.start_date)) / 86400000) + 1));
    const remainDays = Math.max(0, Math.round((new Date(plan.end_date) - new Date(today)) / 86400000));
    const sysPrompt = '学習進捗を客観的に診断するコーチです。データから現実的な評価と次の一手を 200 字程度で示します。教師名は出さず、純粋な JSON のみ返答します。';
    const userPrompt = `計画タイトル: ${plan.title}\n科目: ${plan.subject}\n教材: ${plan.material || '未指定'}\n期間: ${plan.start_date} 〜 ${plan.end_date} (全 ${totalDays}日 / 経過 ${elapsedDays}日 / 残 ${remainDays}日)\n目標: ${plan.target_minutes || '未設定'}分${plan.target_pages ? ' / ' + plan.target_pages + 'p' : ''}\n実績: ${plan.actual_minutes}分${plan.actual_pages ? ' / ' + plan.actual_pages + 'p' : ''}\n進捗率: ${plan.progress_minutes_pct ?? '—'}% (時間) ${plan.progress_pages_pct ? '/ ' + plan.progress_pages_pct + '% (ページ)' : ''}\n\n上記から JSON で診断結果を返してください (フェンスや前置きなし):\n{\n  "verdict": "great|good|warning|critical",\n  "verdict_label": "評価ラベル (例: 順調 / 要注意 / 危機的)",\n  "elapsed_pct": 整数 (経過率%),\n  "summary": "現状サマリ (60字)",\n  "actions": ["次の一手 1 (40字)", "次の一手 2 (40字)", "次の一手 3 (40字)"]\n}`;
    const result = await _spCallAi(sysPrompt, userPrompt, 800);
    const verdictColor = { great: '#34d399', good: '#86efac', warning: '#fbbf24', critical: '#fca5a5' }[result.verdict] || '#a78bfa';
    const verdictIcon = { great: '🎉', good: '✅', warning: '⚠️', critical: '🚨' }[result.verdict] || '🤖';
    body.innerHTML = `
      <div style="background:rgba(255,255,255,0.04); border-left:4px solid ${verdictColor}; border-radius:8px; padding:0.9rem; margin-bottom:0.8rem;">
        <div style="font-size:1.1rem; color:${verdictColor}; font-weight:800; margin-bottom:0.4rem;">${verdictIcon} ${escapeHtml(result.verdict_label || '')} <span style="font-size:0.8rem; color:#a1a1aa;">(経過 ${result.elapsed_pct ?? '—'}%)</span></div>
        <div style="color:#e4e4e7; font-size:0.92rem;">${escapeHtml(result.summary || '')}</div>
      </div>
      <div style="font-weight:700; color:#c4b5fd; font-size:0.88rem; margin-bottom:0.4rem;">📋 次の一手</div>
      ${(result.actions || []).map(a => `<div style="background:rgba(255,255,255,0.04); border-radius:6px; padding:0.55rem 0.7rem; margin-bottom:0.35rem; font-size:0.88rem; color:#e4e4e7;">→ ${escapeHtml(a)}</div>`).join('')}
      <div style="font-size:0.7rem; color:#71717a; margin-top:0.7rem; text-align:right;">AI による参考診断です。最終判断は塾長と相談してください。</div>`;
  } catch (e) {
    body.innerHTML = `<div style="color:#fca5a5; padding:1rem;">❌ 診断失敗: ${escapeHtml(e.message || '')}</div>`;
  }
}

// ============ C: AI 教材推薦 ============
async function recommendTextbooksWithAi() {
  const btn = document.getElementById('spRecSubmit');
  const msg = document.getElementById('spRecMsg');
  const resultsEl = document.getElementById('spRecResults');
  if (!btn || btn.disabled) return;
  const goal = document.getElementById('spRecGoal').value.trim();
  const subj = document.getElementById('spRecSubject').value;
  if (!goal) { msg.style.color = '#fca5a5'; msg.textContent = '志望校は必須です'; return; }
  if (!subj) { msg.style.color = '#fca5a5'; msg.textContent = '苦手科目を選択してください'; return; }

  btn.disabled = true; btn.textContent = '🎯 AI 推薦中...';
  msg.style.color = '#fbbf24'; msg.textContent = '🎯 教材を選定しています...';
  resultsEl.innerHTML = '';
  try {
    const sysPrompt = '受験参考書アドバイザーです。志望校レベルと苦手科目に応じて段階的に取り組むべき定番教材を推薦します。教師名は出さず、JSON のみ返答します。';
    const userPrompt = `志望校: ${goal}\n苦手科目: ${subj}\n\n上記の生徒に適した教材を 3〜5 件、易→難の順で推薦してください。出力 (フェンスや前置きなし):\n[\n  {"title": "教材名 (例: 大岩のいちばんはじめの英文法)", "level": "基礎/標準/応用/発展", "reason": "推薦理由 (50字)", "estimated_days": 整数 (推奨完走日数), "estimated_minutes_total": 整数 (期間総分数の目安)}\n]`;
    const recs = await _spCallAi(sysPrompt, userPrompt, 1500);
    if (!Array.isArray(recs) || !recs.length) throw new Error('推薦が空でした');
    msg.style.color = '#86efac'; msg.textContent = `✅ ${recs.length} 件の教材を推薦`;
    resultsEl.innerHTML = recs.map((r, i) => `
      <div style="background:rgba(255,255,255,0.04); border-left:3px solid #fbbf24; border-radius:6px; padding:0.7rem; margin-bottom:0.5rem;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.3rem;">
          <div style="font-weight:700; color:#e4e4e7;">${i + 1}. ${escapeHtml(r.title || '')}</div>
          <span style="font-size:0.72rem; background:rgba(251,191,36,0.2); color:#fbbf24; padding:0.1rem 0.5rem; border-radius:4px;">${escapeHtml(r.level || '')}</span>
        </div>
        <div style="font-size:0.82rem; color:#d4d4d8; margin-bottom:0.4rem;">💡 ${escapeHtml(r.reason || '')}</div>
        <div style="font-size:0.75rem; color:#a1a1aa; margin-bottom:0.4rem;">⏱ 推奨完走 ${r.estimated_days || '—'}日 / 計 ${r.estimated_minutes_total || '—'}分</div>
        <button data-rec-idx="${i}" class="sp-rec-add-btn" type="button" style="background:linear-gradient(135deg,#fbbf24,#10b981); color:#fff; border:0; padding:0.35rem 0.8rem; border-radius:6px; cursor:pointer; font-size:0.78rem; font-weight:700;">📅 この教材で計画を作成</button>
      </div>`).join('');
    resultsEl.querySelectorAll('.sp-rec-add-btn').forEach(b => b.addEventListener('click', () => {
      const i = parseInt(b.getAttribute('data-rec-idx'), 10);
      const r = recs[i];
      // A の form に pre-fill して開く
      document.getElementById('spAiRecWrap').style.display = 'none';
      document.getElementById('spAiGenWrap').style.display = '';
      document.getElementById('spAiGoal').value = goal;
      document.getElementById('spAiMaterial').value = r.title || '';
      document.getElementById('spAiStart').value = _slJstDate(0);
      document.getElementById('spAiEnd').value = _slJstDate(-(r.estimated_days || 30));
      document.getElementById('spAiDailyMin').value = Math.max(15, Math.round((r.estimated_minutes_total || 1800) / (r.estimated_days || 30)));
      // 自動生成も即座にトリガー
      generateStudyPlanWithAi();
    }));
  } catch (e) {
    msg.style.color = '#fca5a5'; msg.textContent = '❌ ' + (e.message || '推薦失敗');
  } finally {
    btn.disabled = false; btn.textContent = '🎯 教材を推薦する';
  }
}

function clearSpForm() {
  const ids = ['spTitle','spMaterial','spTargetMin','spTargetPages','spNote'];
  ids.forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  const wrap = document.getElementById('spFormWrap');
  if (wrap) wrap.dataset.editId = '';
  const saveBtn = document.getElementById('spSaveBtn');
  if (saveBtn) saveBtn.textContent = '📝 計画を保存';
  const msg = document.getElementById('spFormMessage');
  if (msg) msg.textContent = '';
  // 📅 隔日学習計画: form reset 時に week_pattern も 'all' (毎日) に戻す
  _setWeekPatternUI('all');
}

// 📅 隔日学習計画 (2026-05-22 塾長指示): week_pattern UI helpers
function _setWeekPatternUI(pattern) {
  const wpInput = document.getElementById('spWeekPattern');
  if (wpInput) wpInput.value = pattern || 'all';
  // checkbox 反映
  const days = (pattern && pattern !== 'all') ? String(pattern).split(',').map(d => parseInt(d, 10)) : [1,2,3,4,5,6,7];
  document.querySelectorAll('.sp-wp-day').forEach(cb => {
    const d = parseInt(cb.dataset.day, 10);
    cb.checked = (pattern === 'all') ? false : days.includes(d);
  });
  // preset ボタンの active 状態
  document.querySelectorAll('.sp-wp-preset').forEach(btn => {
    const isActive = btn.dataset.pattern === (pattern || 'all');
    btn.style.opacity = isActive ? '1' : '0.55';
    btn.style.transform = isActive ? 'scale(1.05)' : 'scale(1)';
  });
}

function _bindWeekPatternUI() {
  document.querySelectorAll('.sp-wp-preset').forEach(btn => {
    if (btn._wpBound) return;
    btn.addEventListener('click', () => _setWeekPatternUI(btn.dataset.pattern));
    btn._wpBound = true;
  });
  document.querySelectorAll('.sp-wp-day').forEach(cb => {
    if (cb._wpBound) return;
    cb.addEventListener('change', () => {
      const checked = Array.from(document.querySelectorAll('.sp-wp-day:checked'))
        .map(c => parseInt(c.dataset.day, 10))
        .sort();
      const pattern = (checked.length === 0 || checked.length === 7) ? 'all' : checked.join(',');
      const wpInput = document.getElementById('spWeekPattern');
      if (wpInput) wpInput.value = pattern;
      // preset 同期 (custom 入力時は preset 全部非 active)
      document.querySelectorAll('.sp-wp-preset').forEach(b => {
        const isActive = b.dataset.pattern === pattern;
        b.style.opacity = isActive ? '1' : '0.55';
        b.style.transform = isActive ? 'scale(1.05)' : 'scale(1)';
      });
    });
    cb._wpBound = true;
  });
  // 初期 active 表示 (毎日 default)
  _setWeekPatternUI('all');
}

async function submitStudyPlan() {
  const msg = document.getElementById('spFormMessage');
  const btn = document.getElementById('spSaveBtn');
  if (!btn || btn.disabled) return;
  if (msg) { msg.textContent = ''; msg.style.color = '#a1a1aa'; }

  const wrap = document.getElementById('spFormWrap');
  const editId = wrap && wrap.dataset.editId ? parseInt(wrap.dataset.editId, 10) : null;

  const title = document.getElementById('spTitle').value.trim();
  const subject = document.getElementById('spSubject').value;
  const material = document.getElementById('spMaterial').value.trim();
  const start_date = document.getElementById('spStart').value;
  const end_date = document.getElementById('spEnd').value;
  const target_minutes_raw = document.getElementById('spTargetMin').value;
  const target_pages_raw = document.getElementById('spTargetPages').value;
  const color = document.getElementById('spColor').value;
  const note = document.getElementById('spNote').value.trim();

  if (!title) { if (msg) { msg.textContent = 'タイトルは必須です'; msg.style.color = '#fca5a5'; } return; }
  if (!subject) { if (msg) { msg.textContent = '科目を選択してください'; msg.style.color = '#fca5a5'; } return; }
  if (!start_date || !end_date) { if (msg) { msg.textContent = '開始日と終了日を入力してください'; msg.style.color = '#fca5a5'; } return; }
  if (end_date < start_date) { if (msg) { msg.textContent = '終了日は開始日以降にしてください'; msg.style.color = '#fca5a5'; } return; }

  // 📅 隔日学習計画 (2026-05-22 塾長指示): week_pattern を form から取得
  const wpInput = document.getElementById('spWeekPattern');
  const week_pattern = (wpInput && wpInput.value) || 'all';

  const body = {
    title, subject,
    material: material || undefined,
    start_date, end_date,
    target_minutes: target_minutes_raw ? parseInt(target_minutes_raw, 10) : undefined,
    target_pages: target_pages_raw ? parseInt(target_pages_raw, 10) : undefined,
    color, note: note || undefined,
    week_pattern,
  };

  btn.disabled = true;
  btn.textContent = '保存中...';
  try {
    if (editId) {
      await slApiFetch(`/api/study-plans/${encodeURIComponent(editId)}`, { method: 'PUT', body: JSON.stringify(body) });
    } else {
      await slApiFetch('/api/study-plans', { method: 'POST', body: JSON.stringify(body) });
    }
    if (msg) { msg.textContent = '✅ 保存しました！'; msg.style.color = '#86efac'; }
    clearSpForm();
    document.getElementById('spFormWrap').style.display = 'none';
    await loadMyStudyPlans();
  } catch (e) {
    if (msg) { msg.textContent = '❌ ' + (e.message || '保存に失敗しました'); msg.style.color = '#fca5a5'; }
  } finally {
    btn.disabled = false;
    btn.textContent = editId ? '📝 計画を更新' : '📝 計画を保存';
  }
}

async function loadMyStudyPlans() {
  const list = document.getElementById('spPlanList');
  if (!list) return;
  try {
    const data = await slApiFetch('/api/study-plans/me');
    const plans = data.plans || [];
    _spLastPlans = plans;  // Frontend M-5: editStudyPlan の再 fetch 不要
    // 学習記録の material datalist 更新 (UX M-3: 表記揺れ対策)
    const dl = document.getElementById('slMaterialDatalist');
    if (dl) {
      const materials = Array.from(new Set(plans.filter(p => p.material).map(p => p.material)));
      dl.innerHTML = materials.map(m => `<option value="${escapeHtml(m)}">`).join('');
    }
    if (!plans.length) {
      list.innerHTML = '<div style="text-align:center; color:#71717a; padding:1.5rem; background:rgba(0,0,0,0.2); border-radius:10px;">📝 まだ計画がありません。「+ 新しい計画を追加」から第一歩を！</div>';
      return;
    }
    // active / completed / archived 分類
    const active = plans.filter(p => p.status === 'active');
    const completed = plans.filter(p => p.status === 'completed');
    const archived = plans.filter(p => p.status === 'archived');
    list.innerHTML = `
      ${renderSpPlanGroup('🎯 進行中', active, '#fbbf24')}
      ${renderSpPlanGroup('✅ 完了', completed, '#34d399')}
      ${archived.length ? renderSpPlanGroup('📦 アーカイブ', archived, '#71717a') : ''}
    `;
    // bind buttons
    list.querySelectorAll('.sp-edit-btn').forEach(b => b.addEventListener('click', () => editStudyPlan(b.getAttribute('data-id'))));
    list.querySelectorAll('.sp-diag-btn').forEach(b => b.addEventListener('click', () => diagStudyPlanWithAi(b.getAttribute('data-id'))));
    list.querySelectorAll('.sp-delete-btn').forEach(b => b.addEventListener('click', () => deleteStudyPlan(b.getAttribute('data-id'))));
    list.querySelectorAll('.sp-status-btn').forEach(b => b.addEventListener('click', () => changeStudyPlanStatus(b.getAttribute('data-id'), b.getAttribute('data-status'))));
  } catch (e) {
    console.error('loadMyStudyPlans failed:', e);
    list.innerHTML = `<div style="text-align:center; color:#fca5a5; padding:1rem;">⚠️ 計画の読み込みに失敗しました (${escapeHtml(e.message || '')}) <button onclick="loadMyStudyPlans()" style="margin-left:0.5rem; background:rgba(99,102,241,0.2); border:0; color:#c7d2fe; padding:0.3rem 0.6rem; border-radius:6px; cursor:pointer;">再試行</button></div>`;
  }
}

// 📅 隔日学習計画 helper (2026-05-22 塾長指示): week_pattern → 表示文字列
function _formatWeekPattern(pattern) {
  if (!pattern || pattern === 'all') return '毎日';
  const names = {1:'月',2:'火',3:'水',4:'木',5:'金',6:'土',7:'日'};
  const days = String(pattern).split(',').map(d => parseInt(d, 10)).filter(d => d>=1 && d<=7).sort();
  if (!days.length) return '毎日';
  const key = days.join(',');
  if (key === '1,2,3,4,5') return '平日';
  if (key === '6,7') return '週末';
  if (key === '1,3,5') return '月水金';
  if (key === '2,4,6') return '火木土';
  return days.map(d => names[d]).join('');
}

// 「今日学習する日か」(week_pattern と現在の曜日を比較)
// 🛡️ 2026-05-22 fix: ブラウザ TZ ではなく JST (Asia/Tokyo) で曜日判定。
// 海外在住・端末 TZ ズレ・JST 深夜帯で「今日の学習日」誤判定を防ぐ。
// _slJstDate(0) で 'YYYY-MM-DD' (JST) を取得 → noon UTC で Date 化して getUTCDay() で曜日抽出。
// (時刻部分は 12:00 UTC 固定なので DST 等の影響を受けず安全)
function _isTodayLearningDay(pattern) {
  if (!pattern || pattern === 'all') return true;
  const jstYmd = _slJstDate(0); // 'YYYY-MM-DD' (JST)
  const d = new Date(jstYmd + 'T12:00:00Z'); // noon UTC で固定 → 曜日は JST と同一日付
  const dayNum = d.getUTCDay(); // 0=日, 1=月..6=土
  const iso = dayNum === 0 ? 7 : dayNum; // 1=月..7=日 に正規化
  const days = String(pattern).split(',').map(d => parseInt(d, 10));
  return days.includes(iso);
}

function renderSpPlanGroup(label, plans, accentColor) {
  if (!plans.length) return '';
  const cards = plans.map(p => {
    const today = _slJstDate(0);
    const remainDays = Math.max(0, Math.ceil((new Date(p.end_date) - new Date(today)) / 86400000));
    const totalDays = Math.max(1, Math.ceil((new Date(p.end_date) - new Date(p.start_date)) / 86400000) + 1);
    const elapsedDays = Math.max(0, Math.min(totalDays, Math.ceil((new Date(today) - new Date(p.start_date)) / 86400000) + 1));
    const dayPct = Math.round(elapsedDays / totalDays * 100);
    const minPct = p.progress_minutes_pct;
    const pagePct = p.progress_pages_pct;
    // 📅 隔日学習計画 (2026-05-22 塾長指示)
    const wp = p.week_pattern || 'all';
    const wpLabel = _formatWeekPattern(wp);
    const isToday = p.status === 'active' && _isTodayLearningDay(wp);
    const cardBg = isToday ? 'rgba(34,197,94,0.08)' : 'rgba(255,255,255,0.04)';
    const cardBorder = isToday ? '4px solid #22c55e' : `4px solid ${escapeHtml(p.color)}`;
    // 📺 スタサプの計画 (2026-10-10): 勉強時間の % の代わりに「見た x / y 講」とバー + 次にまだ見ていない回の「☐ 第N講を見た」
    const sp = p.sapuri_progress;
    const spW = sp ? Number(sp.watched) : NaN, spT = sp ? Number(sp.total) : NaN;
    const spSapuri = Number.isFinite(spW) && Number.isFinite(spT) && spT > 0;
    const spPct = spSapuri ? Math.min(100, Math.round(spW / spT * 100)) : 0;
    const spNext = (spSapuri && sp.next_key && Number.isFinite(Number(sp.next_seq)) && p.status === 'active')
      ? _sapuriWatchBtnHtml({ lesson_key: sp.next_key, watched: false }, 'plan', `☐ 第${Number(sp.next_seq)}講を見た`) : '';
    const spSapuriHtml = spSapuri ? `
          <div style="margin-top:0.4rem;">
            <div style="display:flex; justify-content:space-between; font-size:0.72rem; color:#a1a1aa; margin-bottom:0.2rem;">
              <span>📺 見た ${spW} / ${spT} 講</span>
              <span style="color:${spPct >= dayPct ? '#86efac' : '#fca5a5'};">${spPct}% (経過 ${dayPct}%)</span>
            </div>
            <div style="background:rgba(255,255,255,0.05); border-radius:4px; height:6px; overflow:hidden; position:relative;">
              <div style="background:linear-gradient(90deg,#fb7185,#f59e0b); height:100%; width:${spPct}%;"></div>
              <div style="position:absolute; top:0; left:${Math.min(100, dayPct)}%; width:1px; height:100%; background:#fbbf24;"></div>
            </div>
            ${spNext ? `<div>${spNext}</div>` : (spW >= spT ? '<div style="font-size:0.75rem; color:#86efac; margin-top:0.3rem;">✅ この範囲は全部見ました</div>' : '')}
          </div>` : '';
    return `
      <div style="background:${cardBg}; border-left:${cardBorder}; border-radius:8px; padding:0.85rem; margin-bottom:0.6rem;">
        <div style="display:flex; justify-content:space-between; align-items:start; margin-bottom:0.4rem;">
          <div style="flex:1;">
            <div style="font-weight:700; color:#e4e4e7; font-size:0.95rem;">${isToday ? '<span style="color:#86efac;margin-right:0.3rem;">🟢</span>' : ''}${escapeHtml(p.title)}</div>
            <div style="font-size:0.78rem; color:#a1a1aa; margin-top:0.2rem;">
              <span style="background:rgba(99,102,241,0.2); color:#c7d2fe; padding:0.1rem 0.4rem; border-radius:4px; font-size:0.72rem;">${escapeHtml(p.subject)}</span>
              <span style="background:${wp==='all'?'rgba(148,163,184,0.2)':'rgba(167,139,250,0.22)'}; color:${wp==='all'?'#cbd5e1':'#c4b5fd'}; padding:0.1rem 0.4rem; border-radius:4px; font-size:0.72rem; margin-left:0.3rem;">📅 ${escapeHtml(wpLabel)}</span>
              ${p.material ? `<span style="margin-left:0.3rem;">${escapeHtml(p.material)}</span>` : ''}
            </div>
            <div style="font-size:0.75rem; color:#71717a; margin-top:0.2rem;">
              ${escapeHtml(p.start_date)} 〜 ${escapeHtml(p.end_date)}
              ${p.status === 'active' ? `<span style="color:${remainDays <= 7 ? '#fca5a5' : '#a1a1aa'}; margin-left:0.5rem;">残り ${remainDays} 日</span>` : ''}
              ${isToday ? '<span style="color:#86efac;margin-left:0.5rem;font-weight:700;">📌 今日の学習日</span>' : ''}
            </div>
          </div>
          <div style="display:flex; gap:0.3rem;">
            <button data-id="${p.id}" class="sp-edit-btn" aria-label="編集" title="編集" style="background:none; border:0; color:#a1a1aa; cursor:pointer; font-size:0.9rem;">✏️</button>
            ${p.status === 'active' ? `<button data-id="${p.id}" class="sp-diag-btn" aria-label="AI診断" title="AI が進捗を診断" style="background:none; border:0; color:#a78bfa; cursor:pointer; font-size:0.9rem;">🤖</button>` : ''}
            ${p.status === 'active' ? `<button data-id="${p.id}" data-status="completed" class="sp-status-btn" aria-label="完了にする" title="完了にする" style="background:none; border:0; color:#34d399; cursor:pointer; font-size:0.9rem;">✅</button>` : ''}
            <button data-id="${p.id}" class="sp-delete-btn" aria-label="削除" title="削除" style="background:none; border:0; color:#71717a; cursor:pointer; font-size:0.9rem;">🗑</button>
          </div>
        </div>
        ${spSapuri ? spSapuriHtml : minPct !== null && minPct !== undefined ? `
          <div style="margin-top:0.4rem;">
            <div style="display:flex; justify-content:space-between; font-size:0.72rem; color:#a1a1aa; margin-bottom:0.2rem;">
              <span>勉強時間 ${p.actual_minutes}/${p.target_minutes}分</span>
              <span style="color:${minPct >= dayPct ? '#86efac' : '#fca5a5'};">${minPct}% (経過 ${dayPct}%)</span>
            </div>
            <div style="background:rgba(255,255,255,0.05); border-radius:4px; height:6px; overflow:hidden; position:relative;">
              <div style="background:linear-gradient(90deg,#6366f1,#ec4899); height:100%; width:${Math.min(100, minPct)}%;"></div>
              <div style="position:absolute; top:0; left:${Math.min(100, dayPct)}%; width:1px; height:100%; background:#fbbf24;"></div>
            </div>
          </div>` : (p.actual_minutes > 0 || p.actual_pages > 0) ? `
          <div style="margin-top:0.4rem; font-size:0.75rem; color:#a1a1aa;">
            実績: ${p.actual_minutes}分${p.actual_pages ? ' / ' + p.actual_pages + 'p' : ''} <span style="font-size:0.7rem; color:#71717a;">(目標未設定)</span>
          </div>` : ''}
        ${pagePct !== null && pagePct !== undefined ? `
          <div style="margin-top:0.4rem;">
            <div style="display:flex; justify-content:space-between; font-size:0.72rem; color:#a1a1aa; margin-bottom:0.2rem;">
              <span>ページ ${p.actual_pages}/${p.target_pages}p</span>
              <span style="color:${pagePct >= dayPct ? '#86efac' : '#fca5a5'};">${pagePct}%</span>
            </div>
            <div style="background:rgba(255,255,255,0.05); border-radius:4px; height:6px; overflow:hidden;">
              <div style="background:linear-gradient(90deg,#10b981,#34d399); height:100%; width:${Math.min(100, pagePct)}%;"></div>
            </div>
          </div>` : ''}
        ${p.note ? `<div style="font-size:0.78rem; color:#d4d4d8; margin-top:0.4rem; padding:0.4rem 0.5rem; background:rgba(0,0,0,0.2); border-radius:6px;">${escapeHtml(p.note)}</div>` : ''}
      </div>`;
  }).join('');
  return `
    <div style="margin-bottom:1rem;">
      <div style="font-size:0.85rem; color:${accentColor}; font-weight:700; margin-bottom:0.5rem;">${label} (${plans.length})</div>
      ${cards}
    </div>`;
}

async function editStudyPlan(id) {
  // load existing plan, populate form (cache 優先 / Frontend M-5)
  try {
    let plan = _spLastPlans.find(p => String(p.id) === String(id));
    if (!plan) {
      const data = await slApiFetch('/api/study-plans/me');
      _spLastPlans = data.plans || [];
      plan = _spLastPlans.find(p => String(p.id) === String(id));
    }
    if (!plan) { alert('計画が見つかりません'); return; }
    document.getElementById('spTitle').value = plan.title;
    document.getElementById('spSubject').value = plan.subject;
    document.getElementById('spMaterial').value = plan.material || '';
    document.getElementById('spStart').value = plan.start_date;
    document.getElementById('spEnd').value = plan.end_date;
    document.getElementById('spTargetMin').value = plan.target_minutes || '';
    document.getElementById('spTargetPages').value = plan.target_pages || '';
    document.getElementById('spColor').value = plan.color || '#6366f1';
    document.getElementById('spNote').value = plan.note || '';
    // 📅 隔日学習計画: week_pattern を form に反映
    _setWeekPatternUI(plan.week_pattern || 'all');
    const wrap = document.getElementById('spFormWrap');
    wrap.dataset.editId = id;
    wrap.style.display = '';
    document.getElementById('spSaveBtn').textContent = '📝 計画を更新';
    wrap.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch (e) {
    alert('読み込みに失敗: ' + (e.message || ''));
  }
}

async function deleteStudyPlan(id) {
  if (!confirm('この計画を削除しますか？\n（一度削除すると元に戻せません）')) return;
  try {
    await slApiFetch(`/api/study-plans/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await loadMyStudyPlans();
  } catch (e) {
    alert('削除に失敗: ' + (e.message || ''));
  }
}

async function changeStudyPlanStatus(id, newStatus) {
  if (newStatus === 'completed' && !confirm('この計画を完了にしますか？')) return;
  try {
    await slApiFetch(`/api/study-plans/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ status: newStatus }),
    });
    await loadMyStudyPlans();
  } catch (e) {
    alert('変更に失敗: ' + (e.message || ''));
  }
}


// ==========================================================================
// 📨 メッセージ受信箱 (Phase 3 - 全生徒対象)
// ==========================================================================
let _msgPollTimer = null;

// ISO 文字列を JST 'YYYY-MM-DD HH:MM' に変換 (UTC 表示ズレ防止 / UX C-1)
function _fmtJstYMDHM(s) {
  if (!s) return '';
  try {
    const iso = String(s);
    const d = new Date(iso.endsWith('Z') || /[+-]\d\d:?\d\d$/.test(iso) ? iso : iso + 'Z');
    if (isNaN(d)) return String(s).slice(0, 16).replace('T', ' ');
    const fmt = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    return fmt.format(d).replace(/\//g, '-');
  } catch { return String(s).slice(0, 16).replace('T', ' '); }
}

function initMessages() {
  loadMyMessages();
  _initComposeUI();
  // 60秒に1回 unread count を polling (タブ非アクティブ時は停止)
  const startPoll = () => {
    if (_msgPollTimer) return;
    _msgPollTimer = setInterval(refreshUnreadBadge, 60000);
  };
  const stopPoll = () => {
    if (_msgPollTimer) { clearInterval(_msgPollTimer); _msgPollTimer = null; }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopPoll();
    else { startPoll(); refreshUnreadBadge(); }
  });
  if (!document.hidden) startPoll();
}

// ✏️ 送信フォーム初期化 (kokuritsu_nankan 受講生向け)
function _initComposeUI() {
  const composeBtn = document.getElementById('msgComposeBtn');
  const composeHint = document.getElementById('msgComposeHint');
  const composeForm = document.getElementById('msgComposeForm');
  const cancelBtn = document.getElementById('msgComposeCancel');
  const submitBtn = document.getElementById('msgComposeSubmit');
  const fileInput = document.getElementById('msgComposeFile');
  const fileNameLabel = document.getElementById('msgComposeFileName');
  if (!composeBtn || !composeForm) return;
  // 塾長との双方向メッセージは本クラス所属生徒のみ表示 (premium 等の有料プランでは非表示)
  const tryShow = (retries) => {
    const student = (window.AuthGuard && window.AuthGuard.getStudent && window.AuthGuard.getStudent()) || null;
    if (!student && retries > 0) { setTimeout(() => tryShow(retries - 1), 200); return; }
    if (_canUseTeacherMessaging(student)) {
      composeBtn.style.display = '';
      if (composeHint) composeHint.style.display = '';
    }
  };
  tryShow(10);
  if (!composeBtn._bound) {
    composeBtn._bound = true;
    composeBtn.addEventListener('click', () => {
      composeForm.style.display = '';
      composeBtn.style.display = 'none';
    });
  }
  if (cancelBtn && !cancelBtn._bound) {
    cancelBtn._bound = true;
    cancelBtn.addEventListener('click', () => {
      composeForm.style.display = 'none';
      composeBtn.style.display = '';
      _resetComposeForm();
    });
  }
  if (fileInput && !fileInput._bound) {
    fileInput._bound = true;
    fileInput.addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) { fileNameLabel.textContent = ''; return; }
      // 📎 写真は送るときに縮める (msg-attach.js) ので 10MB を超えても受ける。PDF などは 10MB まで
      const _MA = window.AJMsgAttach;
      const _isPhoto = !!(_MA && String(_MA.guessMime(f)).indexOf('image/') === 0 && _MA.guessMime(f) !== 'image/gif');
      if (_isPhoto) {
        if (f.size > _MA.RAW_IMAGE_MAX_BYTES) {
          fileNameLabel.textContent = `❌ 写真が大きすぎます (${(f.size/1024/1024).toFixed(1)} MB)。スクリーンショットにして送ってください`;
          fileNameLabel.style.color = '#fca5a5';
          fileInput.value = '';
          return;
        }
        fileNameLabel.textContent = `📎 ${f.name} (送るときに小さくします)`;
        fileNameLabel.style.color = '#86efac';
        return;
      }
      if (f.size > 10 * 1024 * 1024) {
        fileNameLabel.textContent = `❌ ファイルが大きすぎます (${(f.size/1024/1024).toFixed(1)} MB / 上限 10 MB)`;
        fileNameLabel.style.color = '#fca5a5';
        fileInput.value = '';
        return;
      }
      fileNameLabel.textContent = `📎 ${f.name} (${(f.size/1024).toFixed(1)} KB)`;
      fileNameLabel.style.color = '#86efac';
    });
  }
  if (submitBtn && !submitBtn._bound) {
    submitBtn._bound = true;
    submitBtn.addEventListener('click', _submitComposeMessage);
  }
}

function _resetComposeForm() {
  ['msgComposeSubject', 'msgComposeBody'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  const fileInput = document.getElementById('msgComposeFile');
  if (fileInput) fileInput.value = '';
  const fileLabel = document.getElementById('msgComposeFileName');
  if (fileLabel) { fileLabel.textContent = ''; }
  const status = document.getElementById('msgComposeStatus');
  if (status) status.textContent = '';
}

async function _submitComposeMessage() {
  const subject = (document.getElementById('msgComposeSubject').value || '').trim();
  let body = (document.getElementById('msgComposeBody').value || '').trim();
  const fileInput = document.getElementById('msgComposeFile');
  const file = fileInput && fileInput.files && fileInput.files[0];
  if (!body && file) body = '（写真・ファイルを送ります）';   // 2枚目以降は本文なしで送れるように
  const submitBtn = document.getElementById('msgComposeSubmit');
  const status = document.getElementById('msgComposeStatus');
  if (submitBtn.disabled) return;  // 二重送信防止
  if (!body) {
    status.innerHTML = '<span style="color:#fca5a5;">本文を入力してください</span>';
    return;
  }
  // 📎 2026-12-18 写真が送れない件: 写真は縮めて JPEG にし、添付つきは Railway に直接送る (msg-attach.js の冒頭に経緯)。
  //   msg-attach.js が読めない端末だけ、前の作り (そのまま base64・10MB まで) で送る。
  const MA = window.AJMsgAttach;
  if (file && !MA && file.size > 10 * 1024 * 1024) {
    status.innerHTML = '<span style="color:#fca5a5;">添付ファイルは 10 MB まで</span>';
    return;
  }
  submitBtn.disabled = true;
  const orig = submitBtn.textContent;
  submitBtn.textContent = '⏳ 送信中...';
  status.innerHTML = '<span style="color:#a1a1aa;">送信中...</span>';
  const payload = { subject: subject || undefined, body };
  if (file) {
    try {
      if (MA) {
        // 送り先を先に決める (Railway 直に届かず Vercel の中継で送るときは、写真をもっと小さくする)
        const viaRelay = (await _slPickLongBase()) === SL_API_BASE;
        const att = await MA.prepare(file, {
          viaRelay,
          onStatus: (t) => { status.innerHTML = `<span style="color:#a1a1aa;">${escapeHtml(t)}</span>`; },
        });
        payload.attachment_filename = att.filename;
        payload.attachment_mime = att.mime;
        payload.attachment_data_b64 = att.data_b64;
        status.innerHTML = '<span style="color:#a1a1aa;">送信中...</span>';
      } else {
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(new Error('ファイル読込失敗'));
          reader.readAsDataURL(file);
        });
        payload.attachment_filename = file.name;
        payload.attachment_mime = file.type || 'application/octet-stream';
        payload.attachment_data_b64 = String(dataUrl).split(',')[1] || '';
      }
    } catch (e) {
      const t = MA ? MA.errorText(e) : ('ファイル読込失敗: ' + (e.message || ''));
      status.innerHTML = `<span style="color:#fca5a5;">❌ ${escapeHtml(t)}</span>`;
      submitBtn.disabled = false; submitBtn.textContent = orig; return;
    }
  }
  let r;
  const stopSlow = (file && MA && MA.slowNotice) ? MA.slowNotice((t) => { status.innerHTML = `<span style="color:#a1a1aa;">${escapeHtml(t)}</span>`; }) : () => {};
  try {
    // 添付つきは Vercel の中継を通さない (大きな本文は 1〜1.5MB で 502 になる) → longApi で Railway に直接
    r = await slApiFetch('/api/student/messages/send', Object.assign({
      method: 'POST',
      body: JSON.stringify(payload),
    }, file ? { longApi: true, timeoutMs: 120000 } : {}));
    stopSlow();
  } catch (e) {
    stopSlow();
    const t = MA ? MA.errorText(e) : ('送信失敗: ' + (e.message || ''));
    status.innerHTML = `<span style="color:#fca5a5;">❌ ${escapeHtml(t)}</span>`;
    submitBtn.disabled = false;
    submitBtn.textContent = orig;
    return;
  }
  _resetComposeForm();   // ★先に空にする (後だと届いた表示まで消える)
  status.innerHTML = `<span style="color:#86efac;">✅ ${escapeHtml((r && r.info) || '送信完了')}${file ? ' 2枚目があれば、もう一度「塾長にメッセージ送信」から送れます。' : ''}</span>`;
  submitBtn.disabled = false;
  submitBtn.textContent = orig;
  // フォームを閉じて受信箱を再読込
  setTimeout(() => {
    document.getElementById('msgComposeForm').style.display = 'none';
    const cb = document.getElementById('msgComposeBtn');
    if (cb) cb.style.display = '';
    loadMyMessages();
  }, 1200);
}

async function refreshUnreadBadge() {
  try {
    const data = await slApiFetch('/api/messages/me/unread-count');
    updateUnreadBadge(data.unread_count || 0);
  } catch (e) { /* silent */ }
}

function updateUnreadBadge(count) {
  // 📌 コーチカード直下の「要対応」にも出す (メッセージ欄は最下部で気づけないため・2026-09-09)
  try {
    if (window.AJ_TODO) {
      AJ_TODO.set('messages', count > 0 ? { label: '📨 塾長からメッセージ ' + (count > 99 ? '99+' : count) + ' 件', target: 'messagesSection', order: 2 } : null);
    }
  } catch (_) { /* noop */ }
  const badge = document.getElementById('msgUnreadBadge');
  if (!badge) return;
  if (count > 0) {
    badge.textContent = count > 99 ? '99+' : count;
    badge.style.display = '';
  } else {
    badge.style.display = 'none';
  }
}

function _msgApplyMath(rootEl, rawText) {
  // ★単独の $ は区切りにしない (「$20 と $30」のようなふつうの文を数式にしない)
  if (!rootEl || !/\$\$|\\\(|\\\[/.test(rawText || '')) return;
  let tries = 0;
  const run = () => {
    if (typeof window.renderMathInElement !== 'function') return false;
    try {
      window.renderMathInElement(rootEl, {
        delimiters: [
          { left: '$$', right: '$$', display: true },
          { left: '\\[', right: '\\]', display: true },
          { left: '\\(', right: '\\)', display: false },
        ],
        throwOnError: false, errorColor: '#f87171', strict: 'ignore', trust: false,
      });
    } catch (e) { /* 描けなくても素のテキストで読める */ }
    return true;
  };
  if (run()) return;
  const id = setInterval(() => { tries++; if (run() || tries > 20) clearInterval(id); }, 200);
}

async function loadMyMessages() {
  const list = document.getElementById('msgList');
  if (!list) return;
  list.innerHTML = '<div style="text-align:center; color:#71717a; padding:1rem;">📨 読み込み中...</div>';
  try {
    const data = await slApiFetch('/api/messages/me?limit=50');
  _msgsLoadedAt = Date.now(); _msgsDlTtl = (data && data.dl_ttl_seconds) || 1800;   // 📎 open_url のトークン期限判定用
    const msgs = data.messages || [];
    updateUnreadBadge(data.unread_count || 0);
    if (!msgs.length) {
      list.innerHTML = '<div style="text-align:center; color:#71717a; padding:1.5rem; background:rgba(0,0,0,0.2); border-radius:10px;">📭 メッセージはまだありません</div>';
      return;
    }
    list.innerHTML = msgs.map(m => {
      const isOut = m.direction === 'out';
      const unreadBorder = m.is_unread ? 'border-left:4px solid #ec4899;'
        : (isOut ? 'border-left:4px solid rgba(167,139,250,0.5);' : 'border-left:4px solid rgba(255,255,255,0.05);');
      const dotBadge = m.is_unread ? '<span class="msg-unread-dot" style="display:inline-block; width:8px; height:8px; background:#ec4899; border-radius:50%; margin-right:0.4rem; vertical-align:middle;"></span>' : '';
      const dirBadge = isOut
        ? '<span style="background:rgba(167,139,250,0.2); color:#c4b5fd; padding:0.1rem 0.5rem; border-radius:4px; font-size:0.7em; margin-right:0.4rem; vertical-align:middle;">📤 送信済</span>'
        : '';
      const att = m.attachment;
      const attBlock = att
        ? `<div class="msg-attachment" style="margin-top:0.5rem; padding:0.5rem 0.7rem; background:rgba(0,0,0,0.3); border-radius:6px; display:flex; justify-content:space-between; align-items:center; gap:0.5rem;">
            <span style="font-size:0.8rem; color:#cbd5e1;">📎 ${escapeHtml(att.filename)} <span style="color:#71717a; font-size:0.85em;">(${Math.round((att.size||0)/1024)} KB)</span></span>
            ${att.open_url
              /* 📎 [file-open-link 2026-09-04] fetch→blob→<a download> は iPhone/LINE 内ブラウザで開けないことがある。
                 短命トークン付きの普通のリンクを新しいタブで開く (端末の PDF ビューアで確実に開く)。 */
              ? `<a href="${escapeHtml(apiBaseForFiles() + att.open_url)}" target="_blank" rel="noopener" class="msg-att-open" data-msg-id="${m.id}" style="background:rgba(99,102,241,0.25); color:#c7d2fe; border:0; padding:0.3rem 0.7rem; border-radius:6px; cursor:pointer; font-size:0.78rem; font-weight:700; text-decoration:none;">${fileOpenLabel(att.mime)}</a>`
              : `<button type="button" data-msg-id="${m.id}" class="msg-att-dl" style="background:rgba(99,102,241,0.25); color:#c7d2fe; border:0; padding:0.3rem 0.7rem; border-radius:6px; cursor:pointer; font-size:0.78rem; font-weight:700;">⬇️ ダウンロード</button>`}
          </div>`
        : '';
      return `
        <div data-msg-id="${m.id}" data-unread="${m.is_unread ? '1' : '0'}" class="msg-item" style="background:rgba(255,255,255,0.04); ${unreadBorder} border-radius:8px; padding:0.85rem; margin-bottom:0.6rem; cursor:pointer;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.3rem;">
            <div style="font-weight:700; color:#c7d2fe; font-size:0.9rem;">${dotBadge}${dirBadge}${escapeHtml(m.subject || 'お知らせ')}</div>
            <div style="font-size:0.72rem; color:#71717a;">${escapeHtml(_fmtJstYMDHM(m.created_at))}</div>
          </div>
          <div class="msg-body" style="font-size:0.85rem; color:#d4d4d8; white-space:pre-wrap; max-height:3em; overflow:hidden; text-overflow:ellipsis; transition:max-height 0.3s;">${escapeHtml(m.body)}</div>
          ${attBlock}
        </div>`;
    }).join('');
    // 🧮 [動画の質問 2026-12-03] メッセージ本文の数式 (\\(…\\)・\\[…\\]・$$…$$) を KaTeX で表示 (escapeHtml のあと)。
    //   区切りがある本文だけ・裸の数式の自動の囲み (wrapBareMath) は使わない (ふつうの文の ≥ などを変えない)。
    _msgApplyMath(list, msgs.map(m => m.body || '').join('\n'));
    // 📎 [file-open-link] 「開く」リンク: 行の展開/既読化に伝播させない。トークン期限 (30分) が近ければ
    //   一覧を取り直して新しいリンクで開く (期限切れの URL に飛ぶと生のエラー文が出るため)。
    list.querySelectorAll('a.msg-att-open').forEach(a => {
      a.addEventListener('click', async (e) => {
        e.stopPropagation();
        const stale = !_msgsLoadedAt || (Date.now() - _msgsLoadedAt) > (_msgsDlTtl - 120) * 1000;
        if (!stale) return;   // 期限内: リンクの通常動作 (新しいタブ) に任せる
        e.preventDefault();
        const id = a.getAttribute('data-msg-id');
        // Safari は「通信を待った後の window.open」を止めるので、先にタブを開いてから URL を入れる
        let tab = null;
        try { tab = window.open('', '_blank'); } catch (_eo) { tab = null; }
        if (tab) { try { tab.document.write('<p style="font-family:sans-serif; padding:1.5rem;">📄 ファイルを準備中…</p>'); } catch (_ew) {} }
        try {
          const data = await slApiFetch('/api/messages/me?limit=50');
          _msgsLoadedAt = Date.now(); _msgsDlTtl = (data && data.dl_ttl_seconds) || 1800;
          // 取り直したトークンで一覧の全リンクを張り直す (押した1本だけ直すと他の添付が古いURLのまま残る)
          const byId = {};
          ((data && data.messages) || []).forEach(x => { if (x.attachment && x.attachment.open_url) byId[String(x.id)] = x.attachment.open_url; });
          list.querySelectorAll('a.msg-att-open').forEach(x => {
            const u = byId[String(x.getAttribute('data-msg-id'))];
            if (u) x.href = apiBaseForFiles() + u;
          });
          const url = byId[String(id)];
          if (!url) throw new Error('not found');
          if (tab) { tab.location = a.href; } else { location.assign(a.href); }
        } catch (_e) {
          if (tab) { try { tab.close(); } catch (_ec) {} }
          alert('ファイルを開けませんでした。ページを再読み込みしてもう一度お試しください');
        }
      });
    });
    // 添付 DL ボタン bind (クリックの bubble を止めて行展開と分離)
    list.querySelectorAll('button.msg-att-dl').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-msg-id');
        const orig = btn.textContent;
        btn.disabled = true;
        btn.textContent = '⏳ 取得中...';
        try {
          const apiBase = (window.location.origin.includes(':8090') || window.location.origin.includes('localhost:8090'))
            ? 'http://localhost:8000' : window.location.origin;
          const token = (window.AuthGuard && window.AuthGuard.getToken && window.AuthGuard.getToken()) || localStorage.getItem('ai_juku_session_token');
          const r = await fetch(apiBase + `/api/messages/me/${encodeURIComponent(id)}/attachment`, {
            headers: { 'Authorization': 'Bearer ' + token },
          });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const blob = await r.blob();
          // Content-Disposition から filename を抽出
          const cd = r.headers.get('content-disposition') || '';
          let fn = 'attachment';
          const m1 = cd.match(/filename\*=UTF-8''([^;]+)/i);
          if (m1) { try { fn = decodeURIComponent(m1[1]); } catch {} }
          else { const m2 = cd.match(/filename="?([^";]+)/i); if (m2) fn = m2[1]; }
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url; a.download = fn; document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1500);
        } catch (e) {
          alert('ダウンロード失敗: ' + (e.message || e));
        } finally {
          btn.disabled = false;
          btn.textContent = orig;
        }
      });
    });
    list.querySelectorAll('.msg-item').forEach(el => {
      el.addEventListener('click', async () => {
        const body = el.querySelector('.msg-body');
        const expanded = el.dataset.expanded === '1';
        if (expanded) {
          body.style.maxHeight = '3em';
          el.dataset.expanded = '0';
        } else {
          body.style.maxHeight = '60em';
          el.dataset.expanded = '1';
          // 既読化
          if (el.dataset.unread === '1') {
            const id = el.getAttribute('data-msg-id');
            try {
              await slApiFetch(`/api/messages/me/${encodeURIComponent(id)}/read`, { method: 'POST' });
              el.dataset.unread = '0';
              el.style.borderLeft = '4px solid rgba(255,255,255,0.05)';
              const dot = el.querySelector('.msg-unread-dot');
              if (dot) dot.remove();
              await refreshUnreadBadge();
            } catch (e) { /* silent */ }
          }
        }
      });
    });
  } catch (e) {
    console.error('loadMyMessages failed:', e);
    list.innerHTML = `<div style="text-align:center; color:#fca5a5; padding:1rem;">⚠️ メッセージ読み込み失敗 (${escapeHtml(e.message || '')}) <button id="msgRetryBtn" style="margin-left:0.5rem; background:rgba(99,102,241,0.2); border:0; color:#c7d2fe; padding:0.3rem 0.6rem; border-radius:6px; cursor:pointer;">再試行</button></div>`;
    const retryBtn = document.getElementById('msgRetryBtn');
    if (retryBtn) retryBtn.addEventListener('click', loadMyMessages);
  }
}


// ==========================================================================
// 📩 コース申込問い合わせ (一般生徒の CTA ボタン)
// ==========================================================================
function bindCourseInquiryButtons(scope) {
  const root = scope || document;
  root.querySelectorAll('.course-inquiry-btn').forEach(btn => {
    if (btn._inquiryBound) return;
    btn._inquiryBound = true;
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const course = btn.getAttribute('data-course') || 'kokuritsu_nankan';
      const source = btn.getAttribute('data-source') || '';
      const msgEl = btn.parentElement.querySelector('.course-inquiry-msg');
      // 確認ダイアログ (誤タップ防止)
      const noteRaw = prompt('塾長への伝言があれば入力してください (任意・最大500文字)\n\n空欄のまま OK で送信できます。', '');
      if (noteRaw === null) return; // キャンセル
      btn.disabled = true;
      const originalText = btn.textContent;
      btn.textContent = '送信中...';
      try {
        const data = await slApiFetch('/api/student/course-inquiry', {
          method: 'POST',
          body: JSON.stringify({ course, note: (noteRaw || ('mypage:' + source)).trim() }),
        });
        if (msgEl) {
          msgEl.innerHTML = `<span style="color:#86efac;">✅ ${escapeHtml(data.message || 'お問い合わせを受け付けました')}</span>`;
        }
        btn.textContent = '✅ 送信済み';
        btn.style.background = 'rgba(134,239,172,0.2)';
        btn.style.color = '#86efac';
        btn.style.boxShadow = 'none';
        // refresh unread badge (確認 message が届いた)
        if (typeof refreshUnreadBadge === 'function') refreshUnreadBadge();
      } catch (e) {
        if (msgEl) msgEl.innerHTML = `<span style="color:#fca5a5;">❌ ${escapeHtml(e.message || '送信に失敗しました')}</span>`;
        btn.disabled = false;
        btn.textContent = originalText;
      }
    });
  });
}


// ==========================================================================
// 🎓 合格カリキュラム (Phase 4 - 国公立難関大学コース限定 / 難関私立も対象)
// ==========================================================================
function initCurriculum() {
  // 🚨 2026-05-13 塾長指示「絶対に消えない」: section の display は **絶対に none にしない**。
  const section = document.querySelector('.curriculum-section');
  if (section) section.style.display = '';  // 初期から表示
  const tryInit = (retries) => {
    const student = (window.AuthGuard && window.AuthGuard.getStudent && window.AuthGuard.getStudent()) || null;
    if (!student) {
      // ⚠️ auth pending: hide しない (元 HTML のまま polling 継続)
      if (retries > 0) setTimeout(() => tryInit(retries - 1), 200);
      return;
    }
    if (typeof student.course === 'undefined' && retries > 0) {
      setTimeout(() => tryInit(retries - 1), 200);
      return;
    }
    if (!_canUseStudyMgmt(student)) {
      if (section) {
        section.style.display = '';
        section.innerHTML = `
          <div class="section-title"><h2>🎓 合格カリキュラム <span style="font-size:0.65em;background:linear-gradient(135deg,#fbbf24,#ec4899);-webkit-background-clip:text;-webkit-text-fill-color:transparent;font-weight:800;">プレミアム限定</span></h2></div>
          <div style="padding:1.2rem; background:rgba(251,191,36,0.06); border:1px dashed rgba(251,191,36,0.35); border-radius:12px; text-align:center;">
            <div style="font-size:2.5rem; margin-bottom:0.5rem;">🎓</div>
            <div style="color:#fbbf24; font-weight:700; font-size:1.05rem; margin-bottom:0.5rem;">入試日から逆算した合格までの全体ロードマップ</div>
            <p style="color:#a1a1aa; font-size:0.88rem; margin:0.5rem 0 1rem 0;">AI が入試日から逆算して 4-6 フェーズに分割し、教材・期間・マイルストーンを自動提案。プレミアムプラン以上で利用可能です。</p>
            <button type="button" class="course-inquiry-btn" data-course="kokuritsu_nankan" data-source="curriculum" style="display:inline-block; padding:0.85rem 1.5rem; background:linear-gradient(135deg,#fbbf24,#ec4899); color:#fff; border:0; border-radius:10px; font-weight:700; font-size:0.95rem; cursor:pointer; box-shadow:0 4px 12px rgba(236,72,153,0.3);">⭐ プレミアムにアップグレード</button>
            <div class="course-inquiry-msg" style="margin-top:0.7rem; font-size:0.82rem;"></div>
          </div>`;
        bindCourseInquiryButtons(section);
      }
      return;
    }
    if (section) section.style.display = '';
    bindCurriculumButtons();
    // ☁️ 下書き復元は一覧の取得後 (確定済みと同じ内容かを _cuLastList で照合するため)
    Promise.resolve(loadMyCurricula()).then(restoreCurriculumDraft, restoreCurriculumDraft);
  };
  tryInit(10);
}

let _cuLastList = [];
let _cuLastPreview = null;

// ==========================================================================
// ☁️ 2026-08-04 [curriculum-draft] AI 生成したのに消える問題の根治
//
//   /api/curricula/ai-generate は仕様どおり DB に保存せず、生成結果は _cuLastPreview
//   (ブラウザのメモリ変数) にしか無かった。生徒が緑の「✅ このカリキュラムで保存する」を
//   押す前にリロード / 画面移動 / タブを閉じると、15〜40 秒待った結果が跡形もなく消える。
//   塾長報告「カリキュラムが毎回リセットされる」の原因のひとつ (稼働生徒 100 名超が
//   利用資格を持つのに curricula の実データが 13 行しか無かったのはこの取りこぼし)。
//   → 生成した時点でサーバに下書きとして置き、次に開いたときに復元する。
//     確定保存 (POST /api/curricula) が成功したら下書きは削除する。
// ==========================================================================
const CU_DRAFT_KIND = 'curriculum_draft';

function _cuSaveDraft(preview) {
  return slApiFetch('/api/student-state/' + CU_DRAFT_KIND, {
    method: 'PUT', body: JSON.stringify({ payload: preview }),
  }).then(() => true).catch(e => { console.warn('[curriculum] 下書き保存に失敗:', e); return false; });
}
// 確定保存の直後に呼ぶ。1 回だけ再試行する (取りこぼすと次回「未保存が残っています」の誤表示になる)
function _cuDeleteDraft() {
  const del = () => slApiFetch('/api/student-state/' + CU_DRAFT_KIND, { method: 'DELETE' });
  return del().then(() => true).catch(() => del().then(() => true).catch(() => false));
}
function _cuLoadDraft() {
  return slApiFetch('/api/student-state/' + CU_DRAFT_KIND)
    .then(d => (d && d.payload && typeof d.payload === 'object') ? d.payload : null)
    .catch(() => null);
}

// 前回 AI 生成したが確定保存しなかった下書きを、生成直後と同じプレビュー UI で復元する。
// ⚠️ 失敗は全部握り潰す (カリキュラム section の他の描画を巻き込まない)
async function restoreCurriculumDraft() {
  try {
    const draft = await _cuLoadDraft();
    if (!draft || !Array.isArray(draft.phases) || !draft.phases.length) return;
    const wrap = document.getElementById('cuAiWrap');
    const previewEl = document.getElementById('cuAiPreview');
    const msg = document.getElementById('cuAiMsg');
    if (!wrap || !previewEl) return;
    // ⚠️ ここで「同じ志望校・同じ日付の確定済みがあるから下書きは不要」と自動削除しないこと。
    //   同じ志望校・同じ日で条件だけ変えて作り直すのは普通の使い方で、その 15〜40 秒の
    //   生成結果を無言で捨てることになる (= 今回直している事象そのもの。2周目 review 指摘)。
    //   確定時の DELETE 取りこぼしで下書きが残った場合は「未保存が残っています」が出るが、
    //   生徒は破棄ボタンを押せるし、万一 2 行できても一覧から 🗑 で消せる。
    // ★描画を先に組み立ててから UI を開く。逆順だと、壊れた下書き (サーバは payload の
    //   中身を検査しないので materials が配列でない等があり得る) で描画が throw したとき、
    //   「未保存が残っています」の文言だけが出て保存ボタンも破棄ボタンも無い行き止まりになる
    const html = renderCurriculumPreview(draft)
      + '<button id="cuDraftDiscardBtn" type="button" style="width:100%; margin-top:0.4rem; padding:0.5rem;'
      + ' background:rgba(239,68,68,0.12); color:#fca5a5; border:1px solid rgba(239,68,68,0.3);'
      + ' border-radius:8px; font-size:0.8rem; cursor:pointer;">🗑 この下書きを破棄する</button>';
    // 生成直後と同じ状態にする (保存ボタンがそのまま _cuLastPreview を確定保存する)
    _cuLastPreview = draft;
    wrap.style.display = '';
    if (msg) {
      msg.style.color = '#fbbf24';
      msg.textContent = '⚠️ 前回つくった「未保存」のカリキュラムが残っています。内容を確認して「✅ このカリキュラムで保存する」を押すと確定します。';
    }
    previewEl.innerHTML = html;
    const saveBtn = document.getElementById('cuPreviewSaveBtn');
    if (saveBtn) saveBtn.addEventListener('click', saveCurriculumFromPreview);
    const discardBtn = document.getElementById('cuDraftDiscardBtn');
    if (discardBtn) discardBtn.addEventListener('click', async () => {
      if (!confirm('この下書きを破棄します。よろしいですか？')) return;
      await _cuDeleteDraft();
      _cuLastPreview = null;
      previewEl.innerHTML = '';
      if (msg) msg.textContent = '';
      wrap.style.display = 'none';
    });
  } catch (e) { console.warn('[curriculum] 下書き復元に失敗:', e); }
}

function bindCurriculumButtons() {
  // 📚 マイ参考書 UI (カリキュラム生成フォーム内・塾長指示 2026-05-14)
  // 学習計画タブを開いてない生徒でも、カリキュラム生成画面から直接登録できるよう init
  initMyMaterials('cum');
  loadMyMaterials();
  const toggleBtn = document.getElementById('cuToggleAiBtn');
  const cancelBtn = document.getElementById('cuAiCancelBtn');
  const submitBtn = document.getElementById('cuAiGenSubmit');
  if (toggleBtn && !toggleBtn._cuBound) {
    toggleBtn.addEventListener('click', () => {
      const w = document.getElementById('cuAiWrap');
      const isOpen = w.style.display !== 'none';
      w.style.display = isOpen ? 'none' : '';
      if (!isOpen) {
        // default values
        const today = _slJstDate(0);
        if (!document.getElementById('cuAiStart').value) document.getElementById('cuAiStart').value = today;
        if (!document.getElementById('cuAiDailyMin').value) document.getElementById('cuAiDailyMin').value = '60';
      }
    });
    toggleBtn._cuBound = true;
  }
  if (cancelBtn && !cancelBtn._cuBound) {
    cancelBtn.addEventListener('click', () => { document.getElementById('cuAiWrap').style.display = 'none'; });
    cancelBtn._cuBound = true;
  }
  if (submitBtn && !submitBtn._cuBound) {
    submitBtn.addEventListener('click', generateCurriculumWithAi);
    submitBtn._cuBound = true;
  }

  // 🗓 2026-05-30: 曜日別カスタマイズ toggle + 自動計算
  const dowToggle = document.getElementById('cuToggleByDowBtn');
  if (dowToggle && !dowToggle._cuBound) {
    dowToggle.addEventListener('click', () => {
      const wrap = document.getElementById('cuByDowWrap');
      const arrow = document.getElementById('cuToggleByDowArrow');
      const isOpen = wrap.style.display !== 'none';
      wrap.style.display = isOpen ? 'none' : 'block';
      if (arrow) arrow.textContent = isOpen ? '▼' : '▲';
      if (!isOpen) {
        // 開いた時に既存の daily_minutes でプリフィル (空欄のみ)
        const daily = parseInt(document.getElementById('cuAiDailyMin').value, 10) || 60;
        for (let i = 1; i <= 7; i++) {
          const el = document.getElementById('cuDow' + i);
          if (el && !el.value) el.value = (i >= 6 ? Math.min(daily * 2, 720) : daily); // 土日は 2 倍を提案
        }
        _cuRecalcDowTotal();
      }
    });
    dowToggle._cuBound = true;
  }
  // 各 input 変更で自動計算
  for (let i = 1; i <= 7; i++) {
    const el = document.getElementById('cuDow' + i);
    if (el && !el._cuBound) {
      el.addEventListener('input', _cuRecalcDowTotal);
      el._cuBound = true;
    }
  }
  // リセット (均等に戻す) ボタン
  const clearBtn = document.getElementById('cuDowClearBtn');
  if (clearBtn && !clearBtn._cuBound) {
    clearBtn.addEventListener('click', () => {
      for (let i = 1; i <= 7; i++) {
        const el = document.getElementById('cuDow' + i);
        if (el) el.value = '';
      }
      document.getElementById('cuByDowWrap').style.display = 'none';
      const arrow = document.getElementById('cuToggleByDowArrow');
      if (arrow) arrow.textContent = '▼';
    });
    clearBtn._cuBound = true;
  }
}

function _cuRecalcDowTotal() {
  let total = 0;
  let filled = 0;
  for (let i = 1; i <= 7; i++) {
    const el = document.getElementById('cuDow' + i);
    const n = el ? parseInt(el.value, 10) : NaN;
    if (!isNaN(n) && n >= 0) { total += Math.min(n, 720); filled++; }
  }
  const totalEl = document.getElementById('cuDowWeekTotal');
  const avgEl = document.getElementById('cuDowDailyAvg');
  if (totalEl) totalEl.textContent = String(total);
  if (avgEl) avgEl.textContent = String(filled > 0 ? Math.round(total / 7) : 0);
}

async function generateCurriculumWithAi() {
  const btn = document.getElementById('cuAiGenSubmit');
  const msg = document.getElementById('cuAiMsg');
  const previewEl = document.getElementById('cuAiPreview');
  if (!btn || btn.disabled) return;
  const univ = document.getElementById('cuAiUniv').value.trim();
  const faculty = document.getElementById('cuAiFaculty').value.trim();
  const start = document.getElementById('cuAiStart').value;
  const exam = document.getElementById('cuAiExam').value;
  const dailyMin = parseInt(document.getElementById('cuAiDailyMin').value, 10) || 60;
  const baseline = document.getElementById('cuAiBaseline').value.trim();

  if (!univ) { msg.style.color = '#fca5a5'; msg.textContent = '志望校は必須です'; return; }
  if (!exam) { msg.style.color = '#fca5a5'; msg.textContent = '入試日は必須です'; return; }
  if (start && exam <= start) { msg.style.color = '#fca5a5'; msg.textContent = '入試日は開始日より後である必要があります'; return; }

  // 🗓 2026-05-30: 曜日別カスタマイズが有効なら weekly_minutes 配列を送信
  let weeklyMinutes = null;
  const byDowWrap = document.getElementById('cuByDowWrap');
  if (byDowWrap && byDowWrap.style.display !== 'none') {
    const _wm = [];
    let _hasAny = false;
    for (let i = 1; i <= 7; i++) {
      const _v = document.getElementById('cuDow' + i);
      const _n = _v ? parseInt(_v.value, 10) : NaN;
      if (!isNaN(_n) && _n >= 0) { _wm.push(Math.min(_n, 720)); _hasAny = true; }
      else _wm.push(dailyMin);  // 空欄は daily_minutes で補完
    }
    if (_hasAny) weeklyMinutes = _wm;
  }

  btn.disabled = true; btn.textContent = '🤖 AI 生成中... (30秒〜数分)';
  msg.style.color = '#c4b5fd'; msg.textContent = '🤖 入試日から逆算してフェーズ分割しています...';
  previewEl.innerHTML = '';
  try {
    const data = await slApiFetch('/api/curricula/ai-generate', {
      method: 'POST',
      timeoutMs: SL_CURRICULUM_AI_TIMEOUT_MS,
      longApi: true,
      body: JSON.stringify({
        target_university: univ,
        target_faculty: faculty || undefined,
        exam_date: exam,
        start_date: start || undefined,
        daily_minutes: dailyMin,
        weekly_minutes: weeklyMinutes || undefined,
        baseline_note: baseline || undefined,
      }),
    });
    const preview = data.preview;
    _cuLastPreview = preview;
    if (!preview || !preview.phases || !preview.phases.length) throw new Error('AI が phases を返しませんでした');
    msg.style.color = '#86efac'; msg.textContent = `✅ ${preview.phases.length} フェーズの合格カリキュラムを生成しました (プレビュー → 保存ボタンで確定)`;
    previewEl.innerHTML = renderCurriculumPreview(preview);
    document.getElementById('cuPreviewSaveBtn').addEventListener('click', saveCurriculumFromPreview);
    // ☁️ 2026-08-04: 「保存」を押す前に画面を離れても消えないよう、この時点で下書きを預ける。
    //   await しない (保存ボタンはもう押せる状態にしておく = 生徒を待たせない)
    _cuSaveDraft(preview);
  } catch (e) {
    msg.style.color = '#fca5a5';
    msg.textContent = '❌ ' + (e.message || '生成失敗');
    // 🔧 2026-05-14 塾長指示: 503 (AI 生成失敗) 時に「もう一度試す」ボタンを即提示
    // 単発失敗は AI 一時的不調が主因 → リトライで多くは解消
    const isRetryable = e && e.status === 503;
    if (isRetryable && previewEl) {
      previewEl.innerHTML = `
        <div style="margin-top:0.6rem; padding:0.8rem; background:rgba(251,113,133,0.08); border:1px solid rgba(251,113,133,0.3); border-radius:8px; text-align:center;">
          <p style="margin:0 0 0.5rem 0; font-size:0.85rem; color:#fda4af;">AI が一時的に応答できませんでした。再試行で多くは解消されます。</p>
          <button id="cuRetryBtn" type="button" style="padding:0.55rem 1.2rem; background:linear-gradient(135deg,#a78bfa,#ec4899); border:0; border-radius:8px; color:#fff; font-weight:700; font-size:0.85rem; cursor:pointer;">↻ もう一度試す</button>
        </div>`;
      const retryBtn = document.getElementById('cuRetryBtn');
      if (retryBtn) retryBtn.addEventListener('click', () => { previewEl.innerHTML = ''; generateCurriculumWithAi(); });
    }
  } finally {
    btn.disabled = false; btn.textContent = '✨ カリキュラムを生成する';
  }
}

// 📺 2026-10-10 スタサプ段階 A: 表示してよいのはサーバがカタログで検査した sapuri から作った「講座名 第a〜b講」だけ。
//   sapuri (正典) の無い旧形式の文字列 (架空の講座名・AI が書いた名前・古い下書き) は出さない。対象外の生徒はサーバが空にする。
//   📺 見た回 (2026-10-10): サーバが範囲ごとの「見た x / y 講」(sapuri_progress・sapuri と同じ並び) を返したら各ラベルに足す
//   (読むときだけの値・保存しない)。数が合わない・値が数でないときは足さない。
function _cuSapuriLabels(p) {
  if (!p || !Array.isArray(p.sapuri) || !p.sapuri.length || !Array.isArray(p.sapuri_lectures)) return [];
  const prog = (Array.isArray(p.sapuri_progress) && p.sapuri_progress.length === p.sapuri.length
    && p.sapuri.length === p.sapuri_lectures.length) ? p.sapuri_progress : null;
  return p.sapuri_lectures.map((m, i) => {
    if (typeof m !== 'string' || !m) return '';
    const g = prog ? prog[i] : null;
    const w = g ? Number(g.watched_count) : NaN, t = g ? Number(g.total) : NaN;
    return (Number.isFinite(w) && Number.isFinite(t) && t > 0) ? `${m}（見た ${w} / ${t} 講）` : m;
  }).filter(Boolean);
}

// 📺 2026-10-10 スタサプ段階 B: サーバが照合した「その弱点の回」(rec) の表示。rec の形:
//   {course_name, lessons:[{seq, title}], to_seq, label, matched_by}。表示用 (TOP3・週次) は lessons が 1 講、
//   AI 弱点プリントの rec は lessons が全部・講座だけ (Tier 3) なら lessons が空。to_seq は講番号が続くときだけ (null = 範囲なし)。
//   ★題名を出してよいのは「その生徒に推薦した回」だけ (D1)。サーバが対象外の生徒には rec を返さないので、ここは来たものだけ出す。
//   mypage.html の TOP3 カード・週次プリント (表示・印刷) もこの 2 つを使う (window に公開)。
// 最初の講から講番号が 1 つずつ続く範囲の最後 (2 講以上続くときだけ。飛び飛び [12, 30] は null)。サーバの _sapuri_run_end と同じ。
function _sapuriRunEnd(ls) {
  if (!ls.length) return null;
  const a = Number(ls[0].seq);
  let end = a;
  for (let i = 1; i < ls.length; i++) {
    if (Number(ls[i].seq) !== end + 1) break;
    end += 1;
  }
  return end > a ? end : null;
}
function sapuriRecParts(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const course = String(rec.course_name == null ? '' : rec.course_name).trim();
  if (!course) return null;
  const ls = (Array.isArray(rec.lessons) ? rec.lessons : [])
    .filter(l => l && typeof l === 'object' && Number.isFinite(Number(l.seq)));
  if (!ls.length) return { course, seq: null, title: '', toSeq: null };
  const a = Number(ls[0].seq);
  // to_seq はサーバが「講番号が続くときだけ」入れる (null = 範囲なし)。キーが無い旧形式は lessons の連続部分から
  let to = ('to_seq' in rec)
    ? ((rec.to_seq != null && Number.isFinite(Number(rec.to_seq))) ? Number(rec.to_seq) : null)
    : _sapuriRunEnd(ls);
  if (!(to > a)) to = null;
  return { course, seq: a, title: String(ls[0].title == null ? '' : ls[0].title).trim(), toSeq: to };
}
// 講の部分「第N講「題名」（第b講まで）」(講が無ければ '')。
function _sapuriLessonText(p) {
  if (!p || p.seq == null) return '';
  return `第${p.seq}講` + (p.title ? `「${p.title}」` : '') + (p.toSeq != null ? `（第${p.toSeq}講まで）` : '');
}
// 1 行の文 (エスケープ前)。prefix=false なら「📺 スタサプ：」を付けない (見出しが既に「📺 …スタサプ」のカード用)。
// requireLesson=true なら講 (第N講) の無いもの (講座だけ) は '' (TOP3・週次は講まで決まった弱点だけに出す決まり)。
function sapuriRecText(rec, prefix, requireLesson) {
  const p = sapuriRecParts(rec);
  if (!p || (requireLesson && p.seq == null)) return '';
  const lt = _sapuriLessonText(p);
  return (prefix === false ? '' : '📺 スタサプ：') + p.course + (lt ? ' ' + lt : '');
}
// 画面用 (出すものが無ければ '')。講座名の行 (1 行で省略記号) と「第N講「題名」（第b講まで）」の行 (2 行まで) に分ける
//   (2026-10-10 段階 B レビュー: 1 行に丸めると、スマホでは長い講座名の後ろの「第N講」が切れて、どの回か分からなかった)。
//   全文は title 属性。印刷・メールは sapuriRecText の 1 行のまま。
//   ★white-space:nowrap は使わない: TOP3・週次の親は display:grid (暗黙の auto 列) なので、折り返さない長い行が
//   列の最小幅を押し広げて画面の横にはみ出す。line-clamp なら日本語はどこでも折れる = 最小幅が小さいまま。
// 📺 見た回 (2026-10-10): 日付はサーバの日本時間の日付文字列 "2026-10-10" を「10/10」に切るだけ (new Date しない = 9 時間ずれ対策)
function _sapuriMD(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s == null ? '' : s));
  return m ? `${Number(m[2])}/${Number(m[3])}` : '';
}
function _sapuriWatchLabel(on, date) {
  const md = _sapuriMD(date);
  return on ? ('✅ 見た' + (md ? ` (${md})` : '')) : '☐ 見た';
}
const _SAPURI_WATCH_BTN_STYLE = 'margin-top:0.35rem;min-height:40px;padding:0.35rem 0.85rem;border-radius:999px;font-size:0.82rem;font-weight:800;cursor:pointer;';
function _sapuriWatchBtnStyle(on) {
  return _SAPURI_WATCH_BTN_STYLE + (on ? 'border:1px solid rgba(134,239,172,0.55);background:rgba(34,197,94,0.14);color:#86efac;'
    : 'border:1px solid rgba(251,113,133,0.45);background:rgba(251,113,133,0.10);color:#fecdd3;');
}
// 「☐ 見た」/「✅ 見た (10/10)」。lesson に watched (bool) の印があるときだけ (印の無い旧サーバと組み合わさる間は出さない)・
// 塾長のプレビュー表示中は出さない。label を渡すとその文言 (学習計画の「☐ 第N講を見た」)。
function _sapuriWatchBtnHtml(lesson, surface, label) {
  if (!lesson || typeof lesson !== 'object' || !lesson.lesson_key || typeof lesson.watched !== 'boolean') return '';
  if (typeof window !== 'undefined' && typeof window.ajPreviewMode === 'function' && window.ajPreviewMode()) return '';
  const on = lesson.watched === true;
  return `<button type="button" class="sapuri-watch-btn" data-key="${escapeHtml(lesson.lesson_key)}" data-on="${on ? '1' : '0'}"`
    + ` data-surface="${escapeHtml(surface || 'top3')}" aria-pressed="${on ? 'true' : 'false'}" style="${_sapuriWatchBtnStyle(on)}">`
    + `${escapeHtml(label || _sapuriWatchLabel(on, lesson.watched_date_jst))}</button>`;
}
// TOP3 の「見終わり」(弱点に合う回を全部見た = サーバの sapuri.all_watched)。題名は来ない
function sapuriAllWatchedHtml(w) {
  const sq = encodeURIComponent((w && w.subject) || ''), tq = encodeURIComponent((w && w.topic) || '');
  return `<div class="sapuri-all-watched" style="font-size:0.8rem;color:#86efac;margin-top:0.3rem;line-height:1.5;">`
    + `✅ この単元のスタサプは見終わりました → <a href="dojo-drill.html?w_subject=${sq}&w_topic=${tq}" style="color:#c7d2fe;font-weight:700;">⏱ ドリルで確認</a></div>`;
}
// 見た回の一覧 (GET /api/student/class/sapuri/progress)。0 件なら ''。新しい順・日付つき・各行に取り消しのボタン
function sapuriWatchedListHtml(d, open) {
  const items = (d && Array.isArray(d.items)) ? d.items.filter(x => x && x.lesson_key) : [];
  if (!items.length) return '';
  const total = Number(d.total);
  const rows = items.map(x => {
    const t = String(x.course_name || '') + (x.seq != null ? ` 第${x.seq}講` : '') + (x.title ? `「${x.title}」` : '');
    const md = _sapuriMD(x.watched_date_jst);
    return `<div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;margin-top:0.4rem;padding-top:0.4rem;border-top:1px solid rgba(255,255,255,0.07);min-width:0;">`
      + `<div style="flex:1 1 12rem;min-width:0;font-size:0.82rem;color:#fecdd3;line-height:1.5;word-break:break-all;">`
      + (md ? `<span style="font-size:0.74rem;color:#94a3b8;margin-right:0.35rem;">${escapeHtml(md)}</span>` : '') + `${escapeHtml(t)}</div>`
      + _sapuriWatchBtnHtml({ lesson_key: x.lesson_key, watched: true, watched_date_jst: x.watched_date_jst }, 'list') + `</div>`;
  }).join('');
  return `<details class="sapuri-watched-list"${open ? ' open' : ''} style="margin-top:0.8rem;padding:0.7rem 0.85rem;background:rgba(251,113,133,0.06);border:1px solid rgba(251,113,133,0.30);border-radius:10px;min-width:0;">`
    + `<summary style="cursor:pointer;font-weight:800;color:#fecdd3;font-size:0.9rem;">📺 見たスタサプ (${escapeHtml(Number.isFinite(total) && total > 0 ? total : items.length)} 講)</summary>`
    + `<div style="font-size:0.74rem;color:#94a3b8;margin-top:0.3rem;">新しい順です。押し間違えたら「✅ 見た」を押すと取り消せます。</div>${rows}</details>`;
}
function sapuriRecLineHtml(rec, opts) {
  const o = opts || {};
  const text = sapuriRecText(rec, o.prefix, o.requireLesson);
  if (!text) return '';
  const p = sapuriRecParts(rec);
  const lt = _sapuriLessonText(p);
  const head = (o.prefix === false ? '' : '📺 スタサプ：') + p.course;
  const clamp = n => `display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:${n};line-clamp:${n};overflow:hidden;word-break:break-all;`;
  return `<div class="sapuri-rec-line" title="${escapeHtml(text)}" style="font-size:${o.fontSize || '0.8rem'};color:${o.color || '#fda4af'};`
    + `margin-top:${o.marginTop || '0.3rem'};line-height:1.5;min-width:0;">`
    + `<div style="${clamp(lt ? 1 : 2)}${lt ? 'opacity:0.85;font-size:0.92em;' : ''}">${escapeHtml(head)}</div>`
    + (lt ? `<div style="${clamp(2)}font-weight:700;">${escapeHtml(lt)}</div>` : '')
    + (o.watchBtn && lt ? _sapuriWatchBtnHtml((rec.lessons || [])[0], o.surface) : '')
    + `</div>`;
}
window.sapuriRecParts = sapuriRecParts;
window.sapuriRecText = sapuriRecText;
window.sapuriRecLineHtml = sapuriRecLineHtml;
window.sapuriAllWatchedHtml = sapuriAllWatchedHtml;

// 📺 見た回のチェック (2026-10-10 塾長「見た回のチェック（進み具合の記録）機能も作って」)
//   ボタンは TOP3・週次プリントの画面・見た回の一覧・学習計画のカード。document に 1 回だけ委任する。
//   押すと POST /api/student/class/sapuri/watched (同じボタンで取り消し・確認は出さない)。同じ回のボタンは全部書き換える。
//   次の回は読み直したとき (次に開いたとき) に出る。ブラウザの confirm/alert は使わない (トーストだけ)。
let _sapuriToastTimer = null;
function _sapuriToast(msg, isErr) {
  let t = document.getElementById('sapuriToast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'sapuriToast';
    t.setAttribute('role', 'status');
    t.setAttribute('aria-live', 'polite');
    t.style.cssText = 'position:fixed;left:50%;bottom:84px;transform:translateX(-50%);max-width:calc(100vw - 32px);'
      + 'background:rgba(20,20,40,0.97);border:1px solid rgba(129,140,248,0.5);color:#e4e4e7;padding:0.7rem 1.1rem;'
      + 'border-radius:10px;font-size:0.88rem;font-weight:700;z-index:9999;box-shadow:0 6px 24px rgba(0,0,0,0.5);'
      + 'opacity:0;transition:opacity .2s;pointer-events:none;';
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.style.borderColor = isErr ? 'rgba(239,68,68,0.6)' : 'rgba(129,140,248,0.5)';
  t.style.color = isErr ? '#fca5a5' : '#e4e4e7';
  t.style.opacity = '1';
  clearTimeout(_sapuriToastTimer);
  _sapuriToastTimer = setTimeout(() => { t.style.opacity = '0'; }, 2600);
}
function _sapuriWatchErrText(e) {
  if (e && e.preview) return 'プレビューでは記録しません';
  const st = e && e.status;
  if (st === 403) return '授業コースの生徒だけが記録できます';
  if (st === 400) return (e && e.message) || 'この回は記録できません';
  if (st === 404 || st === 405) return 'サーバの更新待ちです。数分後にもう一度';
  if (st === 429) return '少し時間をおいてください';
  if (st === 503) return '準備中です（デプロイ直後）';
  return '記録できませんでした';
}
// 見た回の一覧 (学習管理の中の #spSapuriWatched)。対象外・0 件・旧サーバ (404) は隠す
//   対象外 (eligible:false) と分かったら、このページを開いている間はもう読まない (学習計画を開くたびに全生徒が呼ばない)。
//   押した後の読み直しが失敗 (429・通信) しても、いま出ている一覧は消さない (取り消した直後に一覧が消えると記録が消えたように見える)。
//   隠すのは最初の読み込みの失敗と 401/403/404 だけ (2026-10-10 レビュー指摘)。
let _sapuriWatchedIneligible = false;
async function loadSapuriWatchedList() {
  const box = document.getElementById('spSapuriWatched');
  if (!box || _sapuriWatchedIneligible) return;
  const wasOpen = !!box.querySelector('details[open]');
  try {
    const d = await slApiFetch('/api/student/class/sapuri/progress');
    if (d && d.eligible === false) _sapuriWatchedIneligible = true;
    const h = sapuriWatchedListHtml(d, wasOpen);
    box.innerHTML = h;
    box.hidden = !h;
  } catch (e) {
    if (_sapuriWatchedKeepOnError(e, !!box.innerHTML)) return;
    box.innerHTML = ''; box.hidden = true;
  }
}
function _sapuriWatchedKeepOnError(e, hasList) {
  const st = e && e.status;
  return hasList && st !== 401 && st !== 403 && st !== 404;
}
window.loadSapuriWatchedList = loadSapuriWatchedList;
const _sapuriWatchBusy = {};
async function _sapuriWatchClick(btn) {
  const key = btn.getAttribute('data-key');
  if (!key || _sapuriWatchBusy[key]) return;
  const on = btn.getAttribute('data-on') === '1';
  const surface = btn.getAttribute('data-surface') || 'top3';
  const same = Array.prototype.filter.call(document.querySelectorAll('.sapuri-watch-btn'), b => b.getAttribute('data-key') === key);
  _sapuriWatchBusy[key] = true;
  same.forEach(b => { b.disabled = true; });
  try {
    const r = await slApiFetch('/api/student/class/sapuri/watched', {
      method: 'POST', body: JSON.stringify({ lesson_key: key, watched: !on, surface }) });
    const nowOn = !!(r && r.watched);
    same.forEach(b => {
      b.setAttribute('data-on', nowOn ? '1' : '0');
      b.setAttribute('aria-pressed', nowOn ? 'true' : 'false');
      b.setAttribute('style', _sapuriWatchBtnStyle(nowOn));
      if (b.getAttribute('data-surface') !== 'plan') b.textContent = _sapuriWatchLabel(nowOn, r && r.watched_date_jst);
    });
    _sapuriToast(nowOn ? '記録しました（次に開いたとき、次の回が出ます）' : '取り消しました');
    loadSapuriWatchedList();
    // 学習計画の「見た x / y 講」も読み直す (スタサプの計画があるときだけ)
    if (surface === 'plan' || (Array.isArray(_spLastPlans) && _spLastPlans.some(p => p && p.sapuri_progress))) {
      try { loadMyStudyPlans(); } catch (_) {}
    }
  } catch (e) {
    _sapuriToast(_sapuriWatchErrText(e), true);
  } finally {
    _sapuriWatchBusy[key] = false;
    same.forEach(b => { b.disabled = false; });
  }
}
if (!window.__sapuriWatchBound) {
  window.__sapuriWatchBound = true;
  document.addEventListener('click', ev => {
    const b = ev.target && ev.target.closest ? ev.target.closest('.sapuri-watch-btn') : null;
    if (!b) return;
    ev.preventDefault();
    if (typeof window.ajPreviewMode === 'function' && window.ajPreviewMode()) { _sapuriToast('プレビューでは記録しません', true); return; }
    _sapuriWatchClick(b);
  });
}

function renderCurriculumPreview(c) {
  const examDate = c.exam_date;
  const startDate = c.start_date;
  const today = _slJstDate(0);
  const remainDays = Math.max(0, Math.ceil((new Date(examDate) - new Date(today)) / 86400000));
  return `
    <div style="background:rgba(0,0,0,0.3); border-radius:10px; padding:1rem; margin-top:0.5rem;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.6rem;">
        <div style="font-weight:800; color:#fbbf24; font-size:1.05rem;">🎓 ${escapeHtml(c.target_university)}${c.target_faculty ? ` <span style="color:#a1a1aa; font-size:0.85rem;">${escapeHtml(c.target_faculty)}</span>` : ''}</div>
        <div style="font-size:0.75rem; color:#a1a1aa;">入試まで <strong style="color:#ec4899;">${remainDays}日</strong></div>
      </div>
      <!-- ⚠️ escapeHtml 必須: 2026-08-04 以降この関数はサーバ保存の下書き (生徒が PUT できる JSON) も
           描画するため、数値のつもりのフィールドに文字列/HTML が入り得る (3並列review 指摘) -->
      <div style="font-size:0.78rem; color:#a1a1aa; margin-bottom:0.7rem;">${escapeHtml(startDate)} 〜 ${escapeHtml(examDate)} ・ 1日 ${escapeHtml(c.daily_minutes)}分</div>
      ${c.phases.map((p, i) => `
        <div style="background:rgba(255,255,255,0.04); border-left:4px solid #a78bfa; border-radius:8px; padding:0.7rem; margin-bottom:0.5rem;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.3rem;">
            <div style="font-weight:700; color:#c4b5fd;">${i + 1}. ${escapeHtml(p.name)}</div>
            <div style="font-size:0.72rem; color:#71717a;">${escapeHtml(p.start_date)} 〜 ${escapeHtml(p.end_date)}</div>
          </div>
          <div style="font-size:0.85rem; color:#e4e4e7; margin-bottom:0.4rem;">🎯 ${escapeHtml(p.focus)}</div>
          ${p.materials && p.materials.length ? `<div style="font-size:0.78rem; color:#a1a1aa; margin-bottom:0.3rem;">📚 市販教材: ${p.materials.map(m => `<span style="background:rgba(99,102,241,0.15); color:#c7d2fe; padding:0.1rem 0.4rem; border-radius:4px; margin-right:0.2rem; display:inline-block; margin-bottom:0.2rem;">${escapeHtml(m)}</span>`).join('')}</div>` : ''}
          ${_cuSapuriLabels(p).length ? `<div style="font-size:0.78rem; color:#a1a1aa; margin-bottom:0.3rem;">${_cuSapuriLabels(p).map(m => `<span style="background:rgba(251,113,133,0.15); color:#fda4af; padding:0.1rem 0.4rem; border-radius:4px; margin-right:0.2rem; display:inline-block; margin-bottom:0.2rem;">📺 スタサプ：${escapeHtml(m)}</span>`).join('')}</div>` : ''}
          ${p.milestones && p.milestones.length ? `<div style="font-size:0.78rem; color:#a1a1aa;">📌 マイルストーン: <ul style="margin:0.2rem 0 0 1rem; padding:0;">${p.milestones.map(m => `<li>${escapeHtml(m)}</li>`).join('')}</ul></div>` : ''}
        </div>
      `).join('')}
      <button id="cuPreviewSaveBtn" type="button" style="width:100%; margin-top:0.5rem; padding:0.75rem; background:linear-gradient(135deg,#10b981,#34d399); border:0; border-radius:8px; color:#fff; font-weight:800; cursor:pointer;">✅ このカリキュラムで保存する</button>
      <div id="cuPreviewSaveMsg" style="margin-top:0.4rem; font-size:0.78rem; min-height:1em;"></div>
    </div>`;
}

async function saveCurriculumFromPreview() {
  if (!_cuLastPreview) return;
  const btn = document.getElementById('cuPreviewSaveBtn');
  const msg = document.getElementById('cuPreviewSaveMsg');
  btn.disabled = true; btn.textContent = '保存中...';
  try {
    await slApiFetch('/api/curricula', {
      method: 'POST',
      body: JSON.stringify({
        target_university: _cuLastPreview.target_university,
        target_faculty: _cuLastPreview.target_faculty,
        exam_date: _cuLastPreview.exam_date,
        start_date: _cuLastPreview.start_date,
        daily_minutes: _cuLastPreview.daily_minutes,
        weekly_minutes: _cuLastPreview.weekly_minutes || undefined,  // 🗓 2026-05-30
        baseline_note: _cuLastPreview.baseline_note,
        phases: _cuLastPreview.phases,
        ai_model: _cuLastPreview.ai_model,
      }),
    });
    if (msg) { msg.style.color = '#86efac'; msg.textContent = '✅ カリキュラムを保存しました'; }
    document.getElementById('cuAiWrap').style.display = 'none';
    _cuLastPreview = null;
    // ☁️ 2026-08-04: 確定したので下書きは片付ける (次に開いたときに「未保存が残っています」を出さない)。
    //   削除に失敗しても確定保存は成功しているので、生徒には成功として見せる
    //   (取りこぼしても restoreCurriculumDraft が確定済みと照合して黙って消す)
    await _cuDeleteDraft();
    await loadMyCurricula();
  } catch (e) {
    if (msg) { msg.style.color = '#fca5a5'; msg.textContent = '❌ 保存失敗: ' + (e.message || ''); }
    btn.disabled = false; btn.textContent = '✅ このカリキュラムで保存する';
  }
}

async function loadMyCurricula() {
  const list = document.getElementById('cuList');
  if (!list) return;
  try {
    const data = await slApiFetch('/api/curricula/me');
    const items = data.curricula || [];
    _cuLastList = items;
    if (!items.length) {
      list.innerHTML = '<div style="text-align:center; color:#71717a; padding:1.5rem; background:rgba(0,0,0,0.2); border-radius:10px;">🎓 カリキュラムがまだありません。「🤖 AI に作ってもらう」から生成してみよう！</div>';
      return;
    }
    const today = _slJstDate(0);
    list.innerHTML = items.map(c => {
      const remainDays = Math.max(0, Math.ceil((new Date(c.exam_date) - new Date(today)) / 86400000));
      const totalDays = Math.max(1, Math.ceil((new Date(c.exam_date) - new Date(c.start_date)) / 86400000));
      const elapsedDays = Math.max(0, Math.min(totalDays, Math.ceil((new Date(today) - new Date(c.start_date)) / 86400000)));
      const dayPct = Math.round(elapsedDays / totalDays * 100);
      const statusBadge = c.status === 'active' ? '<span style="background:rgba(134,239,172,0.18); color:#86efac; padding:0.15rem 0.5rem; border-radius:999px; font-size:0.7rem; font-weight:700;">進行中</span>'
        : c.status === 'completed' ? '<span style="background:rgba(56,189,248,0.18); color:#7dd3fc; padding:0.15rem 0.5rem; border-radius:999px; font-size:0.7rem; font-weight:700;">完了</span>'
        : '<span style="background:rgba(113,113,122,0.18); color:#a1a1aa; padding:0.15rem 0.5rem; border-radius:999px; font-size:0.7rem; font-weight:700;">アーカイブ</span>';
      // 現在のフェーズ判定
      const currentPhase = (c.phases || []).find(p => p.start_date <= today && today <= p.end_date) || (c.phases || []).find(p => today < p.start_date);
      return `
        <div style="background:rgba(255,255,255,0.04); border:1px solid rgba(167,139,250,0.3); border-left:4px solid #a78bfa; border-radius:10px; padding:1rem; margin-bottom:0.7rem;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:0.5rem; flex-wrap:wrap; gap:0.4rem;">
            <div style="flex:1;">
              <div style="font-weight:800; color:#fbbf24; font-size:1.05rem;">🎓 ${escapeHtml(c.target_university)}${c.target_faculty ? ` <span style="color:#a1a1aa; font-size:0.85rem;">${escapeHtml(c.target_faculty)}</span>` : ''} ${statusBadge}</div>
              <div style="font-size:0.75rem; color:#a1a1aa; margin-top:0.2rem;">${escapeHtml(c.start_date)} 〜 ${escapeHtml(c.exam_date)} ・ 1日 ${c.daily_minutes || 60}分</div>
              ${currentPhase ? `<div style="font-size:0.85rem; color:#c4b5fd; margin-top:0.3rem;">📍 現在: <strong>${escapeHtml(currentPhase.name)}</strong> ${currentPhase.start_date <= today ? '(進行中)' : '(まだ先)'}</div>` : ''}
            </div>
            <div style="text-align:right;">
              <div style="font-size:1.4rem; font-weight:800; color:#ec4899;">${remainDays}日</div>
              <div style="font-size:0.7rem; color:#71717a;">入試まで</div>
            </div>
          </div>
          <div style="background:rgba(0,0,0,0.3); border-radius:6px; height:8px; overflow:hidden; margin-bottom:0.5rem;">
            <div style="background:linear-gradient(90deg,#a78bfa,#ec4899); height:100%; width:${dayPct}%;"></div>
          </div>
          <div style="display:flex; gap:0.4rem; flex-wrap:wrap; margin-bottom:0.5rem;">
            <button data-id="${c.id}" class="cu-detail-btn" style="background:rgba(99,102,241,0.2); color:#c7d2fe; border:0; padding:0.4rem 0.8rem; border-radius:6px; cursor:pointer; font-size:0.78rem;">📖 詳細を見る</button>
            <button data-id="${c.id}" class="cu-gap-btn" style="background:linear-gradient(135deg,#a78bfa,#ec4899); color:#fff; border:0; padding:0.4rem 0.8rem; border-radius:6px; cursor:pointer; font-size:0.78rem; font-weight:700;">🤖 AI ギャップ分析</button>
            <button data-id="${c.id}" class="cu-expand-btn" style="background:linear-gradient(135deg,#10b981,#34d399); color:#fff; border:0; padding:0.4rem 0.8rem; border-radius:6px; cursor:pointer; font-size:0.78rem; font-weight:700;">📅 学習計画に展開</button>
            <button data-id="${c.id}" class="cu-delete-btn" style="background:rgba(239,68,68,0.15); color:#fca5a5; border:0; padding:0.4rem 0.8rem; border-radius:6px; cursor:pointer; font-size:0.78rem;">🗑 削除</button>
          </div>
          <div id="cuDetail-${c.id}" style="display:none; margin-top:0.6rem;">
            ${(c.phases || []).map((p, i) => `
              <div style="background:rgba(0,0,0,0.25); border-left:3px solid ${p.start_date <= today && today <= p.end_date ? '#fbbf24' : 'rgba(255,255,255,0.1)'}; border-radius:6px; padding:0.6rem; margin-bottom:0.4rem;">
                <div style="display:flex; justify-content:space-between; align-items:center;">
                  <div style="font-weight:700; color:#e4e4e7; font-size:0.88rem;">${i + 1}. ${escapeHtml(p.name)}</div>
                  <div style="font-size:0.7rem; color:#71717a;">${escapeHtml(p.start_date)}〜${escapeHtml(p.end_date)}</div>
                </div>
                <div style="font-size:0.78rem; color:#d4d4d8; margin-top:0.3rem;">🎯 ${escapeHtml(p.focus)}</div>
                ${p.materials && p.materials.length ? `<div style="font-size:0.75rem; color:#a1a1aa; margin-top:0.3rem;">📚 ${p.materials.map(m => escapeHtml(m)).join(' / ')}</div>` : ''}
                ${_cuSapuriLabels(p).length ? `<div style="font-size:0.75rem; color:#fda4af; margin-top:0.3rem;">${_cuSapuriLabels(p).map(m => '📺 スタサプ：' + escapeHtml(m)).join(' / ')}</div>` : ''}
                ${p.milestones && p.milestones.length ? `<div style="font-size:0.75rem; color:#a1a1aa; margin-top:0.3rem;">📌 ${p.milestones.map(m => '・' + escapeHtml(m)).join(' ')}</div>` : ''}
              </div>
            `).join('')}
          </div>
        </div>`;
    }).join('');
    list.querySelectorAll('.cu-detail-btn').forEach(b => b.addEventListener('click', () => {
      const id = b.getAttribute('data-id');
      const d = document.getElementById('cuDetail-' + id);
      if (d) d.style.display = d.style.display === 'none' ? '' : 'none';
    }));
    list.querySelectorAll('.cu-expand-btn').forEach(b => b.addEventListener('click', () => expandCurriculumToPlans(b.getAttribute('data-id'))));
    list.querySelectorAll('.cu-gap-btn').forEach(b => b.addEventListener('click', () => {
      const id = b.getAttribute('data-id');
      const curr = (_cuLastList || []).find(c => String(c.id) === String(id));
      if (!curr) return;
      // 🔢 2026-10-19: 分析中にもう一度押したら (閉じた後でも)、新しく送らずに走っている分析のモーダルを開き直す
      //   (届いた答えはそのまま出す・二重に作って二重に課金しない)。disabled にすると閉じた後に数分押しても何も起きなかった。
      if (b._gapSeq && b._gapSeq === _gapSeq) {
        _gapDismissedSeq = b._gapSeq - 1;
        showGapAnalysisModal('loading', { curriculum: curr, seq: b._gapSeq });
        return;
      }
      (async () => {
        const seq = ++_gapSeq;
        b._gapSeq = seq;
        try {
          showGapAnalysisModal('loading', { curriculum: curr, seq });
          const data = await slApiFetch(`/api/curricula/${encodeURIComponent(id)}/gap-analyze`, { method: 'POST', timeoutMs: SL_GAP_ANALYZE_TIMEOUT_MS, longApi: true });
          showGapAnalysisModal('result', { curriculum: curr, ...data, seq });
        } catch (e) {
          showGapAnalysisModal('error', { curriculum: curr, error: e.message, seq });
        } finally {
          if (b._gapSeq === seq) b._gapSeq = null;
        }
      })();
    }));
    list.querySelectorAll('.cu-delete-btn').forEach(b => b.addEventListener('click', () => deleteCurriculum(b.getAttribute('data-id'))));
  } catch (e) {
    console.error('loadMyCurricula failed:', e);
    list.innerHTML = `<div style="text-align:center; color:#fca5a5; padding:1rem;">⚠️ カリキュラム読み込み失敗 (${escapeHtml(e.message || '')})</div>`;
  }
}

async function expandCurriculumToPlans(curriculumId) {
  if (!confirm('このカリキュラムの全フェーズの教材を「学習計画」に一括展開しますか?\n（既存の同名計画はスキップされます）')) return;
  try {
    const data = await slApiFetch(`/api/curricula/${encodeURIComponent(curriculumId)}/expand-to-plans`, { method: 'POST' });
    alert(`✅ ${data.added} 件の学習計画を追加しました${data.skipped ? ` (重複でスキップ ${data.skipped} 件)` : ''}`);
    await loadMyStudyPlans();
  } catch (e) {
    alert('展開失敗: ' + (e.message || ''));
  }
}

async function deleteCurriculum(curriculumId) {
  if (!confirm('このカリキュラムを削除しますか?\n（学習計画には影響しません）')) return;
  try {
    await slApiFetch(`/api/curricula/${encodeURIComponent(curriculumId)}`, { method: 'DELETE' });
    await loadMyCurricula();
  } catch (e) {
    alert('削除失敗: ' + (e.message || ''));
  }
}


// ==========================================================================
// 📊 模試結果 (Phase 4.5 - 国公立難関大学コース限定)
// ==========================================================================
let _exTrendChart = null;

function initExamResults() {
  // 🚨 2026-05-13 塾長指示「絶対に消えない」: section の display は **絶対に none にしない**。
  const section = document.querySelector('.exam-section');
  if (section) section.style.display = '';  // 初期から表示
  const tryInit = (retries) => {
    const student = (window.AuthGuard && window.AuthGuard.getStudent && window.AuthGuard.getStudent()) || null;
    if (!student) {
      // ⚠️ auth pending: hide しない (元 HTML のまま polling 継続)
      if (retries > 0) setTimeout(() => tryInit(retries - 1), 200);
      return;
    }
    if (typeof student.course === 'undefined' && retries > 0) {
      setTimeout(() => tryInit(retries - 1), 200);
      return;
    }
    if (!_canUseStudyMgmt(student)) {
      if (section) {
        section.style.display = '';
        section.innerHTML = `
          <div class="section-title"><h2>📊 模試分析 & AI弱点プリント <span style="font-size:0.65em;background:linear-gradient(135deg,#fbbf24,#ec4899);-webkit-background-clip:text;-webkit-text-fill-color:transparent;font-weight:800;">プレミアム限定</span></h2></div>
          <div style="padding:1.2rem; background:rgba(251,191,36,0.06); border:1px dashed rgba(251,191,36,0.35); border-radius:12px; text-align:center;">
            <div style="font-size:2.5rem; margin-bottom:0.5rem;">📊</div>
            <div style="color:#fbbf24; font-weight:700; font-size:1.05rem; margin-bottom:0.5rem;">模試結果から AI が弱点を自動分析</div>
            <p style="color:#a1a1aa; font-size:0.88rem; margin:0.5rem 0 1rem 0;">河合・駿台等の模試を登録 → AI が偏差値ギャップを分析し、弱点プリントを自動生成。プレミアムプラン以上で利用可能です。</p>
            <button type="button" class="course-inquiry-btn" data-course="kokuritsu_nankan" data-source="exam-analysis" style="display:inline-block; padding:0.85rem 1.5rem; background:linear-gradient(135deg,#fbbf24,#ec4899); color:#fff; border:0; border-radius:10px; font-weight:700; font-size:0.95rem; cursor:pointer; box-shadow:0 4px 12px rgba(236,72,153,0.3);">⭐ プレミアムにアップグレード</button>
            <div class="course-inquiry-msg" style="margin-top:0.7rem; font-size:0.82rem;"></div>
          </div>`;
        bindCourseInquiryButtons(section);
      }
      return;
    }
    if (section) section.style.display = '';
    bindExamButtons();
    bindWeakPointButtons();
    loadMyExamResults();
  };
  tryInit(10);
}

function bindExamButtons() {
  // subject options 投入
  const subjSel = document.getElementById('exSubject');
  if (subjSel && !subjSel.options.length) {
    subjSel.innerHTML = '<option value="">-- 選択 --</option>' + SP_SUBJECTS.map(s => `<option value="${s}">${s}</option>`).join('');
  }
  const toggle = document.getElementById('exToggleFormBtn');
  const cancel = document.getElementById('exFormCancelBtn');
  const submit = document.getElementById('exSubmitBtn');
  if (toggle && !toggle._exBound) {
    toggle.addEventListener('click', () => {
      const w = document.getElementById('exFormWrap');
      const isOpen = w.style.display !== 'none';
      w.style.display = isOpen ? 'none' : '';
      if (!isOpen && !document.getElementById('exDate').value) {
        document.getElementById('exDate').value = _slJstDate(0);
      }
    });
    toggle._exBound = true;
  }
  if (cancel && !cancel._exBound) {
    cancel.addEventListener('click', () => { document.getElementById('exFormWrap').style.display = 'none'; });
    cancel._exBound = true;
  }
  if (submit && !submit._exBound) {
    submit.addEventListener('click', submitExamResult);
    submit._exBound = true;
  }
  // 📷 模試写真スキャン
  const scanBtn = document.getElementById('exScanPhotoBtn');
  const scanInput = document.getElementById('exScanPhotoInput');
  const scanClose = document.getElementById('exScanCloseBtn');
  const scanSelectAll = document.getElementById('exScanSelectAllBtn');
  const scanSave = document.getElementById('exScanSaveBtn');
  if (scanBtn && !scanBtn._exBound) {
    scanBtn.addEventListener('click', () => scanInput && scanInput.click());
    scanBtn._exBound = true;
  }
  if (scanInput && !scanInput._exBound) {
    scanInput.addEventListener('change', handleExamPhoto);
    scanInput._exBound = true;
  }
  if (scanClose && !scanClose._exBound) {
    scanClose.addEventListener('click', () => { document.getElementById('exScanPreview').style.display = 'none'; });
    scanClose._exBound = true;
  }
  if (scanSelectAll && !scanSelectAll._exBound) {
    scanSelectAll.addEventListener('click', () => {
      const boxes = document.querySelectorAll('#exScanSubjects .ex-scan-cb');
      const allChecked = Array.from(boxes).every(b => b.checked);
      boxes.forEach(b => { b.checked = !allChecked; });
      scanSelectAll.textContent = allChecked ? '☑ 全件選択' : '☐ 全件解除';
    });
    scanSelectAll._exBound = true;
  }
  if (scanSave && !scanSave._exBound) {
    scanSave.addEventListener('click', saveDetectedExams);
    scanSave._exBound = true;
  }
}

// 📷 模試スキャン: 画像 or PDF を Claude Vision で全科目一括抽出
async function handleExamPhoto(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const scanBtn = document.getElementById('exScanPhotoBtn');
  const preview = document.getElementById('exScanPreview');
  const commonEl = document.getElementById('exScanCommon');
  const subjectsEl = document.getElementById('exScanSubjects');
  const msg = document.getElementById('exScanMsg');
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
  if (preview) preview.style.display = '';
  if (commonEl) commonEl.textContent = '';
  if (subjectsEl) subjectsEl.innerHTML = `<div style="text-align:center; color:#c4b5fd; padding:1rem;">🔍 ${isPdf ? 'PDF を画像化中...' : 'AI が読み取り中...'} (10-30秒)</div>`;
  if (msg) { msg.textContent = ''; msg.style.color = '#a1a1aa'; }
  if (scanBtn) { scanBtn.disabled = true; scanBtn.textContent = '⏳ スキャン中...'; }
  try {
    let imageParts;
    if (isPdf) {
      // PDF: 最初の3ページを画像化して複数 image part として送信
      imageParts = await _pdfToImageParts(file, { maxPages: 3, scale: 2.0, quality: 0.82, maxSide: 1400 });
      if (subjectsEl) subjectsEl.innerHTML = `<div style="text-align:center; color:#c4b5fd; padding:1rem;">🔍 ${imageParts.length}ページ抽出 → AI が解析中... (15-30秒)</div>`;
    } else {
      const dataUrl = await _compressImage(file, 1280, 0.82);
      const base64 = dataUrl.split(',')[1];
      const mime = dataUrl.match(/data:(image\/[^;]+);/)[1];
      imageParts = [{ type: 'image', source: { type: 'base64', media_type: mime, data: base64 } }];
    }
    const token = (window.AuthGuard && window.AuthGuard.getToken()) || localStorage.getItem('ai_juku_session_token');
    const student = (window.AuthGuard && window.AuthGuard.getStudent && window.AuthGuard.getStudent()) || {};
    const sid = student.id || 'guest';
    const allowedSubjects = '英語/数学/国語/現代文/古文/漢文/理科/物理/化学/生物/地学/社会/日本史/世界史/地理/倫理/政経/情報/小論文/面接対策/その他';
    const promptText = `画像は日本の大学受験模試 (河合塾・駿台・東進・ベネッセ・進研模試等) の成績表です。\n読み取れた全科目を抽出し、純粋な JSON のみで返してください (前置きやコードフェンス禁止):\n{\n  "exam_name": "模試名 (例: 河合塾 第1回全統共通テスト模試)",\n  "exam_date": "受験日 YYYY-MM-DD (完全な日付が判読不能なら null。月だけ見えても推測せず null)",\n  "target_university": "成績表に記載された志望校 (1校。なければ null)",\n  "subjects": [\n    {\n      "subject": "次のいずれか1つに必ず正規化: ${allowedSubjects}",\n      "score": 数値 or null,\n      "max_score": 数値 or null,\n      "deviation": 数値 or null,\n      "judgement": "A|B|C|D|E or null",\n      "weak_areas": "苦手分野・大問別の名前 (画像の表に「リスニング」「長文読解」「文法」等の項目別得点が見えれば項目名を列挙)。なければ null"\n    }\n  ],\n  "confidence": "high|mid|low"\n}\n科目正規化ルール:\n- 数学IA/IIB/III/数IA/数IIB等 → "数学"\n- 物理基礎/化学基礎/生物基礎 → "物理"/"化学"/"生物" (基礎を除く)\n- 共通テスト英語のリーディング/リスニング両方が見えても合算せず、配点の大きい方を「英語」として1件にまとめる (合算した score を返す)\n- 古文+漢文が「古典」と1項目で表記されていれば "国語" にまとめる (古文/漢文 別欄なら個別に)\n- 倫理政経/倫政 → "社会"\n\n厳格ルール (絶対遵守):\n- 判読不能な数値・日付は必ず null。決して推測しない\n- score ≤ max_score を満たすこと。違反する組合せは両方 null にする\n- ぼやけ・反射・手書き訂正で読みにくい値は null + confidence: "low"\n- 返答は完全に有効な JSON のみ。説明文・前置き・後置き・\`\`\` フェンス禁止`;
    const res = await fetch(SL_API_BASE + '/api/ai/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (token || '') },
      body: JSON.stringify({
        student_id: sid,
        model: 'claude-sonnet-4-6',
        max_tokens: 1500,
        kind: isPdf ? 'exam_pdf_scan' : 'exam_photo_scan',
        system: 'あなたは日本の大学受験模試成績表から数値データを高精度に抽出する OCR 専門家です。返答は必ず完全に有効な純粋 JSON のみで、コードフェンスや説明文は一切含めません。',
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: promptText + (isPdf && imageParts.length > 1 ? `\n\n【重要・複数ページ統合ルール】${imageParts.length}ページの画像を提供しています。同一の模試として処理し、以下を厳守:\n1. 同一科目の重複排除: 複数ページで同じ科目が出現した場合、より詳細な値 (大問別 breakdown が見えるページ) を優先し、subjects 配列に同一科目を2回以上含めない\n2. 空白/表紙ページをスキップ: 数値データのないページ (校章のみ、白紙) は無視\n3. 大問別表は科目に紐付ける: 表が「英語」のセクションに配置されているなら weak_areas は英語の subjects エントリにのみ記載\n4. 配置の典型例 - ページ1: 模試名/総合点 / ページ2-N: 科目別詳細。exam_name と exam_date は最初に見つけた値で固定し、後続ページで上書きしない` : '') },
            ...imageParts
          ]
        }],
      }),
    });
    if (!res.ok) {
      const errTxt = await res.text();
      throw new Error(_mpAiErrorMessage(res.status, errTxt));  // 同上 (429 等の生 JSON を出さない)
    }
    const data = await res.json();
    const txt = (data.content || []).map(c => c.text || '').join('').trim();
    const jsonStr = txt.replace(/^```(?:json)?\s*|\s*```$/g, '');
    let parsed;
    try { parsed = JSON.parse(jsonStr); }
    catch { const m = jsonStr.match(/\{[\s\S]*\}/); if (m) parsed = JSON.parse(m[0]); else throw new Error('JSON 解析失敗'); }
    const subjects = Array.isArray(parsed.subjects) ? parsed.subjects : [];
    if (!subjects.length) {
      if (subjectsEl) subjectsEl.innerHTML = `
        <div style="color:#fca5a5; padding:0.7rem; margin-bottom:0.5rem;">❌ 科目を読み取れませんでした。画像が不鮮明か、模試結果以外の写真の可能性があります。</div>
        <button type="button" id="exScanFallbackBtn" style="width:100%; padding:0.55rem; background:rgba(16,185,129,0.15); border:1px solid rgba(16,185,129,0.4); border-radius:8px; color:#86efac; font-weight:700; cursor:pointer; font-size:0.85rem;">＋ 手入力フォームを開く</button>`;
      const fallback = document.getElementById('exScanFallbackBtn');
      if (fallback) fallback.addEventListener('click', () => {
        document.getElementById('exScanPreview').style.display = 'none';
        document.getElementById('exFormWrap').style.display = '';
        if (!document.getElementById('exDate').value) document.getElementById('exDate').value = _slJstDate(0);
        const nameEl = document.getElementById('exName'); if (nameEl) nameEl.focus();
      });
      return;
    }
    // common 情報を表示
    const conf = parsed.confidence || 'mid';
    const confLabel = { high: '✅ 高精度', mid: '👍 確からしい', low: '⚠️ 低精度・要確認' }[conf] || '';
    const cleanDate = (parsed.exam_date && /^\d{4}-\d{2}-\d{2}$/.test(parsed.exam_date)) ? parsed.exam_date : '';
    const cleanName = parsed.exam_name || '';
    const cleanUni = parsed.target_university || '';
    const fallbackDate = _slJstDate(0);
    if (commonEl) {
      commonEl.innerHTML = `
        <div style="background:rgba(0,0,0,0.3); padding:0.6rem 0.8rem; border-radius:8px; margin-bottom:0.4rem;">
          <div style="font-size:0.74rem; color:#71717a; margin-bottom:0.4rem;">${confLabel} ${subjects.length}科目検出</div>
          <div style="display:grid; grid-template-columns:auto 1fr; gap:0.3rem 0.6rem; font-size:0.82rem;">
            <span style="color:#a1a1aa;">📋 模試名:</span> <input type="text" id="exScanCommonName" value="${escapeHtml(cleanName)}" maxlength="100" style="background:rgba(0,0,0,0.4); border:1px solid rgba(255,255,255,0.15); border-radius:4px; color:#fff; padding:0.3rem 0.5rem; font-size:0.82rem;">
            <span style="color:#a1a1aa;">📅 受験日:</span> <input type="date" id="exScanCommonDate" value="${escapeHtml(cleanDate || fallbackDate)}" style="background:rgba(0,0,0,0.4); border:1px solid rgba(255,255,255,0.15); border-radius:4px; color:#fff; padding:0.3rem 0.5rem; font-size:0.82rem;">
            <span style="color:#a1a1aa;">🎯 志望校:</span> <input type="text" id="exScanCommonUni" value="${escapeHtml(cleanUni)}" maxlength="100" placeholder="(任意)" style="background:rgba(0,0,0,0.4); border:1px solid rgba(255,255,255,0.15); border-radius:4px; color:#fff; padding:0.3rem 0.5rem; font-size:0.82rem;">
          </div>
        </div>`;
    }
    // subjects rendering
    if (subjectsEl) {
      subjectsEl.innerHTML = subjects.map((s, i) => {
        const subjVal = SP_SUBJECTS.includes(s.subject) ? s.subject : 'その他';
        const subjOpts = SP_SUBJECTS.map(opt => `<option value="${opt}"${opt === subjVal ? ' selected' : ''}>${opt}</option>`).join('');
        const judgeOpts = ['', 'A', 'B', 'C', 'D', 'E'].map(j => `<option value="${j}"${(s.judgement || '') === j ? ' selected' : ''}>${j ? j + '判定' : '-- 任意 --'}</option>`).join('');
        const score = s.score !== null && s.score !== undefined ? s.score : '';
        const maxScore = s.max_score !== null && s.max_score !== undefined ? s.max_score : '';
        const dev = s.deviation !== null && s.deviation !== undefined ? s.deviation : '';
        const weakAreas = s.weak_areas || '';
        return `
          <div style="background:rgba(255,255,255,0.04); border:1px solid rgba(167,139,250,0.25); border-radius:8px; padding:0.6rem; margin-bottom:0.4rem;">
            <label style="display:flex; align-items:center; gap:0.5rem; cursor:pointer; margin-bottom:0.4rem;">
              <input type="checkbox" class="ex-scan-cb" data-idx="${i}" checked style="width:1.1em; height:1.1em; cursor:pointer;">
              <span style="font-weight:700; color:#e4e4e7; font-size:0.88rem;">この科目を保存</span>
            </label>
            <div class="ex-scan-grid-4" style="display:grid; grid-template-columns:repeat(4, 1fr); gap:0.4rem;">
              <div><label style="display:block; font-size:0.68rem; color:#a1a1aa; margin-bottom:0.15rem;">科目</label><select class="ex-scan-subject" data-idx="${i}" style="width:100%; padding:0.4rem; background:rgba(0,0,0,0.4); border:1px solid rgba(255,255,255,0.15); border-radius:4px; color:#fff; font-size:0.82rem;">${subjOpts}</select></div>
              <div><label style="display:block; font-size:0.68rem; color:#a1a1aa; margin-bottom:0.15rem;">得点</label><input type="number" class="ex-scan-score" data-idx="${i}" min="0" max="1000" value="${score}" style="width:100%; padding:0.4rem; background:rgba(0,0,0,0.4); border:1px solid rgba(255,255,255,0.15); border-radius:4px; color:#fff; font-size:0.82rem;"></div>
              <div><label style="display:block; font-size:0.68rem; color:#a1a1aa; margin-bottom:0.15rem;">満点</label><input type="number" class="ex-scan-maxscore" data-idx="${i}" min="1" max="1000" value="${maxScore}" style="width:100%; padding:0.4rem; background:rgba(0,0,0,0.4); border:1px solid rgba(255,255,255,0.15); border-radius:4px; color:#fff; font-size:0.82rem;"></div>
              <div><label style="display:block; font-size:0.68rem; color:#a1a1aa; margin-bottom:0.15rem;">偏差値</label><input type="number" step="0.1" class="ex-scan-dev" data-idx="${i}" min="10" max="100" value="${dev}" style="width:100%; padding:0.4rem; background:rgba(0,0,0,0.4); border:1px solid rgba(255,255,255,0.15); border-radius:4px; color:#fff; font-size:0.82rem;"></div>
            </div>
            <div class="ex-scan-grid-2" style="display:grid; grid-template-columns:1fr 2fr; gap:0.4rem; margin-top:0.4rem;">
              <div><label style="display:block; font-size:0.68rem; color:#a1a1aa; margin-bottom:0.15rem;">判定</label><select class="ex-scan-judge" data-idx="${i}" style="width:100%; padding:0.4rem; background:rgba(0,0,0,0.4); border:1px solid rgba(255,255,255,0.15); border-radius:4px; color:#fff; font-size:0.82rem;">${judgeOpts}</select></div>
              <div><label style="display:block; font-size:0.68rem; color:#a1a1aa; margin-bottom:0.15rem;">弱点メモ (AI抽出・編集可)</label><input type="text" class="ex-scan-note" data-idx="${i}" maxlength="500" value="${escapeHtml(weakAreas)}" placeholder="例: 長文読解、ベクトル" style="width:100%; padding:0.4rem; background:rgba(0,0,0,0.4); border:1px solid rgba(255,255,255,0.15); border-radius:4px; color:#fff; font-size:0.82rem;"></div>
            </div>
          </div>`;
      }).join('');
    }
  } catch (err) {
    console.error('exam photo scan failed:', err);
    if (subjectsEl) subjectsEl.innerHTML = `<div style="color:#fca5a5; padding:0.7rem;">❌ ${escapeHtml(err.message || '読取失敗')}</div>`;
  } finally {
    if (scanBtn) { scanBtn.disabled = false; scanBtn.textContent = '📷 模試写真をスキャン'; }
    if (e.target) e.target.value = '';
  }
}

async function saveDetectedExams() {
  const saveBtn = document.getElementById('exScanSaveBtn');
  const msg = document.getElementById('exScanMsg');
  const subjectsEl = document.getElementById('exScanSubjects');
  if (!saveBtn || saveBtn.disabled || !subjectsEl) return;
  const nameEl = document.getElementById('exScanCommonName');
  const dateEl = document.getElementById('exScanCommonDate');
  const uniEl = document.getElementById('exScanCommonUni');
  const examName = (nameEl && nameEl.value || '').trim();
  const examDate = (dateEl && dateEl.value || '').trim();
  const targetUni = (uniEl && uniEl.value || '').trim();
  if (!examName) {
    msg.style.color = '#fca5a5'; msg.textContent = '模試名を入力してください (赤枠の欄)';
    if (nameEl) { nameEl.style.border = '1px solid #fca5a5'; nameEl.focus(); nameEl.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    return;
  }
  if (!examDate) {
    msg.style.color = '#fca5a5'; msg.textContent = '受験日を入力してください (赤枠の欄)';
    if (dateEl) { dateEl.style.border = '1px solid #fca5a5'; dateEl.focus(); dateEl.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    return;
  }
  if (nameEl) nameEl.style.border = '1px solid rgba(255,255,255,0.15)';
  if (dateEl) dateEl.style.border = '1px solid rgba(255,255,255,0.15)';
  const checks = subjectsEl.querySelectorAll('.ex-scan-cb');
  const targets = [];
  checks.forEach(cb => {
    if (!cb.checked) return;
    const idx = cb.getAttribute('data-idx');
    const subject = subjectsEl.querySelector(`.ex-scan-subject[data-idx="${idx}"]`).value;
    const score = subjectsEl.querySelector(`.ex-scan-score[data-idx="${idx}"]`).value;
    const maxScore = subjectsEl.querySelector(`.ex-scan-maxscore[data-idx="${idx}"]`).value;
    const dev = subjectsEl.querySelector(`.ex-scan-dev[data-idx="${idx}"]`).value;
    const judge = subjectsEl.querySelector(`.ex-scan-judge[data-idx="${idx}"]`).value;
    const note = subjectsEl.querySelector(`.ex-scan-note[data-idx="${idx}"]`).value.trim();
    targets.push({ subject, score, maxScore, dev, judge, note });
  });
  if (!targets.length) { msg.style.color = '#fca5a5'; msg.textContent = '保存する科目を1つ以上選択してください'; return; }
  saveBtn.disabled = true; saveBtn.textContent = '保存中...';
  msg.style.color = '#a78bfa'; msg.textContent = `0 / ${targets.length} 件保存中...`;
  let success = 0;
  const errors = [];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    try {
      await slApiFetch('/api/exam-results', {
        method: 'POST',
        body: JSON.stringify({
          exam_name: examName,
          exam_date: examDate,
          subject: t.subject,
          score: t.score ? parseInt(t.score, 10) : undefined,
          max_score: t.maxScore ? parseInt(t.maxScore, 10) : undefined,
          deviation: t.dev ? parseFloat(t.dev) : undefined,
          judgement: t.judge || undefined,
          target_university: targetUni || undefined,
          note: t.note || undefined,
        }),
      });
      success++;
      msg.textContent = `${success} / ${targets.length} 件保存中...`;
    } catch (e) {
      errors.push(`${t.subject}: ${e.message || '失敗'}`);
    }
  }
  if (errors.length === 0) {
    const savedSubjects = targets.map(t => t.subject).join(', ');
    msg.style.color = '#86efac'; msg.textContent = `✅ ${success} 件保存完了: ${savedSubjects}`;
    await loadMyExamResults();
    triggerAutoGapAnalysis();
    setTimeout(() => { document.getElementById('exScanPreview').style.display = 'none'; }, 2800);
  } else {
    msg.style.color = '#fca5a5'; msg.innerHTML = `⚠️ ${success}件成功 / ${errors.length}件失敗<br>${errors.map(e => escapeHtml(e)).join('<br>')}`;
    if (success > 0) await loadMyExamResults();
  }
  saveBtn.disabled = false; saveBtn.textContent = '💾 選択した科目を保存';
}

async function submitExamResult() {
  const btn = document.getElementById('exSubmitBtn');
  const msg = document.getElementById('exFormMsg');
  if (!btn || btn.disabled) return;
  const name = document.getElementById('exName').value.trim();
  const date = document.getElementById('exDate').value;
  const subject = document.getElementById('exSubject').value;
  const score = document.getElementById('exScore').value;
  const maxScore = document.getElementById('exMaxScore').value;
  const dev = document.getElementById('exDeviation').value;
  const judgement = document.getElementById('exJudgement').value;
  const targetUni = document.getElementById('exTargetUni').value.trim();
  const note = document.getElementById('exNote').value.trim();
  if (!name || !date || !subject) { msg.style.color = '#fca5a5'; msg.textContent = '模試名・受験日・科目は必須'; return; }
  btn.disabled = true; btn.textContent = '保存中...';
  try {
    await slApiFetch('/api/exam-results', {
      method: 'POST',
      body: JSON.stringify({
        exam_name: name, exam_date: date, subject,
        score: score ? parseInt(score, 10) : undefined,
        max_score: maxScore ? parseInt(maxScore, 10) : undefined,
        deviation: dev ? parseFloat(dev) : undefined,
        judgement: judgement || undefined,
        target_university: targetUni || undefined,
        note: note || undefined,
      }),
    });
    msg.style.color = '#86efac'; msg.textContent = '✅ 模試結果を保存しました';
    // clear form (model+date は保持・他クリア)
    ['exScore', 'exMaxScore', 'exDeviation', 'exNote'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    document.getElementById('exJudgement').value = '';
    await loadMyExamResults();
    // Phase 4.7: アクティブカリキュラムがあれば自動 gap-analyze
    triggerAutoGapAnalysis();
  } catch (e) {
    msg.style.color = '#fca5a5'; msg.textContent = '❌ ' + (e.message || '保存失敗');
  } finally {
    btn.disabled = false; btn.textContent = '📊 結果を保存';
  }
}

async function loadMyExamResults() {
  const list = document.getElementById('exList');
  const summaryEl = document.getElementById('exLatestSummary');
  if (!list) return;
  try {
    const data = await slApiFetch('/api/exam-results/me?limit=200');
    const ext = data.external || [];
    const internal = data.internal || [];
    const all = [...ext, ...internal].sort((a, b) => (b.exam_date || '').localeCompare(a.exam_date || ''));
    // 直近サマリ
    if (data.latest_summary) {
      const ls = data.latest_summary;
      const avg = ls.average_deviation;
      const avgColor = avg >= 65 ? '#86efac' : avg >= 55 ? '#fbbf24' : '#fca5a5';
      summaryEl.innerHTML = `
        <div style="background:rgba(0,0,0,0.3); border-left:4px solid ${avgColor}; border-radius:8px; padding:0.85rem; margin-bottom:0.5rem;">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.4rem;">
            <div style="font-size:0.85rem; color:#86efac; font-weight:700;">📊 直近模試 (${escapeHtml(ls.exam_date)}) 平均偏差値: <span style="color:${avgColor}; font-size:1.2rem;">${avg}</span></div>
            <div style="display:flex; gap:0.3rem; flex-wrap:wrap;">
              ${ls.subjects.map(s => {
                const c = s.deviation >= 65 ? '#86efac' : s.deviation >= 55 ? '#fbbf24' : '#fca5a5';
                const jd = s.judgement ? ` <span style="background:rgba(255,255,255,0.1); padding:0 0.3rem; border-radius:3px;">${s.judgement}</span>` : '';
                return `<span style="background:rgba(255,255,255,0.05); color:${c}; padding:0.2rem 0.5rem; border-radius:6px; font-size:0.78rem;">${escapeHtml(s.subject)}: ${s.deviation}${jd}</span>`;
              }).join('')}
            </div>
          </div>
        </div>`;
    } else {
      summaryEl.innerHTML = '';
    }
    // 偏差値推移グラフ
    renderExamTrendChart(data.by_subject_trend || {});
    // 一覧
    if (!all.length) {
      list.innerHTML = '<div style="text-align:center; color:#71717a; padding:1rem;">📊 まだ模試結果がありません。「＋ 模試結果を追加」から登録してみよう</div>';
      return;
    }
    list.innerHTML = `
      <div style="font-size:0.78rem; color:#a1a1aa; margin-bottom:0.4rem;">📋 模試履歴 (外部 ${ext.length} 件 / 内蔵 ${internal.length} 件)</div>
      ${all.slice(0, 30).map(r => {
        const isInternal = r.source === 'internal';
        const devColor = r.deviation >= 65 ? '#86efac' : r.deviation >= 55 ? '#fbbf24' : (r.deviation ? '#fca5a5' : '#71717a');
        const sourceTag = isInternal ? '<span style="background:rgba(167,139,250,0.2); color:#c4b5fd; padding:0.1rem 0.4rem; border-radius:4px; font-size:0.7rem;">🤖 AI模試</span>' : '<span style="background:rgba(16,185,129,0.2); color:#86efac; padding:0.1rem 0.4rem; border-radius:4px; font-size:0.7rem;">📋 外部</span>';
        const delBtn = isInternal ? '' : `<button data-id="${r.id}" class="ex-del-btn" style="background:none; border:0; color:#71717a; cursor:pointer; font-size:0.85rem;">🗑</button>`;
        return `
          <div style="background:rgba(255,255,255,0.04); border-radius:8px; padding:0.7rem; margin-bottom:0.4rem;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.3rem; flex-wrap:wrap; gap:0.3rem;">
              <div style="font-weight:700; color:#e4e4e7; font-size:0.88rem;">${sourceTag} ${escapeHtml(r.exam_name)}</div>
              <div style="font-size:0.72rem; color:#71717a;">${escapeHtml(r.exam_date || '')}</div>
            </div>
            <div style="display:flex; gap:0.5rem; flex-wrap:wrap; font-size:0.78rem;">
              <span style="color:#c7d2fe;">科目: ${escapeHtml(r.subject)}</span>
              ${r.deviation ? `<span style="color:${devColor}; font-weight:700;">偏差値 ${r.deviation}</span>` : ''}
              ${r.score !== null && r.score !== undefined ? `<span style="color:#a1a1aa;">${r.score}${r.max_score ? '/' + r.max_score : ''}点</span>` : ''}
              ${r.judgement ? `<span style="color:#fbbf24;">判定 ${r.judgement}</span>` : ''}
              ${r.target_university ? `<span style="color:#a1a1aa;">→ ${escapeHtml(r.target_university)}</span>` : ''}
            </div>
            ${r.note ? `<div style="font-size:0.78rem; color:#d4d4d8; margin-top:0.3rem;">${escapeHtml(r.note)}</div>` : ''}
            <div style="text-align:right; margin-top:0.2rem;">${delBtn}</div>
          </div>`;
      }).join('')}`;
    list.querySelectorAll('.ex-del-btn').forEach(b => b.addEventListener('click', () => deleteExamResult(b.getAttribute('data-id'))));
  } catch (e) {
    console.error('loadMyExamResults failed:', e);
    list.innerHTML = `<div style="text-align:center; color:#fca5a5; padding:1rem;">⚠️ 読み込み失敗 (${escapeHtml(e.message || '')})</div>`;
  }
}

function renderExamTrendChart(trendBySubj) {
  const canvas = document.getElementById('exTrendChart');
  const wrap = document.getElementById('exTrendWrap');
  if (!canvas || !wrap || !window.Chart) return;
  const subjects = Object.keys(trendBySubj);
  if (!subjects.length) {
    wrap.style.display = 'none';
    return;
  }
  wrap.style.display = '';
  // 全日付を集めて時系列順にソート
  const allDates = new Set();
  subjects.forEach(s => trendBySubj[s].forEach(p => allDates.add(p.date)));
  const labels = Array.from(allDates).sort();
  const palette = ['#6366f1', '#10b981', '#ec4899', '#f59e0b', '#8b5cf6', '#06b6d4', '#fbbf24', '#fb7185'];
  const datasets = subjects.map((s, i) => ({
    label: s,
    data: labels.map(d => {
      const point = trendBySubj[s].find(p => p.date === d);
      return point ? point.deviation : null;
    }),
    borderColor: palette[i % palette.length],
    backgroundColor: palette[i % palette.length] + '33',
    spanGaps: true,
    tension: 0.2,
  }));
  if (_exTrendChart) _exTrendChart.destroy();
  _exTrendChart = new Chart(canvas, {
    type: 'line',
    data: { labels, datasets },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { labels: { color: '#a1a1aa', font: { size: 10 } } } },
      scales: {
        x: { ticks: { color: '#a1a1aa', font: { size: 9 } }, grid: { color: 'rgba(255,255,255,0.05)' } },
        y: { ticks: { color: '#a1a1aa' }, grid: { color: 'rgba(255,255,255,0.05)' }, suggestedMin: 35, suggestedMax: 75 },
      },
    },
  });
}

async function deleteExamResult(id) {
  if (!confirm('この模試結果を削除しますか?')) return;
  try {
    await slApiFetch(`/api/exam-results/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await loadMyExamResults();
  } catch (e) {
    alert('削除失敗: ' + (e.message || ''));
  }
}


// ==========================================================================
// 🎯 AI 弱点プリント生成 (Phase 4.6)
// ==========================================================================
// 📺 2026-10-10 D2: 弱点プリントの見出しは「(AI 問題作成)」。スタサプの回を返せる対象生徒 (授業コースの在籍生・
//   講の一覧の取込済み) だけ「＋スタサプの回」を足す。非 200 (AIなし枠・旧サーバ) は足さない。
async function _wpSapuriHeading() {
  const el = document.getElementById('wpSapuriSuffix');
  if (!el || el._wpChecked) return;
  el._wpChecked = true;
  try {
    const st = await slApiFetch('/api/student/sapuri/status');
    if (st && st.eligible === true && st.lessons_loaded === true) el.textContent = ' ＋スタサプの回';
  } catch (_) { /* 対象外と同じ扱い */ }
}

function bindWeakPointButtons() {
  _wpSapuriHeading();
  // subject options 投入 + 弱点 hint
  const sel = document.getElementById('wpSubject');
  if (sel && !sel.options.length) {
    sel.innerHTML = '<option value="">-- 選択 --</option>' + SP_SUBJECTS.map(s => `<option value="${s}">${s}</option>`).join('');
    sel.addEventListener('change', updateWpSubjectHint);
  }
  const toggle = document.getElementById('wpToggleBtn');
  const cancel = document.getElementById('wpCancelBtn');
  const submit = document.getElementById('wpSubmitBtn');
  if (toggle && !toggle._wpBound) {
    toggle.addEventListener('click', async () => {
      const w = document.getElementById('wpFormWrap');
      const isOpen = w.style.display !== 'none';
      w.style.display = isOpen ? 'none' : '';
      if (!isOpen) {
        // 模試結果から弱点科目を auto-suggest
        await autoSuggestWeakSubject();
      }
    });
    toggle._wpBound = true;
  }
  if (cancel && !cancel._wpBound) {
    cancel.addEventListener('click', () => { document.getElementById('wpFormWrap').style.display = 'none'; });
    cancel._wpBound = true;
  }
  if (submit && !submit._wpBound) {
    submit.addEventListener('click', generateWeakPointWorksheet);
    submit._wpBound = true;
  }
}

async function autoSuggestWeakSubject() {
  const sel = document.getElementById('wpSubject');
  const hint = document.getElementById('wpSubjectHint');
  if (!sel || !hint) return;
  try {
    const data = await slApiFetch('/api/exam-results/me?limit=50');
    const trend = data.by_subject_trend || {};
    // 各科目の最新偏差値を収集 → 偏差値が一番低いものを suggest
    const latests = [];
    Object.keys(trend).forEach(s => {
      const arr = trend[s] || [];
      if (arr.length && arr[0].deviation != null) {
        latests.push({ subject: s, deviation: arr[0].deviation });
      }
    });
    if (!latests.length) {
      hint.textContent = '💡 模試結果がまだありません。「📊 模試結果を追加」から登録すると、AI が弱点を自動検出します。';
      hint.style.color = '#a1a1aa';
      return;
    }
    latests.sort((a, b) => a.deviation - b.deviation);
    const weakest = latests[0];
    if (sel.value === '') sel.value = weakest.subject;
    hint.textContent = `💡 直近模試で偏差値が低い順: ${latests.slice(0, 3).map(x => `${x.subject}(${x.deviation})`).join(' / ')} → 推奨「${weakest.subject}」を自動選択`;
    hint.style.color = '#86efac';
  } catch (e) {
    hint.textContent = '';
  }
}

function updateWpSubjectHint() {
  // 個別 hint 更新 (科目変更時)
  const hint = document.getElementById('wpSubjectHint');
  if (hint) hint.textContent = '';
}

async function generateWeakPointWorksheet() {
  const btn = document.getElementById('wpSubmitBtn');
  const msg = document.getElementById('wpMsg');
  const result = document.getElementById('wpResult');
  if (!btn || btn.disabled) return;
  const subject = document.getElementById('wpSubject').value;
  const topic = document.getElementById('wpTopic').value.trim();
  const num = parseInt(document.getElementById('wpNum').value, 10) || 8;
  const uni = document.getElementById('wpUni').value.trim();
  if (!subject) { msg.style.color = '#fca5a5'; msg.textContent = '科目を選択してください'; return; }
  if (num < 3 || num > 15) { msg.style.color = '#fca5a5'; msg.textContent = '問題数は 3-15 で指定'; return; }

  btn.disabled = true; btn.textContent = '🤖 AI が問題作成中... (30秒〜数分)';
  msg.style.color = '#fbbf24'; msg.textContent = '🎯 弱点を分析して問題を生成しています...';
  result.innerHTML = '';
  try {
    const data = await slApiFetch('/api/weak-points/generate-worksheet', {
      method: 'POST',
      timeoutMs: SL_WORKSHEET_AI_TIMEOUT_MS,
      longApi: true,
      body: JSON.stringify({
        subject, topic: topic || undefined, num_problems: num, target_university: uni || undefined,
      }),
    });
    msg.style.color = '#86efac'; msg.textContent = `✅ 弱点プリントを生成しました (${data.problems.length} 問)`;
    result.innerHTML = renderWorksheet(data);
    // 印刷ボタンと解答 toggle
    const printBtn = document.getElementById('wpPrintBtn');
    const ansToggle = document.getElementById('wpAnsToggleBtn');
    if (printBtn) printBtn.addEventListener('click', () => printWorksheet(data));
    if (ansToggle) ansToggle.addEventListener('click', () => {
      document.querySelectorAll('.wp-ans-block').forEach(el => {
        el.style.display = el.style.display === 'none' ? '' : 'none';
      });
      ansToggle.textContent = ansToggle.textContent.includes('表示') ? '🙈 解答を隠す' : '👁 解答を表示';
    });
  } catch (e) {
    msg.style.color = '#fca5a5'; msg.textContent = '❌ ' + (e.message || '生成失敗');
  } finally {
    btn.disabled = false; btn.textContent = '✨ 弱点プリントを生成 (30秒〜数分)';
  }
}

// 📺 AI 弱点プリントの「その弱点の回」(サーバ照合の sapuri_lessons・0〜1 件)。形の崩れた要素は捨てる。
function _wpSapuriRecs(d) {
  return ((d && Array.isArray(d.sapuri_lessons)) ? d.sapuri_lessons : []).filter(r => sapuriRecText(r));
}

function renderWorksheet(d) {
  const probsHtml = (d.problems || []).map(p => {
    const diffColor = { '易': '#86efac', '標準': '#fbbf24', '応用': '#f97316', '発展': '#fca5a5' }[p.difficulty] || '#a1a1aa';
    return `
      <div style="background:rgba(255,255,255,0.04); border-radius:8px; padding:0.85rem; margin-bottom:0.6rem; page-break-inside:avoid;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.4rem;">
          <div style="font-weight:700; color:#fbbf24;">問題 ${p.no}</div>
          <span style="background:rgba(255,255,255,0.1); color:${diffColor}; padding:0.1rem 0.5rem; border-radius:4px; font-size:0.72rem; font-weight:700;">${escapeHtml(p.difficulty)}</span>
        </div>
        <div style="color:#e4e4e7; font-size:0.92rem; white-space:pre-wrap; margin-bottom:0.5rem; line-height:1.6;">${escapeHtml(p.question)}</div>
        <div class="wp-ans-block" style="background:rgba(16,185,129,0.08); border-left:3px solid #10b981; padding:0.5rem 0.75rem; border-radius:6px; margin-top:0.4rem;">
          <div style="font-weight:700; color:#86efac; font-size:0.78rem; margin-bottom:0.2rem;">✅ 解答</div>
          <div style="color:#e4e4e7; font-size:0.85rem; white-space:pre-wrap;">${escapeHtml(p.answer)}</div>
        </div>
        <div class="wp-ans-block" style="background:rgba(99,102,241,0.08); border-left:3px solid #6366f1; padding:0.5rem 0.75rem; border-radius:6px; margin-top:0.3rem;">
          <div style="font-weight:700; color:#c7d2fe; font-size:0.78rem; margin-bottom:0.2rem;">💡 解説</div>
          <div style="color:#d4d4d8; font-size:0.85rem; white-space:pre-wrap; line-height:1.6;">${escapeHtml(p.explanation)}</div>
        </div>
      </div>`;
  }).join('');
  // 📺 2026-10-10 段階 B: サーバが照合した「その弱点の回」(sapuri_lessons) だけを出す。AI が書いたスタサプ (旧 sapuri_lectures) は
  //   出さない (D1/D2)。対象外の生徒・照合できない弱点は [] → 欄ごと出さない。講座だけ (Tier 3) なら講座名だけの行。
  const sapuriRecs = _wpSapuriRecs(d);
  const lecturesHtml = sapuriRecs.map(r => `
    <div style="background:rgba(251,113,133,0.08); border-left:3px solid #fb7185; border-radius:6px; padding:0.55rem 0.7rem; margin-bottom:0.4rem; min-width:0;">
      ${sapuriRecLineHtml(r, { fontSize: '0.86rem', marginTop: '0' })}
    </div>`).join('');
  return `
    <div style="background:rgba(0,0,0,0.3); border-radius:10px; padding:1rem;">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.5rem; margin-bottom:0.7rem;">
        <div>
          <div style="font-size:0.92rem; color:#fbbf24; font-weight:800;">📋 ${escapeHtml(d.subject)} 弱点プリント</div>
          <div style="font-size:0.78rem; color:#a1a1aa; margin-top:0.2rem;">テーマ: ${escapeHtml(d.topic_used)}</div>
        </div>
        <div style="display:flex; gap:0.3rem;">
          <button id="wpAnsToggleBtn" type="button" style="background:rgba(99,102,241,0.2); color:#c7d2fe; border:0; padding:0.4rem 0.7rem; border-radius:6px; cursor:pointer; font-size:0.78rem;">🙈 解答を隠す</button>
          <button id="wpPrintBtn" type="button" style="background:linear-gradient(135deg,#10b981,#34d399); color:#fff; border:0; padding:0.4rem 0.8rem; border-radius:6px; cursor:pointer; font-size:0.78rem; font-weight:700;">🖨 印刷</button>
        </div>
      </div>
      ${d.weak_point_analysis ? `<div style="background:rgba(245,158,11,0.08); border-left:3px solid #f59e0b; padding:0.55rem 0.75rem; border-radius:6px; margin-bottom:0.7rem; font-size:0.85rem; color:#e4e4e7;">🎯 <strong style="color:#fbbf24;">弱点分析:</strong> ${escapeHtml(d.weak_point_analysis)}</div>` : ''}
      ${probsHtml}
      ${lecturesHtml ? `
        <div style="margin-top:1rem; padding-top:0.7rem; border-top:1px solid rgba(255,255,255,0.1);">
          <div style="font-size:0.88rem; color:#fda4af; font-weight:700; margin-bottom:0.4rem;">📺 この弱点のスタサプ</div>
          ${lecturesHtml}
        </div>` : ''}
    </div>`;
}

function printWorksheet(d) {
  const probsHtml = (d.problems || []).map(p => `
    <div style="page-break-inside:avoid; margin-bottom:1rem; border-bottom:1px solid #ccc; padding-bottom:0.7rem;">
      <h3 style="margin:0 0 0.3rem 0;">問題 ${p.no} <span style="font-size:0.7em; background:#eee; padding:1px 5px; border-radius:3px;">${escapeHtml(p.difficulty)}</span></h3>
      <div style="white-space:pre-wrap; line-height:1.6;">${escapeHtml(p.question)}</div>
      <div style="margin-top:0.5rem; padding:0.4rem; background:#f0fdf4;"><strong>解答:</strong> ${escapeHtml(p.answer)}</div>
      <div style="margin-top:0.3rem; padding:0.4rem; background:#eff6ff;"><strong>解説:</strong> ${escapeHtml(p.explanation)}</div>
    </div>`).join('');
  const lectHtml = _wpSapuriRecs(d).map(r => sapuriRecText(r)).filter(Boolean)
    .map(t => `<li style="margin-bottom:0.3rem;">${escapeHtml(t)}</li>`).join('');
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${escapeHtml(d.subject)} 弱点プリント</title>
    <style>body{font-family:'Hiragino Sans','Yu Gothic',sans-serif; padding:2rem; max-width:800px; margin:0 auto; line-height:1.6;} h1{border-bottom:2px solid #333;} h3{margin-top:1rem;} @media print { body{padding:1rem;} }</style>
    </head><body>
    <h1>📋 ${escapeHtml(d.subject)} 弱点プリント</h1>
    <p><strong>テーマ:</strong> ${escapeHtml(d.topic_used)}</p>
    ${d.weak_point_analysis ? `<div style="background:#fef3c7; padding:0.7rem; border-left:4px solid #f59e0b; margin:1rem 0;"><strong>🎯 弱点分析:</strong> ${escapeHtml(d.weak_point_analysis)}</div>` : ''}
    <hr>
    ${probsHtml}
    ${lectHtml ? `<h2>📺 この弱点のスタサプ</h2><ul>${lectHtml}</ul>` : ''}
    </body></html>`;
  const w = window.open('', '_blank');
  if (!w) { alert('ポップアップがブロックされました'); return; }
  w.document.write(html);
  w.document.close();
  setTimeout(() => w.print(), 500);
}


// ==========================================================================
// 📊 ギャップ分析 (Phase 4.7) - 模試追加 → 自動カリキュラム修正提案
// ==========================================================================
async function triggerAutoGapAnalysis() {
  // _cuLastList に active カリキュラムがあるか確認 → なければ skip
  if (!_cuLastList || !_cuLastList.length) {
    // まだ load されていない場合は load してから判定
    try {
      const data = await slApiFetch('/api/curricula/me');
      _cuLastList = data.curricula || [];
    } catch { return; }
  }
  const active = (_cuLastList || []).find(c => c.status === 'active');
  if (!active) return;
  // 通知 + 分析開始
  const seq = ++_gapSeq;
  try {
    showGapAnalysisModal('loading', { curriculum: active, seq });
    const data = await slApiFetch(`/api/curricula/${encodeURIComponent(active.id)}/gap-analyze`, { method: 'POST', timeoutMs: SL_GAP_ANALYZE_TIMEOUT_MS, longApi: true });
    showGapAnalysisModal('result', { curriculum: active, ...data, seq });
  } catch (e) {
    console.error('gap analyze failed:', e);
    showGapAnalysisModal('error', { curriculum: active, error: e.message, seq });
  }
}

// 🔢 2026-10-19: ギャップ分析は 1 回に数分かかりうる (降格)・模試を 1 科目保存するたびに自動で走る。
//   要求ごとに連番を振り、古い答えは捨てる (後から届いた前の分析で新しい分析を上書きしない)・
//   閉じた後に届いた答えではモーダルを開き直さない (次の科目を入力中に勝手に開かない)。
let _gapSeq = 0;
let _gapDismissedSeq = 0;
function _gapDismiss(modal) { _gapDismissedSeq = _gapSeq; modal.style.display = 'none'; }

function showGapAnalysisModal(state, ctx) {
  if (ctx && ctx.seq != null) {
    if (ctx.seq !== _gapSeq) return;                                  // 古い要求の答え
    if (state !== 'loading' && _gapDismissedSeq >= ctx.seq) return;   // 閉じた後に届いた答え
  }
  let modal = document.getElementById('gapAnalysisModal');
  // 開く前に見えていたか (作るときの cssText に display:flex が入るので、作った後の display では判定できない)
  const wasOpen = !!modal && modal.style.display === 'flex';
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'gapAnalysisModal';
    modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.7); z-index:9999; display:flex; align-items:flex-start; justify-content:center; padding:2rem; overflow-y:auto;';
    modal.innerHTML = `
      <div style="background:#0f172a; border:1px solid rgba(167,139,250,0.4); border-radius:14px; padding:1.5rem; max-width:760px; width:100%;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:1rem;">
          <h3 style="margin:0; color:#c4b5fd;">📊 AI ギャップ分析 (志望校 vs 現状)</h3>
          <button id="gapModalClose" type="button" style="background:none; border:0; color:#a1a1aa; font-size:1.5rem; cursor:pointer;">×</button>
        </div>
        <div id="gapModalBody"></div>
      </div>`;
    document.body.appendChild(modal);
    modal.querySelector('#gapModalClose').addEventListener('click', () => _gapDismiss(modal));
    // 開いた直後 (0.8 秒) の背景クリックは閉じない (開いたボタンの二重押しの 2 回目が背景に当たる)
    modal.addEventListener('click', e => { if (e.target === modal && Date.now() - (modal._openedAt || 0) > 800) _gapDismiss(modal); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && modal.style.display === 'flex') _gapDismiss(modal); });
  }
  if (!wasOpen) modal._openedAt = Date.now();
  modal.style.display = 'flex';
  const body = modal.querySelector('#gapModalBody');

  if (state === 'loading') {
    body.innerHTML = `
      <div style="text-align:center; padding:2rem; color:#a1a1aa;">
        <div style="font-size:2.5rem; margin-bottom:0.5rem;">🤖</div>
        <div>AI が「${escapeHtml(ctx.curriculum.target_university || '志望校')}」までのギャップを分析中... (30秒〜数分)</div>
        <div style="font-size:0.8rem; color:#71717a; margin-top:0.5rem;">模試結果 + 現行カリキュラムを総合判断</div>
      </div>`;
    return;
  }
  if (state === 'error') {
    body.innerHTML = `<div style="color:#fca5a5; padding:1rem;">❌ 分析失敗: ${escapeHtml(ctx.error || '')}</div>`;
    return;
  }
  // result
  const a = ctx.analysis || {};
  const subjGapsHtml = (a.subject_gaps || []).map(s => {
    const pColor = { '高': '#fca5a5', '中': '#fbbf24', '低': '#86efac' }[s.priority] || '#a1a1aa';
    const gap = typeof s.gap === 'number' ? s.gap : (s.target - s.current);
    return `
      <div style="background:rgba(255,255,255,0.04); border-left:3px solid ${pColor}; border-radius:6px; padding:0.6rem 0.75rem; margin-bottom:0.4rem;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.3rem;">
          <div>
            <span style="font-weight:700; color:#e4e4e7;">${escapeHtml(s.subject)}</span>
            <span style="background:rgba(255,255,255,0.1); color:${pColor}; padding:0.1rem 0.5rem; border-radius:4px; font-size:0.7rem; margin-left:0.4rem;">優先度${escapeHtml(s.priority)}</span>
          </div>
          <div style="font-size:0.85rem;">
            <span style="color:#a1a1aa;">現状 ${s.current}</span>
            <span style="color:#71717a;"> → 目標 </span>
            <span style="color:#86efac;">${s.target}</span>
            <span style="color:${gap > 0 ? '#fca5a5' : '#86efac'}; font-weight:700; margin-left:0.4rem;">(${gap > 0 ? '+' : ''}${gap})</span>
          </div>
        </div>
        ${s.trend_comment ? `<div style="font-size:0.78rem; color:#a1a1aa; margin-top:0.2rem;">📈 ${escapeHtml(s.trend_comment)}</div>` : ''}
      </div>`;
  }).join('');
  const adjustments = a.phase_adjustments || [];
  const adjHtml = adjustments.map((adj, i) => `
    <div style="background:rgba(167,139,250,0.06); border:1px solid rgba(167,139,250,0.3); border-radius:8px; padding:0.7rem; margin-bottom:0.4rem;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.3rem;">
        <div style="font-weight:700; color:#c4b5fd; font-size:0.88rem;">📝 ${escapeHtml(adj.phase_name || `フェーズ${(adj.phase_index||0)+1}`)}</div>
        <span style="background:rgba(167,139,250,0.2); color:#c4b5fd; padding:0.1rem 0.5rem; border-radius:4px; font-size:0.72rem; font-weight:700;">${escapeHtml(adj.action || '修正')}</span>
      </div>
      <div style="font-size:0.85rem; color:#e4e4e7; margin-bottom:0.3rem;">${escapeHtml(adj.detail || '')}</div>
      ${adj.new_materials && adj.new_materials.length ? `<div style="font-size:0.78rem; color:#a1a1aa;">📚 追加教材: ${adj.new_materials.map(m => `<span style="background:rgba(99,102,241,0.15); color:#c7d2fe; padding:0.1rem 0.4rem; border-radius:4px; margin-right:0.2rem; display:inline-block; margin-bottom:0.2rem;">${escapeHtml(m)}</span>`).join('')}</div>` : ''}
      ${(Array.isArray(adj.new_sapuri) && adj.new_sapuri.length && Array.isArray(adj.new_sapuri_lectures) && adj.new_sapuri_lectures.length) ? `<div style="font-size:0.78rem; color:#a1a1aa; margin-top:0.2rem;">追加: ${adj.new_sapuri_lectures.map(m => `<span style="background:rgba(251,113,133,0.15); color:#fda4af; padding:0.1rem 0.4rem; border-radius:4px; margin-right:0.2rem; display:inline-block; margin-bottom:0.2rem;">📺 スタサプ：${escapeHtml(m)}</span>`).join('')}</div>` : ''}
    </div>
  `).join('');

  body.innerHTML = `
    <div style="background:rgba(0,0,0,0.3); border-radius:8px; padding:0.85rem; margin-bottom:0.8rem;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.5rem; flex-wrap:wrap; gap:0.4rem;">
        <div style="font-weight:700; color:#fbbf24;">🎯 ${escapeHtml(ctx.curriculum.target_university)}${ctx.curriculum.target_faculty ? ` <span style="color:#a1a1aa; font-size:0.85rem;">${escapeHtml(ctx.curriculum.target_faculty)}</span>` : ''}</div>
        <div style="font-size:0.85rem; color:#a1a1aa;">入試まで ${ctx.remain_days} 日</div>
      </div>
      <div style="display:flex; gap:0.7rem; flex-wrap:wrap; font-size:0.85rem;">
        <div style="background:rgba(99,102,241,0.15); color:#c7d2fe; padding:0.3rem 0.7rem; border-radius:6px;">目標偏差値: <strong>${escapeHtml(String(a.target_deviation || '?'))}</strong></div>
        <div style="background:rgba(255,255,255,0.05); color:#e4e4e7; padding:0.3rem 0.7rem; border-radius:6px;">現状: <strong>${escapeHtml(String(a.current_average || '?'))}</strong></div>
      </div>
    </div>
    ${a.gap_summary ? `<div style="background:rgba(245,158,11,0.08); border-left:4px solid #f59e0b; padding:0.7rem; border-radius:6px; margin-bottom:0.8rem; font-size:0.88rem; color:#e4e4e7;">📊 <strong style="color:#fbbf24;">総合分析:</strong> ${escapeHtml(a.gap_summary)}</div>` : ''}
    <div style="font-weight:700; color:#c4b5fd; font-size:0.9rem; margin-bottom:0.4rem;">📐 科目別ギャップ</div>
    ${subjGapsHtml}
    ${adjustments.length ? `
      <div style="font-weight:700; color:#c4b5fd; font-size:0.9rem; margin:0.8rem 0 0.4rem;">✏️ カリキュラム修正提案</div>
      ${adjHtml}
    ` : '<div style="text-align:center; color:#71717a; padding:0.8rem;">大きな修正提案はありません (現行カリキュラムで順調)</div>'}
    ${a.overall_recommendation ? `<div style="background:rgba(16,185,129,0.08); border-left:4px solid #10b981; padding:0.7rem; border-radius:6px; margin-top:0.8rem; font-size:0.88rem; color:#e4e4e7;">💪 <strong style="color:#86efac;">戦略アドバイス:</strong> ${escapeHtml(a.overall_recommendation)}</div>` : ''}
    ${adjustments.length ? `
      <div style="display:flex; gap:0.5rem; margin-top:1rem;">
        <button id="gapApplyBtn" type="button" style="flex:1; padding:0.75rem; background:linear-gradient(135deg,#a78bfa,#ec4899); border:0; border-radius:8px; color:#fff; font-weight:800; cursor:pointer;">✨ AI 提案をカリキュラムに反映 (${adjustments.length} 件)</button>
        <button id="gapDismissBtn" type="button" style="padding:0.75rem 1.2rem; background:rgba(255,255,255,0.08); border:0; border-radius:8px; color:#a1a1aa; cursor:pointer;">後で考える</button>
      </div>
      <div id="gapApplyMsg" style="margin-top:0.5rem; font-size:0.78rem; min-height:1em;"></div>
    ` : `
      <div style="margin-top:1rem; text-align:center;">
        <button id="gapDismissBtn" type="button" style="padding:0.75rem 1.5rem; background:rgba(255,255,255,0.08); border:0; border-radius:8px; color:#c7d2fe; cursor:pointer;">確認した</button>
      </div>
    `}
    <div style="font-size:0.7rem; color:#71717a; margin-top:0.7rem; text-align:right;">model: ${escapeHtml(ctx.model || 'gemini-2.5-flash')} ・ AI による参考分析 (最終判断は塾長と相談)</div>`;

  const dismissBtn = body.querySelector('#gapDismissBtn');
  if (dismissBtn) dismissBtn.addEventListener('click', () => modal.style.display = 'none');
  const applyBtn = body.querySelector('#gapApplyBtn');
  if (applyBtn) applyBtn.addEventListener('click', async () => {
    if (!confirm(`カリキュラムに ${adjustments.length} 件の修正を反映しますか?`)) return;
    applyBtn.disabled = true; applyBtn.textContent = '反映中...';
    const m = body.querySelector('#gapApplyMsg');
    try {
      const res = await slApiFetch(`/api/curricula/${encodeURIComponent(ctx.curriculum.id)}/apply-gap-fix`, {
        method: 'POST',
        body: JSON.stringify({ phase_adjustments: adjustments }),
      });
      m.style.color = '#86efac'; m.textContent = `✅ ${res.applied} 件のフェーズに反映しました`;
      applyBtn.textContent = '✅ 反映完了';
      // カリキュラム一覧を更新
      if (typeof loadMyCurricula === 'function') await loadMyCurricula();
      setTimeout(() => { modal.style.display = 'none'; }, 1500);
    } catch (e) {
      m.style.color = '#fca5a5'; m.textContent = '❌ ' + (e.message || '反映失敗');
      applyBtn.disabled = false; applyBtn.textContent = `✨ AI 提案をカリキュラムに反映 (${adjustments.length} 件)`;
    }
  });
}

// ============================================================
// 📚 宿題セクション (Phase 5 - 国公立難関大学コース + 同等プラン限定)
// 塾長指示 2026-05-24: 国公立難関大学コースの子達に宿題タブを追加
// ============================================================
function _hwEscape(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

// ⏰ 〆 (2026-10-18 塾長「②の残りも作っておいて」): 期限は JST の今日と日付の文字列で比べる (端末のタイムゾーンに依らない・サーバと同じ)。
//   判定と文言は hw-notice.js (dueState / dueChipText) の 1 か所 (読めない端末だけ同じ規則に倒す)。クラス宿題の期限と、
//   クラス自動宿題のドリルの 〆 (サーバの due_date = 題名の「〆M/D」) の両方に使う
function _hwJstToday() { return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); }
function _hwDueState(dueDate, today) {
  const HN = _hwNotice();
  if (HN && HN.dueState) return HN.dueState(dueDate, today);
  const d = String(dueDate == null ? '' : dueDate).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return '';
  return d < today ? 'over' : (d === today ? 'today' : '');
}
function _hwDueChipText(st) {
  const HN = _hwNotice();
  if (HN && HN.dueChipText) return HN.dueChipText(st);
  return st === 'over' ? '〆を過ぎました' : (st === 'today' ? '〆今日' : '');
}
function _hwDueDateBadge(dueDate, status) {
  if (!dueDate) return '';
  const today = _hwJstToday();
  const d = String(dueDate).slice(0, 10);
  if (status === 'completed') {
    return `<span style="font-size:0.74rem; padding:2px 7px; background:rgba(52,211,153,0.18); color:#6ee7b7; border-radius:8px;">期限 ${_hwEscape(d)}</span>`;
  }
  const st = _hwDueState(d, today);
  if (st === 'over') {
    return `<span style="font-size:0.74rem; padding:2px 7px; background:rgba(239,68,68,0.18); color:#fca5a5; border-radius:8px; font-weight:bold;">⚠ ${_hwEscape(_hwDueChipText(st))} (${_hwEscape(d)})</span>`;
  }
  if (st === 'today') {
    return `<span style="font-size:0.74rem; padding:2px 7px; background:rgba(251,146,60,0.22); color:#fed7aa; border-radius:8px; font-weight:bold;">⏰ ${_hwEscape(_hwDueChipText(st))}</span>`;
  }
  const days = /^\d{4}-\d{2}-\d{2}$/.test(d) ? Math.round((Date.parse(d + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000) : NaN;
  if (days <= 3) {
    return `<span style="font-size:0.74rem; padding:2px 7px; background:rgba(251,191,36,0.16); color:#fde68a; border-radius:8px;">あと ${days} 日 (${_hwEscape(dueDate)})</span>`;
  }
  return `<span style="font-size:0.74rem; padding:2px 7px; background:rgba(255,255,255,0.06); color:#a1a1aa; border-radius:8px;">期限 ${_hwEscape(dueDate)}</span>`;
}

// 🆕 新しい宿題 (2026-10-15 塾長決定「アプリを開けば分かる」: 宿題・ドリルのお知らせは LINE でなくアプリの中で)。
//   数え方と「見た」の記録は hw-notice.js (class.html と共通)。新しい = 未提出で、この端末で前に宿題欄を見たときに
//   無かったもの (記録が無ければ届いて 72 時間以内)。hw-notice.js が読めなかった端末では今までどおり (🆕 も文言の変化も無し)。
//   ★AJHwNotice は必ず _hwNotice() 経由で使う (無ければ null が返る)
let _hwNewIds = { d: {}, h: {} };   // いま描く一覧で 🆕 新着を付ける ID (ドリル / クラス宿題)
function _hwNotice() { return (typeof window !== 'undefined' && window.AJHwNotice) ? window.AJHwNotice : null; }
function _hwSid() {
  try { const s = getCurrentStudent(); return (s && s.id != null) ? String(s.id) : ''; } catch (_) { return ''; }
}
function _hwIsNew(map, id) { return !!map && id != null && Object.prototype.hasOwnProperty.call(map, String(id)); }
const _HW_NEW_BADGE = '<span style="font-size:0.72rem; padding:2px 7px; background:rgba(236,72,153,0.22); color:#fbcfe8; border:1px solid rgba(236,72,153,0.55); border-radius:8px; font-weight:bold;">🆕 新着</span>';

// 📝 記号の解答用紙 (2026-10-18 塾長「◎のとおりでお願いします…記号問題がいい」)。描き方・下書き・提出は hw-sheet.js (class.html と共通)。
//   宿題一覧の answer_sheet_ready が true のときだけ使う (静的が API より先に出た窓・表が無い DB では今までどおり)。
//   解答用紙の宿題には「✅ 完了する」を出さない (完了 = 提出・サーバも /complete を 400 で止める)。
//   ★AJHwSheet は必ず _hwSheetLib() 経由で使う (hw-sheet.js が読めない端末では null)
let _hwSheetReady = false;
function _hwSheetLib() { return (typeof window !== 'undefined' && window.AJHwSheet) ? window.AJHwSheet : null; }
function _hwSheetState(item) {
  if (!item || !item.answer_sheet || !_hwSheetReady) return 'none';
  const L = _hwSheetLib();
  return L ? L.state(item, true) : 'noscript';
}
// サーバの日時 (naive UTC) → JST 'YYYY-MM-DD HH:MM' (以前は文字列を切っただけで 9 時間早く出ていた)
function _hwJst(ts) {
  const L = _hwSheetLib();
  if (L) return L.fmtJst(ts);
  return String(ts == null ? '' : ts).slice(0, 16).replace('T', ' ');
}

function _renderHomeworkItem(item) {
  const sheetSt = _hwSheetState(item);
  const isOpen = item.status === 'open';   // 解答用紙の宿題も同じ (提出で completed・やり直しで open に戻る = hw-notice.js と同じ数え方)
  const newBadge = (isOpen && _hwIsNew(_hwNewIds.h, item.id)) ? _HW_NEW_BADGE : '';
  const dueBadge = _hwDueDateBadge(item.due_date, item.status);
  // 科目 'chugaku' は中学(高校受験)ドリルへの内部キー。生の chugaku を生徒に見せない
  // (mypage.html の SUBJ_JA と同じ規約)。★mypage は単元(topic)バッジを描かないので、
  // class.html と違ってここでバッジを消すと科目も単元も何も出なくなる。必ず出すこと。
  let _subjLabel = item.subject === 'chugaku' ? '中学' : item.subject;
  const subjectBadge = _subjLabel
    ? `<span style="font-size:0.72rem; padding:2px 7px; background:rgba(99,102,241,0.2); color:#a5b4fc; border-radius:8px; margin-right:6px;">${_hwEscape(_subjLabel)}</span>`
    : '';
  const desc = item.description
    ? `<div style="color:#cbd5e1; font-size:0.86rem; line-height:1.6; margin-top:6px; white-space:pre-wrap;">${_hwEscape(item.description)}</div>`
    : '';
  // 📝 解答用紙を提出済みなら点数 (📝 8/10) と「期限後」も出す
  const _sheetScore = (sheetSt === 'submitted' && _hwSheetLib()) ? _hwSheetLib().scoreText(item.answer_sheet) : '';
  const _sheetLate = (sheetSt === 'submitted' && item.answer_sheet.late)
    ? ` <span style="font-size:0.72rem; padding:1px 7px; background:rgba(251,191,36,0.18); color:#fde68a; border-radius:8px;">期限後</span>` : '';
  const completedBlock = (!isOpen && item.completed_at)
    ? `<div style="margin-top:8px; padding:8px 11px; background:rgba(52,211,153,0.08); border-left:3px solid #34d399; border-radius:6px; font-size:0.78rem; color:#6ee7b7;">
         ✅ ${sheetSt === 'submitted' ? '提出' : '完了'} (${_hwEscape(_hwJst(item.completed_at))})${_sheetScore ? ' ' + _hwEscape(_sheetScore) : ''}${_sheetLate}
         ${item.student_note ? `<div style="color:#cbd5e1; margin-top:4px; white-space:pre-wrap;">${_hwEscape(item.student_note)}</div>` : ''}
       </div>`
    : '';
  // 📄 添付プリント (配布プリント) があれば「PDFを開く」ボタン
  const printBtn = (item.attachment_print && item.attachment_print.id)
    ? `<button type="button" data-hw-print="${_hwEscape(item.attachment_print.id)}" style="margin-top:10px; margin-right:8px; padding:8px 14px; background:rgba(59,130,246,0.18); color:#93c5fd; border:1px solid rgba(59,130,246,0.4); border-radius:8px; font-weight:bold; font-size:0.84rem; cursor:pointer;">📄 PDFを開く${item.attachment_print.title ? '（' + _hwEscape(item.attachment_print.title) + '）' : ''}</button>`
    : '';
  let completeBtn = (isOpen && sheetSt === 'none')
    ? `<button type="button" data-hw-complete="${_hwEscape(item.id)}" style="margin-top:10px; padding:8px 16px; background:linear-gradient(135deg,#34d399,#10b981); color:#fff; border:0; border-radius:8px; font-weight:bold; font-size:0.86rem; cursor:pointer;">✅ 完了する</button>`
    : '';
  if (sheetSt === 'open') {
    completeBtn = `<button type="button" data-hw-sheet="${_hwEscape(item.id)}" style="margin-top:10px; min-height:44px; padding:8px 16px; background:linear-gradient(135deg,#6366f1,#8b5cf6); color:#fff; border:0; border-radius:8px; font-weight:bold; font-size:0.9rem; cursor:pointer;">${_hwEscape(_hwSheetLib().answerButtonLabel(item.answer_sheet))}</button>`
      + `<div style="margin-top:6px; font-size:0.76rem; color:#a1a1aa;">プリントを解いたら、解答用紙に答えの記号を入れて提出してね（提出は 1 回だけ）</div>`;
  } else if (sheetSt === 'submitted') {
    completeBtn = `<button type="button" data-hw-sheet="${_hwEscape(item.id)}" style="margin-top:10px; min-height:44px; padding:8px 16px; background:rgba(255,255,255,0.05); color:#c7d2fe; border:1px solid rgba(129,140,248,0.4); border-radius:8px; font-weight:bold; font-size:0.86rem; cursor:pointer;">📝 結果を見る</button>`;
  } else if (sheetSt === 'unavailable') {
    completeBtn = `<div style="margin-top:8px; font-size:0.78rem; color:#fde68a;">📝 解答用紙を準備中です。塾長に知らせてね</div>`;
  } else if (sheetSt !== 'none') {
    completeBtn = `<div style="margin-top:8px; font-size:0.78rem; color:#fde68a;">📝 この宿題の解答用紙を開けませんでした。ページを再読み込みしてね</div>`;
  }
  return `<div class="hw-item" data-hw-id="${_hwEscape(item.id)}" style="padding:14px 16px; background:${isOpen ? 'rgba(0,0,0,0.25)' : 'rgba(255,255,255,0.02)'}; border:1px solid ${isOpen ? 'rgba(99,102,241,0.3)' : 'rgba(255,255,255,0.06)'}; border-radius:10px; margin-bottom:10px;">
    <div style="display:flex; align-items:center; flex-wrap:wrap; gap:8px;">
      ${newBadge}${subjectBadge}${dueBadge}
    </div>
    <div style="margin-top:8px; color:${isOpen ? '#fff' : '#a1a1aa'}; font-weight:bold; font-size:0.96rem; ${isOpen ? '' : 'text-decoration:line-through;'}">${_hwEscape(item.title)}</div>
    ${desc}
    ${completedBlock}
    <div>${printBtn}${completeBtn}</div>
  </div>`;
}

// 📝 英文法ドリルを「宿題カード」として描画 (2026-06-16 塾長指示「ドリルも宿題に入れる」)。
// クリック → window._gdOpenDrill(drill_id) が解答エリア(#grammarDrillSection)に問題を展開する。
// 🧩 2026-06-21 [multi-subject-drill] 科目別ラベル。english は従来どおり「英文法」、他科目は科目名で表示。
const _SUBJ_DRILL_LABEL = { english: '英文法', math: '数学', physics: '物理', chemistry: '化学', biology: '生物', earth: '地学', japanese: '国語', social: '社会', chugaku: '中学英語', eiken: '英検', chugaku_math: '中学数学', chugaku_rika: '中学理科', chugaku_shakai: '中学社会', chugaku_kokugo: '中学国語', english_long: '英語長文', proficiency_test: '習熟度テスト' };
// ドリルの level は "standard,advanced" のような内部コードなので、生徒には日本語で見せる (2026-09-29)
function _gdLevelJa(lv) {
  const ja = { basic: '基礎', standard: '標準', advanced: 'やや難' };
  return String(lv || '').split(',').map(s => s.trim()).filter(Boolean).map(s => ja[s] || s).join('・');
}
function _renderDrillAsHwItem(item) {
  const isOpen = item.status !== 'completed';
  const newBadge = (isOpen && _hwIsNew(_hwNewIds.d, item.drill_id)) ? _HW_NEW_BADGE : '';
  // ⏰ クラス自動宿題の 〆 (サーバの due_date = 題名の「〆M/D」)。未提出のときだけ (〆今日 / 〆を過ぎました / あと N 日)
  const dueBadge = (isOpen && item.due_date) ? _hwDueDateBadge(item.due_date, 'open') : '';
  const _subjLabel = _SUBJ_DRILL_LABEL[item.subject] || '英文法';
  // 🧪 習熟度テスト (2026-10-15) は「ドリル」と書かない・レベルも出さない (テスト全体を出題順のまま 1 本・授業で一斉に解く)
  const _isPtest = item.subject === 'proficiency_test';
  const typeBadge = _isPtest
    ? `<span style="font-size:0.72rem; padding:2px 7px; background:rgba(139,92,246,0.22); color:#c4b5fd; border-radius:8px; font-weight:bold;">🧪 習熟度テスト</span>`
    : `<span style="font-size:0.72rem; padding:2px 7px; background:rgba(20,184,166,0.22); color:#5eead4; border-radius:8px; font-weight:bold;">📝 ${_subjLabel}ドリル</span>`;
  const unitBadge = (item.unit && !_isPtest)   // テストの題名に単元 (「高校英語 習熟度テスト 第1回」) が入っている
    ? `<span style="font-size:0.72rem; padding:2px 7px; background:rgba(99,102,241,0.2); color:#a5b4fc; border-radius:8px;">${_hwEscape(item.unit)}</span>`
    : '';
  const levelBadge = (item.level && !_isPtest)
    ? `<span style="font-size:0.72rem; padding:2px 7px; background:rgba(255,255,255,0.06); color:#a1a1aa; border-radius:8px;">${_hwEscape(_gdLevelJa(item.level))}</span>`
    : '';
  // 塾生アプリ (class.html gdMetaText) と同じ文言。宿題のドリルと思って先に開かせない
  const ptestNote = (_isPtest && isOpen)
    ? `<div style="margin-top:4px; font-size:0.78rem; color:#c4b5fd;">授業の指示どおりに解いて提出 ・ 提出は1回だけ</div>`
    : '';
  const scoreBlock = (!isOpen && item.score_total != null)
    ? `<div style="margin-top:8px; padding:8px 11px; background:rgba(52,211,153,0.08); border-left:3px solid #34d399; border-radius:6px; font-size:0.78rem; color:#6ee7b7;">✅ 完了 スコア ${_hwEscape(String(item.score_correct == null ? '?' : item.score_correct))}/${_hwEscape(String(item.score_total))}</div>`
    : '';
  // 💾 この端末に途中まで答えてある (gd-draft.js・class.html と共通) →「💾 途中 4/10」と「▶ 続きから解く」
  let draftP = null;
  if (isOpen && window.AJGdDraft) { try { draftP = window.AJGdDraft.progress(_hwSid(), item.drill_id); } catch (_) { draftP = null; } }
  const draftBadge = draftP
    ? `<span style="font-size:0.72rem; padding:2px 7px; background:rgba(20,184,166,0.18); color:#99f6e4; border:1px solid rgba(20,184,166,0.5); border-radius:8px; font-weight:bold;">💾 ${_hwEscape(window.AJGdDraft.progressLabel(draftP))}</span>`
    : '';
  const cta = isOpen ? (draftP ? '▶ 続きから解く' : '▶ 解いて提出する') : '結果・解説を見る ▶';
  const btnStyle = isOpen
    ? 'background:linear-gradient(135deg,#14b8a6,#10b981); color:#fff; border:0;'
    : 'background:rgba(255,255,255,0.05); color:#a1a1aa; border:1px solid rgba(255,255,255,0.12);';
  const btn = `<button type="button" data-hw-drill-open="${_hwEscape(item.drill_id)}" style="margin-top:10px; padding:8px 16px; ${btnStyle} border-radius:8px; font-weight:bold; font-size:0.86rem; cursor:pointer;">${cta}</button>`;
  return `<div class="hw-item hw-drill-item" style="padding:14px 16px; background:${isOpen ? 'rgba(0,0,0,0.25)' : 'rgba(255,255,255,0.02)'}; border:1px solid ${isOpen ? 'rgba(20,184,166,0.3)' : 'rgba(255,255,255,0.06)'}; border-radius:10px; margin-bottom:10px;">
    <div style="display:flex; align-items:center; flex-wrap:wrap; gap:8px;">${newBadge}${typeBadge}${dueBadge}${draftBadge}${unitBadge}${levelBadge}</div>
    <div style="margin-top:8px; color:${isOpen ? '#fff' : '#a1a1aa'}; font-weight:bold; font-size:0.96rem;">${_gdRich(item.title)}</div>
    ${ptestNote}${scoreBlock}
    <div>${btn}</div>
  </div>`;
}

async function initHomeworkSection() {
  const section = document.querySelector('.homework-section');
  if (!section) return;
  const student = getCurrentStudent();
  // 宿題 (homework_assignments) は対象コース/プラン限定。英文法ドリルは全生徒に配信されうるため、
  // 「ドリルがある非対象生徒」にも宿題セクションを出してドリルを宿題として見せる (塾長指示 2026-06-16)。
  const premium = _canUseStudyMgmt(student);

  const list = section.querySelector('#homeworkList');
  const badge = section.querySelector('#homeworkBadge');
  const toggleWrap = section.querySelector('#homeworkCompletedToggle');
  const toggleBtn = section.querySelector('#homeworkShowCompleted');
  if (!list) return;

  // 非premium (宿題=homework 対象外) は「英文法ドリル」専用見出しに切替 (宿題は出ないため misleading 回避)
  const titleEl = section.querySelector('#homeworkTitleText');
  const introEl = section.querySelector('#homeworkIntro');
  if (!premium) {
    if (titleEl) titleEl.textContent = '📝 ドリル';
    if (introEl) introEl.textContent = 'ドリルです。「▶ 解いて提出する」を押して取り組みましょう。';
  }

  let openHw = [], doneHw = [], overdueN = 0;
  let openDrills = [], doneDrills = [];
  let showCompleted = false;
  let previewMode = false;   // preview(?preview_mode=) no-op 検出 → section 非表示 (旧 teal 挙動を踏襲)
  let drillsFailed = false;  // ドリル取得の「真の失敗」検出 → 空と区別しエラー表示 (非表示にしない)
  // 🆕 取れた一覧そのもの (null = 取れなかった・対象外)。「新しい」の数え方と「見た」の記録に使う (hw-notice.js)
  let hwItems = null, drillItems = null;
  let focusDone = false;     // ?focus=homework (宿題のお知らせのリンク) のスクロールは最初の 1 回だけ

  // 宿題 (premium のみ・403/失敗時はドリルだけで続行)
  async function loadHomework() {
    openHw = []; doneHw = []; overdueN = 0; hwItems = null;
    if (!premium) return;
    try {
      const data = await slApiFetch('/api/student/homework?limit=100');
      const items = (data && data.items) || [];
      _hwSheetReady = !!(data && data.answer_sheet_ready === true);   // 📝 記号の解答用紙 (2026-10-18)
      hwItems = items;
      openHw = items.filter(it => it.status === 'open');
      doneHw = items.filter(it => it.status === 'completed');
      overdueN = (data.summary && data.summary.overdue) || 0;
    } catch (e) {
      if (e && e.preview) { previewMode = true; return; }
      console.warn('[hw] homework load failed (ドリルのみ表示):', e && (e.message || e));
    }
  }

  // 英文法ドリル (全生徒・配信されていれば宿題として表示)
  async function loadDrills() {
    openDrills = []; doneDrills = []; drillsFailed = false; drillItems = null;
    try {
      const data = await slApiFetch('/api/student/grammar-drills');
      const items = (data && data.items) || [];
      drillItems = items;
      openDrills = items.filter(it => it.status !== 'completed');
      doneDrills = items.filter(it => it.status === 'completed');
    } catch (e) {
      // preview(no-op) は section 非表示。真の失敗 (500/network) は「ドリル有無不明」なので
      // 空と区別して section は出しエラー表示する (旧 teal loadList の安全網を踏襲)。
      if (e && e.preview) { previewMode = true; }
      else { drillsFailed = true; console.warn('[hw] grammar-drills load failed:', e && (e.message || e)); }
    }
  }

  async function refresh() {
    previewMode = false;
    await Promise.all([loadHomework(), loadDrills()]);
    // preview(?preview_mode=) は no-op → section 非表示 (旧 teal セクションの e.preview 挙動を踏襲)。
    if (previewMode) { section.style.display = 'none'; return; }
    // それ以外は常時表示 (2026-06-09 塾長指示「宿題欄を常時表示に改修」: 配信0件でも空状態で発見性を担保。
    //   非premium でドリル0件でも「📝 英文法ドリル」の空状態を出す=ドリルがどこに来るか常に分かる)。
    section.style.display = 'block';
    // badge: 未完了(宿題 + ドリル)
    const openTotal = openHw.length + openDrills.length;
    // 🆕 新しい宿題: 描く前に数えてカードに 🆕 新着を付ける (「見た」の記録は宿題欄が見えたとき・ドリルを開いたとき)
    const notice = computeNotice();
    _hwNewIds = { d: (notice && notice.newDrillMap) || {}, h: (notice && notice.newHwMap) || {} };
    setTodo(notice);
    const due = dueCounts(notice);
    if (openTotal > 0) {
      badge.style.display = 'inline-block';
      if (due.over > 0) {
        badge.textContent = `⚠ 〆を過ぎた ${due.over} / 未完了 ${openTotal}`;
        badge.style.background = '#ef4444';
      } else if (due.today > 0) {
        badge.textContent = `⏰ 〆今日 ${due.today} / 未完了 ${openTotal}`;
        badge.style.background = '#ea580c';
      } else {
        badge.textContent = `未完了 ${openTotal}`;
        badge.style.background = '#6366f1';
      }
    } else {
      badge.style.display = 'none';
    }
    render();
    // 宿題のお知らせのリンク (mypage.html?focus=homework) で来たら宿題欄へ (最初の 1 回だけ)
    if (!focusDone) {
      focusDone = true;
      try {
        if (new URLSearchParams(window.location.search).get('focus') === 'homework') section.scrollIntoView({ block: 'start' });
      } catch (_) { /* noop */ }
    }
  }

  // 🆕 この端末の「見た」の記録と比べた「新しい宿題」(hw-notice.js が無ければ null = 今までどおり)
  function computeNotice() {
    const HN = _hwNotice();
    if (!HN) return null;
    try { return HN.compute({ drills: drillItems, homework: hwItems, seen: HN.loadSeen(_hwSid()) }); } catch (_) { return null; }
  }
  // 📌 コーチカード直下の「要対応」チップ (宿題欄は十数スクロール下で気づけないため・2026-09-09)。
  //   新しい宿題があれば「🆕 新しい宿題 N 件」(2026-10-15)、無ければ今までどおり「📝 宿題 N 件」
  // ⏰ 〆を過ぎた / 〆今日 の未提出の数 (2026-10-18)。hw-notice.js があれば宿題の期限とドリルの 〆 を JST で数える (compute の結果)。
  //   無ければ今までどおりサーバの宿題の期限切れの数だけ (〆今日は数えない)
  function dueCounts(notice) {
    if (_hwNotice() && notice) return { over: notice.overdue || 0, today: notice.dueToday || 0 };
    return { over: overdueN, today: 0 };
  }
  function setTodo(notice) {
    const openTotal = openHw.length + openDrills.length;
    const nNew = (notice && notice.newCount) || 0;
    const due = dueCounts(notice);
    try {
      if (window.AJ_TODO) {
        const HN = _hwNotice();
        const label = (HN && notice) ? HN.todoLabel(nNew, openTotal, due.over, due.today)
          : (overdueN > 0 ? '⚠️ ' : '📝 ') + '宿題 ' + openTotal + ' 件' + (overdueN > 0 ? '（うち期限切れ ' + overdueN + ' 件）' : '');
        AJ_TODO.set('homework', openTotal > 0
          ? { label: label, target: 'homeworkSection', order: 1, urgent: due.over > 0 || due.today > 0 || nNew > 0 }
          : null);
      }
    } catch (_) { /* noop */ }
  }
  // 👀 宿題を開いた (2026-10-18 塾長「②の残りも作っておいて」= 塾長の 🗓 授業ブリーフの「👀 未開封」/「開いたが未提出」)。
  //   解答用紙・PDF を開いた / 中身だけの宿題 (プリント・解答用紙が無い = カードが中身) のカードそのものが見えた → POST /api/student/homework/{id}/opened
  //   ★単元 (topic) のある宿題も中身だけに数える: マイページのカードには「📝 ドリルで解く」が無く、題名と説明と ✅ 完了する が宿題のすべて
  //     (class.html はドリルのリンクを押したときに送るので単元のある宿題を除く。その規則をここに写すと、読んだ生徒が 👀 未開封 のままになる)
  //   ★中身だけの宿題は「宿題欄が見えた」では送らない (点検 owner-F1): ドリルのカードが上に並ぶと宿題のカードは画面の外にあり、
  //     欄が見えただけで送ると見ていない宿題が授業ブリーフで「開いたが未提出」になる (👀 未開封 が要る生徒ほど隠れる)。
  //     カード 1 枚ごとに見て、半分以上 (画面より背の高いカードは画面の半分以上) が 1.5 秒続けて見えたら送る (watchBareCards)。
  //     IntersectionObserver の無い端末は送らない (👀 未開封 のまま = 見ていないのに「開いた」にはしない)。ドリル・解答用紙を開いても送らない
  //   (prefix は元から許可)。未提出の宿題だけ・このページで 1 件 1 回・返事は待たない・失敗しても何も出さない (サーバも 1 日 1 回まで)。
  //   ドリルを開いたことはサーバが GET /api/student/grammar-drill/{id} の中で記録する (ここでは送らない)
  const openedSent = {};
  function pingOpened(item) {
    if (!item || item.status !== 'open' || item.id == null) return;
    const k = String(item.id);
    if (openedSent[k]) return;
    openedSent[k] = 1;
    try {
      Promise.resolve(slApiFetch(`/api/student/homework/${encodeURIComponent(k)}/opened`, { method: 'POST', body: JSON.stringify({}) })).catch(() => {});
    } catch (_) { /* 記録できなくても表示は続ける */ }
  }
  function isBareOpen(it) {
    return !!(it && it.status === 'open' && it.id != null && !(it.attachment_print && it.attachment_print.id != null) && _hwSheetState(it) === 'none');
  }
  function hwItemById(id) { return (hwItems || []).find(it => it && String(it.id) === String(id)) || null; }
  // 👀 中身だけの未提出の宿題のカードを 1 枚ずつ見る (描くたびに見直す: 前の描画の待ちは捨て、まだ送っていないカードだけ見る)
  let cardIo = null;
  let cardTimers = {};
  function cardVisible(en) {
    const vh = window.innerHeight || 0;
    return !!(en && en.isIntersecting && (en.intersectionRatio >= 0.5
      || (vh > 0 && en.intersectionRect && en.intersectionRect.height >= vh * 0.5)));
  }
  function onCardsSeen(entries) {
    (entries || []).forEach((en) => {
      const el = en && en.target;
      const k = (el && el.getAttribute) ? el.getAttribute('data-hw-id') : null;
      if (k == null || k === '') return;
      if (cardVisible(en)) {
        if (!cardTimers[k]) {
          cardTimers[k] = setTimeout(() => {
            delete cardTimers[k];
            const it = hwItemById(k);
            if (isBareOpen(it)) pingOpened(it);
            try { if (cardIo) cardIo.unobserve(el); } catch (_) { /* noop */ }
          }, 1500);
        }
      } else if (cardTimers[k]) {
        clearTimeout(cardTimers[k]); delete cardTimers[k];
      }
    });
  }
  function watchBareCards() {
    try {
      Object.keys(cardTimers).forEach((k) => { clearTimeout(cardTimers[k]); });
      cardTimers = {};
      if (cardIo) cardIo.disconnect();
      if (!('IntersectionObserver' in window) || !list.querySelectorAll) return;
      const els = list.querySelectorAll('.hw-item[data-hw-id]');
      const targets = [];
      for (let i = 0; i < els.length; i++) {
        const it = hwItemById(els[i].getAttribute('data-hw-id'));
        if (isBareOpen(it) && !openedSent[String(it.id)]) targets.push(els[i]);
      }
      if (!targets.length) return;
      if (!cardIo) cardIo = new IntersectionObserver(onCardsSeen, { threshold: [0, 0.1, 0.25, 0.4, 0.5, 0.75, 1] });
      targets.forEach((el) => cardIo.observe(el));
    } catch (_) { /* 記録できなくても表示は続ける */ }
  }
  // 🆕 宿題を「見た」と記録する (取れた一覧だけ)。カードの 🆕 はこの表示のあいだは残し (見ている最中に消えると戸惑う)、
  //   チップだけ「📝 宿題 N 件」に戻す。次に読み直したときにカードの 🆕 も消える。
  //   ★ここでは 👀 の POST を送らない (宿題欄が見えた ≠ そのカードが見えた・点検 owner-F1)
  function markSeenNow() {
    const HN = _hwNotice();
    if (!HN || (drillItems === null && hwItems === null)) return;
    try { HN.markSeen(_hwSid(), drillItems, hwItems); } catch (_) { return; }
    setTodo(computeNotice());
  }

  function render() {
    // ドリル取得が真に失敗した時はエラーを明示 (空と誤認させない・旧 teal の安全網を踏襲)
    const errBanner = drillsFailed
      ? `<div style="color:#fca5a5; padding:12px; background:rgba(239,68,68,0.08); border-radius:8px; font-size:0.85rem; margin-bottom:10px;">⚠ ドリルの取得に失敗しました。ページを再読み込み（更新）してみてください。</div>`
      : '';
    const emptyMsg = premium ? '📭 いま出ている宿題・ドリルはありません。' : '📭 いま出ているドリルはありません。';
    const totalAll = openHw.length + doneHw.length + openDrills.length + doneDrills.length;
    if (totalAll === 0) {
      list.innerHTML = errBanner + `<div style="color:#71717a; text-align:center; padding:1.5rem 0; font-size:0.88rem;">${emptyMsg}<br><span style="font-size:0.74rem;">塾長が出すと、ここに表示されます。最近やったのに無い時は、ページを再読み込みしてみてください。</span></div>`;
      toggleWrap.style.display = 'none';
      watchBareCards();   // 前の描画のカードの監視を捨てる
      return;
    }
    let html = errBanner;
    // 未完了: 英文法ドリルを先頭に (やってもらいたい) → 宿題
    const openCards = openDrills.map(_renderDrillAsHwItem).concat(openHw.map(_renderHomeworkItem));
    if (openCards.length > 0) {
      html += openCards.join('');
    } else {
      html += `<div style="color:#86efac; text-align:center; padding:1rem 0; font-size:0.9rem;">🎉 未完了の宿題・ドリルはありません。素晴らしい!</div>`;
    }
    const doneCount = doneHw.length + doneDrills.length;
    if (showCompleted && doneCount > 0) {
      html += `<div style="margin-top:1.5rem; padding-top:1rem; border-top:1px dashed rgba(255,255,255,0.08);">
        <div style="color:#a1a1aa; font-size:0.78rem; margin-bottom:8px;">✅ 過去の完了 (直近 ${doneCount} 件・タップで復習)</div>
        ${doneDrills.map(_renderDrillAsHwItem).join('')}${doneHw.map(_renderHomeworkItem).join('')}
      </div>`;
    }
    list.innerHTML = html;
    watchBareCards();   // 👀 中身だけの宿題はカードそのものが見えたら開いた
    // toggle 表示制御
    if (doneCount > 0) {
      toggleWrap.style.display = 'block';
      toggleBtn.textContent = showCompleted
        ? `過去の完了を隠す ▴`
        : `過去の完了を表示 (${doneCount}) ▾`;
    } else {
      toggleWrap.style.display = 'none';
    }
  }

  // 🔁 ドリル解答エリアの「← 一覧に戻る」/ 提出後 から宿題リストを再読込するためのフック
  window._hwRefreshDrills = refresh;

  // 📄 添付プリント「PDFを開く」(event delegation)。download endpoint で file_path を取得 → 検証 → 新タブ表示。
  list.addEventListener('click', (e) => {
    const pbtn = e.target.closest && e.target.closest('[data-hw-print]');
    if (!pbtn) return;
    openPrint(pbtn, pbtn.getAttribute('data-hw-print'));
  });
  // 📄 解答用紙の画面の「プリントを開く」(2026-10-18) も同じ処理 (pid = 配布プリントの id)
  async function openPrint(pbtn, pid) {
    if (!pid || pbtn.disabled) return;
    pbtn.disabled = true; const _orig = pbtn.textContent; pbtn.textContent = '⏳ 準備中…';
    // 📎 [file-open-link 2026-09-04] iPhone の Safari は「通信を待った後の window.open」をポップアップとして
    //   止める (クリック直後の同期呼び出しだけ許可)。先に空のタブを開いておき、URL が取れたらそこに遷移させる。
    //   タブを開けなかった (ブロックされた) ときは同じタブで開く。
    let _tab = null;
    try { _tab = window.open('', '_blank'); } catch (_eo) { _tab = null; }
    // 👀 PDF を開いた (宿題のカードの「PDFを開く」= カードの data-hw-id・解答用紙の画面の「プリントを開く」= ボタンの data-id)
    try {
      const _card = pbtn.closest ? pbtn.closest('[data-hw-id]') : null;
      pingOpened(hwItemById(pbtn.getAttribute('data-id') || (_card ? _card.getAttribute('data-hw-id') : '')));
    } catch (_ep) { /* noop */ }
    // 白紙のタブが数秒見えると「固まった?」と感じるので、準備中の表示を入れておく
    if (_tab) { try { _tab.document.write('<p style="font-family:sans-serif; padding:1.5rem;">📄 PDFを準備中…</p>'); } catch (_ew) {} }
    try {
      // slApiFetch は成功時に parse 済み JSON を返す (Response ではない)
      const data = await slApiFetch(`/api/student/lesson-prints/${encodeURIComponent(pid)}/download`, { method: 'POST', body: JSON.stringify({}) });
      let fpath = String((data && data.file_path) || '').replace(/\+/g, '-');
      // 既存プリントビューアと同じ path 検証 (lesson-prints 配下の .pdf のみ・.. 不可)
      if (!/^\/lesson-prints\/[^?#\s]+\.pdf$/i.test(fpath) || fpath.includes('..')) {
        if (_tab) { try { _tab.close(); } catch (_ec) {} }
        alert('⚠️ PDFの取得に失敗しました'); return;
      }
      if (_tab) { _tab.location = fpath; } else { location.assign(fpath); }
    } catch (e3) {
      if (_tab) { try { _tab.close(); } catch (_ec) {} }
      alert('❌ PDFを開けませんでした: ' + (e3.message || e3));
    } finally {
      setTimeout(() => { pbtn.textContent = _orig; pbtn.disabled = false; }, 800);
    }
  }

  // 📝 記号の解答用紙 (2026-10-18): 「✏️ 解答用紙に答える」/「📝 結果を見る」→ 画面いっぱいの重ねで開く (hw-sheet.js)。
  //   閉じたら (提出したら) 一覧を読み直す。開いた = 見た (🆕 の記録)。
  //   ★重ねは 1 枚だけ (二度押しは hw-sheet.js の openOverlay が今の重ねを返す)。提出の返事を待つ間に「× 閉じる」で閉じても、
  //     返事が来たら (onSubmitted の left) 一覧を読み直す
  list.addEventListener('click', (e) => {
    const sbtn = e.target.closest && e.target.closest('[data-hw-sheet]');
    if (!sbtn) return;
    const hwId = sbtn.getAttribute('data-hw-sheet');
    const item = (hwItems || []).find(it => String(it.id) === String(hwId));
    const L = _hwSheetLib();
    const st = _hwSheetState(item);
    if (!L || (st !== 'open' && st !== 'submitted')) { alert('解答用紙を開けませんでした。ページを再読み込みしてください。'); return; }
    markSeenNow();
    if (st === 'open') pingOpened(item);   // 👀 解答用紙を開いた (未提出のときだけ)
    const pr = item.attachment_print && item.attachment_print.id != null;
    L.openOverlay({
      hw: item, sid: _hwSid(), api: slApiFetch,
      confirm: (m) => window.confirm(m),
      onOpenPrint: pr ? (b) => openPrint(b, b.getAttribute('data-print-id')) : null,
      onClose: (changed) => { if (changed) refresh(); },
      onSubmitted: (res, info) => { if (info && info.left) refresh(); },
    });
  });

  // 完了ボタン (event delegation)
  list.addEventListener('click', async (e) => {
    const btn = e.target.closest && e.target.closest('[data-hw-complete]');
    if (!btn) return;
    const hwId = btn.getAttribute('data-hw-complete');
    if (!hwId) return;
    if (!confirm('この宿題を完了にしますか?')) return;
    btn.disabled = true; btn.textContent = '⏳ 送信中...';
    try {
      await slApiFetch(`/api/student/homework/${encodeURIComponent(hwId)}/complete`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      // 軽い祝福 toast
      try {
        const toast = document.createElement('div');
        toast.textContent = '🎉 お疲れさま! 完了しました';
        toast.style.cssText = 'position:fixed; top:80px; left:50%; transform:translateX(-50%); padding:12px 24px; background:linear-gradient(135deg,#34d399,#10b981); color:#fff; border-radius:10px; font-weight:bold; box-shadow:0 8px 24px rgba(0,0,0,0.3); z-index:10000;';
        document.body.appendChild(toast);
        setTimeout(() => { toast.style.transition = 'opacity 0.4s'; toast.style.opacity = '0'; }, 2200);
        setTimeout(() => toast.remove(), 2700);
      } catch {}
      await refresh();
    } catch (e2) {
      alert('❌ 完了処理に失敗しました: ' + (e2.message || e2));
      btn.disabled = false; btn.textContent = '✅ 完了する';
    }
  });

  // 📝 ドリルを開く (event delegation) — 解答エリア(#grammarDrillSection)に展開
  list.addEventListener('click', (e) => {
    const dbtn = e.target.closest && e.target.closest('[data-hw-drill-open]');
    if (!dbtn) return;
    const did = dbtn.getAttribute('data-hw-drill-open');
    if (!did) return;
    markSeenNow();   // 🆕 開いた = 見た
    if (typeof window._gdOpenDrill === 'function') {
      window._gdOpenDrill(did);
    } else {
      alert('ドリルを開けませんでした。ページを再読み込みしてください。');
    }
  });

  // toggle 完了履歴
  toggleBtn.addEventListener('click', () => {
    showCompleted = !showCompleted;
    render();
  });

  // 🆕 宿題欄が 30% 以上 (縦に長いときは画面の半分以上) 見えた状態が 1.5 秒続いたら「見た」と記録する。
  //   IntersectionObserver の無い端末は「ドリルを開いたとき」だけ記録する。
  //   ★これは 🆕 の「見た」だけ。👀 の「開いた」はカード 1 枚ごと (watchBareCards・欄が見えただけでは送らない)
  try {
    if (_hwNotice() && ('IntersectionObserver' in window)) {
      let seenTimer = null;
      const io = new IntersectionObserver((entries) => {
        entries.forEach((en) => {
          const vh = window.innerHeight || 0;
          const visible = en.isIntersecting && (en.intersectionRatio >= 0.3
            || (vh > 0 && en.intersectionRect && en.intersectionRect.height >= vh * 0.5));
          if (visible) {
            if (!seenTimer) seenTimer = setTimeout(() => { seenTimer = null; markSeenNow(); }, 1500);
          } else if (seenTimer) {
            clearTimeout(seenTimer); seenTimer = null;
          }
        });
      }, { threshold: [0, 0.05, 0.1, 0.2, 0.3, 0.5] });
      io.observe(section);
    }
  } catch (_) { /* noop */ }

  await refresh();
}

// ==========================================================================
// 📝 単元別ドリル (英文法 4 択ドリル・2026-06-05)
//   - 2026-06-16 役割変更: ドリル一覧は initHomeworkSection (📚 宿題) に統合済み。
//     この section (#grammarDrillSection) は「解答エリア」専用で、宿題カードの「▶ 解いて提出する」
//     から openDrill() が表示する。一覧の常時表示・空状態・発見性 (2026-06-09 塾長指示) は
//     initHomeworkSection 側で担保 (premium 不問・配信0件でも空状態・preview のみ非表示)。
//   - 配信されていれば誰でも解ける (course ゲート無し)。認証は slApiFetch() 経由。
//   - stem/explanation/choices/title は全て _gdEscape (= escapeHtml ベース) でエスケープ後に表示。
//     さらに stem/explanation は <u>...</u> を復活 (下線対応・既存 3 ファイル whitelist 方式に準拠) し、
//     $$/\[/\( の数式を KaTeX で組版 (learning-brain.js の _lbApplyKatex と同方式・CDN defer retry 付き)。
// ==========================================================================

// XSS エスケープ (homework の _hwEscape と同様・グローバル escapeHtml に委譲)
function _gdEscape(s) {
  return escapeHtml(s);
}

// 下線対応: エスケープ済み文字列の中の &lt;u&gt;...&lt;/u&gt; だけを <u>...</u> に復活。
// (english-exam.js / learning-brain.js / mock-exam.js の whitelist 復活方式に準拠。属性は付けない)
function _gdRestoreUnderline(escaped) {
  return String(escaped == null ? '' : escaped)
    .replace(/&lt;u&gt;/g, '<u>')
    .replace(/&lt;\/u&gt;/g, '</u>');
}

// stem/explanation 用: エスケープ → <u> 復活 (数式 delimiters はそのまま残し KaTeX に渡す)
function _gdRich(s) {
  return _gdRestoreUnderline(_gdEscape(s));
}

// 🧮 KaTeX 自動組版 (CDN defer load 対応で未ロード時はリトライ・learning-brain.js _lbApplyKatex と同方式)。
//   delimiters は $$ / \[ / \( + 単一 $ (英文法ドリルは通貨 $ を含まない前提・stem の $...$ 数式を拾うため)。
function _gdApplyKatex(rootEl) {
  if (!rootEl) return;
  const run = () => {
    if (typeof window.renderMathInElement !== 'function') return false;
    try {
      // 🔢 2026-07-14: 区切り忘れの生数式(不等号≥≦≠・裸\geq\dfrac)を \(..\) 化して描画に載せる (math-wrap.js)
      if (typeof window.wrapBareMath === 'function') window.wrapBareMath(rootEl);
      window.renderMathInElement(rootEl, {
        delimiters: [
          { left: '$$', right: '$$', display: true },
          { left: '\\[', right: '\\]', display: true },
          { left: '\\(', right: '\\)', display: false },
          { left: '$', right: '$', display: false },
        ],
        throwOnError: false,
        errorColor: '#f87171',
        strict: 'ignore',
        ignoredClasses: ['gd-nomath'],   // 📖 長文の本文は数式扱いしない ($20 などを壊さない)
      });
    } catch (e) { console.warn('[GD katex] render failed', e); }
    return true;
  };
  if (run()) return;
  let tries = 0;
  const id = setInterval(() => { tries++; if (run() || tries > 20) clearInterval(id); }, 200);
}

// (2026-06-16) ドリル一覧の行/バッジ描画はここから削除: 一覧は 📚 宿題セクション
//   (_renderDrillAsHwItem) に統合し、この section は解答エリア専用になったため。
//   完了バッジ等の表示は _renderDrillAsHwItem 側で宿題カードとして描画する。

// 1 問の選択肢ラジオ群を描画 (表示は ①②③④ = index+1、value は 0 始まり index)
function _gdRenderChoices(drillId, q) {
  const marks = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧'];
  const choices = Array.isArray(q.choices) ? q.choices : [];
  const name = `gd_${_gdEscape(String(drillId))}_q_${_gdEscape(String(q.question_id))}`;
  return choices.map((c, i) => {
    const mark = marks[i] || `(${i + 1})`;
    return `<label class="gd-choice" style="display:flex; align-items:flex-start; gap:8px; padding:9px 11px; background:rgba(0,0,0,0.25); border:1px solid rgba(255,255,255,0.1); border-radius:8px; margin-bottom:7px; cursor:pointer;">
      <input type="radio" name="${name}" value="${i}" data-gd-qid="${_gdEscape(String(q.question_id))}" style="margin-top:3px; flex:0 0 auto;">
      <span style="color:#e2e8f0; font-size:0.9rem; line-height:1.5;"><span style="color:#5eead4; font-weight:bold; margin-right:4px;">${mark}</span>${_gdRich(c)}</span>
    </label>`;
  }).join('');
}

// 📊 [表 2026-10-17 塾長「アプリ側で表を直しておいて」] 取込仕様 §2 の表 = 「［表］」の行 + 「｜」区切りの行 (1 行目 = 見出し) を <table> にする。
//   s は**エスケープ済み**の本文 (生の本文を入れない)。表は「［表］」の次の行から「｜」の無い行 (空行) の手前まで。
//   ★本文カードは pre-wrap なので表の HTML に改行・字下げを入れない。「［表］」の行は消し、表の直後の改行 1 つは表が吸う (空行を増やさない)。
//   スマホ (カード幅 約 270px) では列を折り返さず横にスクロールする。半角 | は表にしない (仕様は全角 ｜ だけ)。
//   列の数がそろわない行は空のセルで埋める。表の無い本文は 1 文字も変えない。
//   同じ規則が class.html (gdPassageTables)・ceo.html (_gdPassageTables) にある (test_passage_table_render.py が 3 つを突き合わせる)。
function _gdPassageTables(s) {
  s = String(s);
  if (s.indexOf('［表］') < 0) return s;
  var L = s.split('\n'), out = '', prev = '', i = 0;
  var CELL = 'border:1px solid rgba(165,180,252,0.35); padding:4px 9px; white-space:nowrap; text-align:left; vertical-align:top;';
  while (i < L.length) {
    var j = i + 1;
    if (L[i].trim() === '［表］') while (j < L.length && L[j].indexOf('｜') >= 0) j++;
    if (j === i + 1) { out += (prev === 'text' ? '\n' : '') + L[i]; prev = 'text'; i++; continue; }
    var rows = L.slice(i + 1, j).map(function (r) { return r.split('｜'); }), n = 0;
    rows.forEach(function (r) { n = Math.max(n, r.length); });
    var trs = rows.map(function (r, k) {
      var c = '';
      for (var x = 0; x < n; x++) {
        c += (k ? '<td style="' + CELL + '">' : '<th style="' + CELL + ' background:rgba(129,140,248,0.18); color:#c7d2fe; font-weight:700;">')
          + (x < r.length ? r[x].trim() : '') + (k ? '</td>' : '</th>');
      }
      return '<tr>' + c + '</tr>';
    });
    out += (prev === 'text' ? '\n' : '') + '<div style="overflow-x:auto; -webkit-overflow-scrolling:touch; max-width:100%; margin:5px 0;">'
      + '<table style="border-collapse:collapse; font-size:0.8rem; line-height:1.45;"><thead>' + trs[0] + '</thead>'
      + (trs.length > 1 ? '<tbody>' + trs.slice(1).join('') + '</tbody>' : '') + '</table></div>';
    prev = 'table'; i = j;
  }
  return out;
}

// 📖 [長文型 2026-09-24] 本文カード (1 本文に複数設問)。空所番号「( 1 )」は目立たせ、完了後は全訳を折りたたみで出す。
function _gdPassageBlock(p, review) {
  if (!p) return '';
  const body = _gdPassageTables(_gdEscape(p.body || '').replace(/\(\s*(\d{1,2})\s*\)/g, '<span style="font-weight:800; color:#fde68a;">( $1 )</span>'));
  const ja = (review && p.body_ja)
    ? `<details style="margin-top:8px;"><summary style="cursor:pointer; color:#a5b4fc; font-size:0.8rem;">📖 全訳を見る</summary><div style="margin-top:6px; color:#cbd5e1; font-size:0.86rem; line-height:1.7; white-space:pre-wrap;">${_gdPassageTables(_gdEscape(p.body_ja))}</div></details>`
    : '';
  // ★pre-wrap の中にテンプレートの改行/インデントを入れない (入れると空行と字下げがそのまま画面に出る)
  const title = p.title ? `<div style="font-weight:800; color:#c7d2fe; margin-bottom:6px; font-size:0.9rem;">📖 ${_gdEscape(p.title)}</div>` : '';
  return '<div class="gd-nomath" style="padding:14px 16px; background:rgba(129,140,248,0.07); border:1px solid rgba(129,140,248,0.32); border-radius:12px; margin:4px 0 12px; font-size:0.93rem; line-height:1.8; color:#e2e8f0; white-space:pre-wrap; word-break:break-word;">'
    + title + body + ja + '</div>';
}
// 設問の配列を「本文カード → その本文の設問…」の順に並べる (本文の無い設問は従来どおり)
function _gdBlocksWithPassages(items, passages, review, itemHtml) {
  const seen = {};
  let out = '';
  (items || []).forEach(q => {
    const pid = (q.passage_id != null) ? String(q.passage_id) : '';
    if (pid && !seen[pid]) { seen[pid] = true; out += _gdPassageBlock(passages && passages[pid], review); }
    out += itemHtml(q);
  });
  return out;
}

// 解答前 / 復習表示の 1 問ブロック
function _gdRenderQuestionBlock(drillId, q, opts) {
  opts = opts || {};
  const review = !!opts.review; // 完了済みドリルの復習表示か
  const marks = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧'];
  let body;
  if (review) {
    // 完了済み: your_answer / answer(正解 index) / explanation を表示。間違えた問だけ explanation を展開。
    const yourIdx = (q.your_answer == null) ? null : Number(q.your_answer);
    const correctIdx = (q.answer == null) ? null : Number(q.answer);
    const isCorrect = (yourIdx != null && correctIdx != null && yourIdx === correctIdx);
    const choices = Array.isArray(q.choices) ? q.choices : [];
    const choiceLines = choices.map((c, i) => {
      const mark = marks[i] || `(${i + 1})`;
      const isYour = (yourIdx === i);
      const isCorr = (correctIdx === i);
      let bg = 'rgba(0,0,0,0.2)', border = 'rgba(255,255,255,0.08)', tag = '';
      if (isCorr) { bg = 'rgba(52,211,153,0.12)'; border = 'rgba(52,211,153,0.45)'; tag = ' <span style="color:#6ee7b7; font-weight:bold;">✓ 正解</span>'; }
      if (isYour && !isCorr) { bg = 'rgba(239,68,68,0.12)'; border = 'rgba(239,68,68,0.45)'; tag = ' <span style="color:#fca5a5; font-weight:bold;">✗ あなたの解答</span>'; }
      else if (isYour && isCorr) { tag = ' <span style="color:#6ee7b7; font-weight:bold;">← あなたの解答 ✓</span>'; }
      return `<div style="padding:8px 11px; background:${bg}; border:1px solid ${border}; border-radius:8px; margin-bottom:6px; font-size:0.9rem; color:#e2e8f0; line-height:1.5;"><span style="color:#5eead4; font-weight:bold; margin-right:4px;">${mark}</span>${_gdRich(c)}${tag}</div>`;
    }).join('');
    body = choiceLines + _gdExplanationBlock(q, isCorrect);
  } else {
    // 🤔 自信なし(勘)自己申告 (2026-07-19 生徒要望): チェックすると正解でも弱点として記録される。
    // type=checkbox なので submitDrill の radio 収集 (input[type="radio"]:checked) には混ざらない。
    body = _gdRenderChoices(drillId, q)
      + `<label style="display:flex; align-items:center; gap:6px; margin-top:2px; cursor:pointer; font-size:0.78rem; color:#94a3b8;">
          <input type="checkbox" data-gd-unsure data-gd-unsure-qid="${_gdEscape(String(q.question_id))}" style="flex:0 0 auto; accent-color:#f59e0b;">
          <span>🤔 自信なし（勘で答えた）</span>
        </label>`;
  }
  const statusMark = review
    ? ((q.your_answer != null && q.answer != null && Number(q.your_answer) === Number(q.answer))
        ? '<span style="color:#6ee7b7;">✓</span>' : '<span style="color:#fca5a5;">✗</span>')
    : '';
  return `<div class="gd-q" data-gd-q-block="${_gdEscape(String(q.question_id))}" style="padding:14px 15px; background:rgba(255,255,255,0.02); border:1px solid rgba(255,255,255,0.08); border-radius:10px; margin-bottom:12px;">
    <div style="font-weight:bold; color:#fff; font-size:0.95rem; margin-bottom:10px; line-height:1.6;"><span style="color:#5eead4; margin-right:6px;">Q${_gdEscape(String(q.no))}.</span> ${statusMark} <span style="white-space:pre-wrap; word-break:break-word;">${_gdRich(q.stem)}</span></div>
    ${body}
  </div>`;
}

// 解説ブロック: 間違えた問題だけ explanation を展開表示 (正解時は折りたたみ表示)
function _gdExplanationBlock(q, isCorrect) {
  const expl = q.explanation;
  if (!expl) return '';
  if (isCorrect) {
    // 正解は控えめに (details で任意展開)
    return `<details style="margin-top:8px;"><summary style="cursor:pointer; color:#6ee7b7; font-size:0.8rem;">📖 解説を見る</summary><div style="margin-top:6px; padding:9px 12px; background:rgba(52,211,153,0.06); border-left:3px solid #34d399; border-radius:6px; font-size:0.85rem; color:#cbd5e1; line-height:1.65; white-space:pre-wrap;">${_gdRich(expl)}</div></details>`;
  }
  // 誤答は常に展開
  return `<div style="margin-top:8px; padding:9px 12px; background:rgba(239,68,68,0.07); border-left:3px solid #ef4444; border-radius:6px; font-size:0.85rem; color:#fde68a; line-height:1.65;"><span style="color:#fca5a5; font-weight:bold;">📖 解説</span><div style="color:#cbd5e1; margin-top:4px; white-space:pre-wrap;">${_gdRich(expl)}</div></div>`;
}

// 採点結果 (submit レスポンス results[]) の 1 問
function _gdRenderResultItem(r) {
  const marks = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧'];
  const choices = Array.isArray(r.choices) ? r.choices : [];
  const yourIdx = (r.your_answer == null) ? null : Number(r.your_answer);
  const correctIdx = (r.correct_answer == null) ? null : Number(r.correct_answer);
  const isCorrect = !!r.is_correct;
  const choiceLines = choices.map((c, i) => {
    const mark = marks[i] || `(${i + 1})`;
    const isYour = (yourIdx === i);
    const isCorr = (correctIdx === i);
    let bg = 'rgba(0,0,0,0.2)', border = 'rgba(255,255,255,0.08)', tag = '';
    if (isCorr) { bg = 'rgba(52,211,153,0.12)'; border = 'rgba(52,211,153,0.45)'; tag = ' <span style="color:#6ee7b7; font-weight:bold;">✓ 正解</span>'; }
    if (isYour && !isCorr) { bg = 'rgba(239,68,68,0.12)'; border = 'rgba(239,68,68,0.45)'; tag = ' <span style="color:#fca5a5; font-weight:bold;">✗ あなたの解答</span>'; }
    else if (isYour && isCorr) { tag = ' <span style="color:#6ee7b7; font-weight:bold;">← あなたの解答 ✓</span>'; }
    return `<div style="padding:8px 11px; background:${bg}; border:1px solid ${border}; border-radius:8px; margin-bottom:6px; font-size:0.9rem; color:#e2e8f0; line-height:1.5;"><span style="color:#5eead4; font-weight:bold; margin-right:4px;">${mark}</span>${_gdRich(c)}${tag}</div>`;
  }).join('');
  const head = isCorrect
    ? '<span style="color:#6ee7b7; font-weight:bold;">✓ 正解</span>'
    : '<span style="color:#fca5a5; font-weight:bold;">✗ 不正解</span>';
  // 🤔 自信なし申告つきの正解: 「弱点として記録された」ことを明示 (2026-07-19 生徒要望)
  const guessBadge = (isCorrect && r.guessed)
    ? ' <span style="color:#fbbf24; font-weight:bold; font-size:0.8rem;">🤔 自信なし → 弱点として記録</span>'
    : '';
  // 間違えた問題だけ explanation を展開 (正解は details で任意展開)
  const explBlock = _gdExplanationBlock({ explanation: r.explanation }, isCorrect);
  return `<div style="padding:14px 15px; background:rgba(255,255,255,0.02); border:1px solid ${isCorrect ? 'rgba(52,211,153,0.25)' : 'rgba(239,68,68,0.3)'}; border-radius:10px; margin-bottom:12px;">
    <div style="font-weight:bold; color:#fff; font-size:0.95rem; margin-bottom:10px; line-height:1.6;"><span style="color:#5eead4; margin-right:6px;">Q${_gdEscape(String(r.no))}.</span> ${head}${guessBadge} <span style="margin-left:4px; white-space:pre-wrap; word-break:break-word;">${_gdRich(r.stem)}</span></div>
    ${choiceLines}
    ${explBlock}
  </div>`;
}

// 📊 みんなの中での自分 (匿名・集団比較・2026-06-05)
// /api/student/comparison/overview は集計値のみ返す (他者の個人データなし)。
// 全項目データ不足/未受験なら section ごと非表示。
async function initComparisonSection() {
  const section = document.getElementById('comparisonSection');
  if (!section) return;
  const body = section.querySelector('#comparisonBody');
  const refreshBtn = section.querySelector('#comparisonRefresh');
  if (!body) return;

  function _cmpCard(title, badges, sub) {
    return `<div style="background:rgba(0,0,0,0.22);border-radius:10px;padding:0.7rem 0.85rem;">
      <div style="font-size:0.85rem;font-weight:700;color:#e5e7eb;margin-bottom:0.35rem;">${escapeHtml(title)}</div>
      <div style="display:flex;flex-wrap:wrap;gap:0.5rem 0.9rem;font-size:0.9rem;color:#cbd5e1;">${badges.filter(Boolean).join('<span style="color:#52525b;">・</span>')}</div>
      ${sub ? `<div style="font-size:0.75rem;color:#94a3b8;margin-top:0.35rem;">${escapeHtml(sub)}</div>` : ''}
    </div>`;
  }
  function _cmpMuted(title, msg) {
    return `<div style="background:rgba(0,0,0,0.13);border-radius:10px;padding:0.6rem 0.85rem;opacity:0.75;">
      <div style="font-size:0.85rem;font-weight:700;color:#a1a1aa;">${escapeHtml(title)}</div>
      <div style="font-size:0.76rem;color:#71717a;margin-top:0.2rem;">${escapeHtml(msg)}</div>
    </div>`;
  }
  // 未記録の子に「あなた0時間・最下位・みんなの平均」を赤系で見せて記録を促す(危機感カード)
  function _cmpWarn(title, badges, sub) {
    return `<div style="background:rgba(239,68,68,0.10);border:1px solid rgba(248,113,113,0.45);border-radius:10px;padding:0.7rem 0.85rem;">
      <div style="font-size:0.85rem;font-weight:700;color:#fca5a5;margin-bottom:0.35rem;">${escapeHtml(title)} <span style="font-size:0.9em;">⚠️</span></div>
      <div style="display:flex;flex-wrap:wrap;gap:0.5rem 0.9rem;font-size:0.9rem;color:#e5e7eb;">${badges.filter(Boolean).join('<span style="color:#52525b;">・</span>')}</div>
      ${sub ? `<div style="font-size:0.78rem;color:#fca5a5;margin-top:0.4rem;font-weight:600;">${escapeHtml(sub)}</div>` : ''}
    </div>`;
  }
  // 数値は Number 化してから埋め込む (サーバ由来でも念のため型を固定)
  const N = (v) => (v == null || isNaN(Number(v))) ? null : Number(v);

  async function load() {
    body.innerHTML = `<div style="color:#71717a;text-align:center;padding:1.2rem 0;font-size:0.85rem;">⏳ 読み込み中...</div>`;
    let data;
    try {
      data = await slApiFetch('/api/student/comparison/overview');
    } catch (e) {
      if (e && e.preview) { section.style.display = 'none'; return; }
      section.style.display = 'block';
      body.innerHTML = `<div style="color:#fca5a5;padding:12px;background:rgba(239,68,68,0.08);border-radius:8px;font-size:0.85rem;">⚠ 取得に失敗しました (${escapeHtml(String((e && (e.message || e)) || ''))})</div>`;
      return;
    }
    const cards = [];
    // ① 模試 (exam_type 別・集団内偏差値)。available が無ければ「準備中」案内を出す(常時表示)。
    const mockCards = [];
    ((data && data.mock_exams) || []).forEach(m => {
      if (!m || !m.available) return;
      const dev = N(m.deviation), rank = N(m.rank), pop = N(m.population), top = N(m.top_percent), my = N(m.my_value), avg = N(m.average);
      const badges = [
        (rank != null && pop != null) ? `${pop}人中 <b style="color:#fcd34d;font-size:1.15em;">${rank}位</b>` : null,
        (top != null && top <= 50) ? `上位 <b>${top}%</b>` : null,
        dev != null ? `偏差値 ${dev}` : null,
      ];
      const sub = (my != null && avg != null) ? `あなた ${my}% / みんなの平均 ${avg}%` : '';
      mockCards.push(_cmpCard('📝 模試: ' + String(m.exam_label || m.exam_type || ''), badges, sub));
    });
    if (mockCards.length) cards.push(...mockCards);
    else cards.push(_cmpMuted('📝 模試', 'アプリ内の模試を受けると、同じ模試を解いた人の中での偏差値・順位が出ます'));
    // ② 学習時間 (直近7日)
    const stt = data && data.study_time;
    if (stt && stt.available && stt.not_recorded && _isFreshStudent()) {
      // 🔰 2026-06-11 (低学力層オンボーディング): 初週の新規生徒に「あなた 0時間・最下位」の
      // 赤カードを初日から見せると自己効力感を折って離脱を招くため、初回訪問から 7 日間は
      // 中立の案内に置き換える。8 日目以降の未記録者には従来どおり危機感カードで記録を促す。
      cards.push(_cmpMuted('⏱ 学習時間 (直近7日)', '学習記録をつけはじめると、みんなとの比較がここに表示されます。まずは上の「コーチの今日の一手」から始めよう'));
    } else if (stt && stt.available && stt.not_recorded && N(stt.population) != null && N(stt.rank) != null) {
      // 未記録 → 危機感(赤系): あなた0時間・みんなの平均。促すのは「学習量」でなく「記録」(中学生配慮)。
      // 「未記録」「がんばっています」等の人格・努力断定は避け、記録行動への前向きな促しに留める。
      const avgH0 = (N(stt.average) / 60).toFixed(1);
      cards.push(_cmpWarn('⏱ 学習時間 (直近7日)',
        [`あなたの記録 <b style="color:#f87171;font-size:1.1em;">0時間</b>`, `${N(stt.population)}人中 <b style="color:#f87171;">${N(stt.rank)}位</b>`],
        `みんなは今週 平均 ${avgH0}時間 を記録しているよ。あなたも今日の分から学習記録をつけて、追いついていこう！`));
    } else if (stt && stt.available) {
      const myH = (N(stt.my_value) / 60).toFixed(1), avgH = (N(stt.average) / 60).toFixed(1);
      const diffH = (N(stt.diff_from_avg) / 60).toFixed(1);
      const sttTop = N(stt.top_percent);
      cards.push(_cmpCard('⏱ 学習時間 (直近7日)',
        [`<b style="color:#fcd34d;font-size:1.1em;">${myH}時間</b>`, `${N(stt.population)}人中 <b>${N(stt.rank)}位</b>`, (sttTop != null && sttTop <= 50) ? `上位 <b>${sttTop}%</b>` : null],
        `みんなの平均 ${avgH}時間 (あなた ${N(stt.diff_from_avg) >= 0 ? '+' : ''}${diffH}時間)`));
    } else if (stt && stt.reason === 'insufficient_population') {
      cards.push(_cmpMuted('⏱ 学習時間 (直近7日)', `あと${N(stt.need) - N(stt.population)}人ぶんの学習記録が集まれば表示されます`));
    } else {
      cards.push(_cmpMuted('⏱ 学習時間 (直近7日)', '学習時間を記録すると、みんなの中での順位が出ます'));
    }
    // ③ 問題の正解率 (直近30日)
    const acc = data && data.accuracy;
    if (acc && acc.available) {
      const accTop = N(acc.top_percent);
      cards.push(_cmpCard('🎯 問題の正解率 (直近30日)',
        [`あなた <b style="color:#fcd34d;font-size:1.1em;">${N(acc.my_value)}%</b>`, `${N(acc.population)}人中 <b>${N(acc.rank)}位</b>`, (accTop != null && accTop <= 50) ? `上位 <b>${accTop}%</b>` : null],
        `みんなの平均 ${N(acc.average)}% (あなた ${N(acc.diff_from_avg) >= 0 ? '+' : ''}${N(acc.diff_from_avg)}%)`));
    } else if (acc && acc.reason === 'insufficient_population') {
      cards.push(_cmpMuted('🎯 問題の正解率 (直近30日)', `あと${N(acc.need) - N(acc.population)}人ぶんのデータが集まれば表示されます`));
    } else {
      cards.push(_cmpMuted('🎯 問題の正解率 (直近30日)', 'ドリルや問題を解くと、みんなの中での正解率の位置が出ます'));
    }

    // 常に表示 (各項目: データありは中身 / 無しは「○○すると表示」案内)。preview時は上の catch で非表示維持。
    section.style.display = 'block';
    body.innerHTML = cards.join('');
  }

  if (refreshBtn) refreshBtn.addEventListener('click', () => { load(); });
  await load();
}

async function initGrammarDrillSection() {
  const section = document.getElementById('grammarDrillSection');
  if (!section) return;
  const list = section.querySelector('#grammarDrillList');
  const badge = section.querySelector('#grammarDrillBadge');
  if (!list) return;

  // 「← 一覧に戻る」= 解答エリアを閉じて宿題リストへ戻る (2026-06-16 ドリルは宿題セクションに統合済み)。
  // 解答/採点後にここを通り、宿題リストを再読込 (完了が反映される) して宿題セクションへスクロール。
  async function loadList() {
    section.style.display = 'none';
    list.innerHTML = '';
    if (typeof window._hwRefreshDrills === 'function') {
      try { await window._hwRefreshDrills(); } catch (_) { /* noop */ }
    }
    const hw = document.getElementById('homeworkSection');
    if (hw && hw.style.display !== 'none') {
      try { hw.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (_) { /* noop */ }
    }
  }

  // 💾 解答の途中保存 (2026-10-18 塾長「②の残りも作っておいて」= 提案 ②「解答を途中で保存できるようにします (端末の中だけ)」)。
  //   選ぶたびに gd-draft.js (class.html と共通) がこの端末に保存し (localStorage 'aj_gd_draft_v1:<生徒ID>:<ドリルID>'・選んだ番号と
  //   🤔 自信なしだけ・try/catch)、開き直したら戻す (問題が直されていたらその問は戻さない)・提出できたら (409 の提出ずみでも) 消す・
  //   通信に失敗したら残す。gd-draft.js が読めない端末は今までどおり。
  let cur = null;   // いま解いているドリル {id, qs}
  function draftLib() { return window.AJGdDraft || null; }
  function draftForm() { return list.querySelector('[data-gd-form]'); }
  function draftSave() {
    const L = draftLib(), form = draftForm();
    if (!L || !cur || !form) return;
    const answers = {}, unsure = [];
    try {
      form.querySelectorAll('input[type="radio"]:checked').forEach(inp => {
        const qid = inp.getAttribute('data-gd-qid');
        if (qid != null) answers[qid] = Number(inp.value);
      });
      form.querySelectorAll('input[data-gd-unsure]:checked').forEach(inp => {
        const qid = inp.getAttribute('data-gd-unsure-qid');
        if (qid != null) unsure.push(qid);
      });
      L.save(_hwSid(), cur.id, cur.qs, answers, unsure);
    } catch (_) { /* 保存できなくても解ける */ }
  }
  // 保存してある答えを今のフォームに戻す。戻した問の数
  function draftRestore(drillId, qs) {
    const L = draftLib(), form = draftForm();
    if (!L || !form) return 0;
    let d = null;
    try { d = L.load(_hwSid(), drillId, qs); } catch (_) { d = null; }
    if (!d) return 0;
    const has = Object.prototype.hasOwnProperty;
    let n = 0;
    form.querySelectorAll('input[type="radio"]').forEach(inp => {
      const qid = inp.getAttribute('data-gd-qid');
      if (qid == null || !has.call(d.answers, qid) || String(d.answers[qid]) !== String(inp.value)) return;
      inp.checked = true; n++;
    });
    form.querySelectorAll('input[data-gd-unsure]').forEach(inp => {
      const qid = inp.getAttribute('data-gd-unsure-qid');
      if (qid != null && has.call(d.unsure, qid)) inp.checked = true;
    });
    return n;
  }
  function draftClear(drillId) {
    const L = draftLib();
    if (L) { try { L.clear(_hwSid(), drillId); } catch (_) { /* noop */ } }
    if (cur && String(cur.id) === String(drillId)) cur = null;
  }

  // ドリルを開く (GET /api/student/grammar-drill/{id}) — 宿題リストの「▶ 解いて提出する」から呼ばれる。
  async function openDrill(drillId) {
    cur = null;
    section.style.display = 'block';  // 解答エリアを表示 (通常は非表示)
    try { section.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (_) { /* noop */ }
    list.innerHTML = `<div style="color:#71717a; text-align:center; padding:1.2rem 0; font-size:0.85rem;">⏳ 読み込み中...</div>`;
    let data;
    try {
      data = await slApiFetch(`/api/student/grammar-drill/${encodeURIComponent(drillId)}`);
    } catch (e) {
      list.innerHTML = `<div style="color:#fca5a5; padding:12px; background:rgba(239,68,68,0.08); border-radius:8px; font-size:0.85rem;">⚠ ドリルを開けませんでした (${_gdEscape((e && (e.message || e)) || '')})</div>
        <div style="text-align:center; margin-top:10px;"><button type="button" data-gd-back="1" style="padding:7px 16px; background:rgba(255,255,255,0.06); color:#cbd5e1; border:1px solid rgba(255,255,255,0.15); border-radius:8px; cursor:pointer; font-size:0.82rem;">← 一覧に戻る</button></div>`;
      return;
    }
    const drill = (data && data.drill) || {};
    const questions = (data && data.questions) || [];
    const isCompleted = data.status === 'completed';
    const titleHtml = _gdRich(drill.title || '');
    const meta = [drill.unit, _gdLevelJa(drill.level)].filter(Boolean).map(x => _gdEscape(x)).join(' ・ ');

    if (isCompleted) {
      draftClear(drillId);   // 💾 提出ずみ (別の端末で出した等) の下書きは使わない
      // 完了済み → 復習表示 (your_answer / answer / explanation)
      const sc = (data.score_correct != null && data.score_total != null)
        ? `${data.score_correct}/${data.score_total}` : '';
      const pct = (data.score_correct != null && data.score_total)
        ? Math.round((data.score_correct / data.score_total) * 100) : null;
      const blocks = _gdBlocksWithPassages(questions, data.passages || {}, true, q => _gdRenderQuestionBlock(drillId, q, { review: true }));
      list.innerHTML = `
        <div style="margin-bottom:12px;">
          <button type="button" data-gd-back="1" style="padding:7px 16px; background:rgba(255,255,255,0.06); color:#cbd5e1; border:1px solid rgba(255,255,255,0.15); border-radius:8px; cursor:pointer; font-size:0.82rem;">← 一覧に戻る</button>
        </div>
        <div style="margin-bottom:14px;">
          <div style="font-size:1.0rem; font-weight:800; color:#fff;">${titleHtml}</div>
          ${meta ? `<div style="font-size:0.8rem; color:#94a3b8; margin-top:3px;">${meta}</div>` : ''}
          <div style="margin-top:10px; padding:10px 14px; background:rgba(52,211,153,0.1); border:1px solid rgba(52,211,153,0.35); border-radius:10px; color:#6ee7b7; font-weight:bold; font-size:0.95rem;">✅ 完了済み スコア ${_gdEscape(sc)}${pct != null ? ` (${pct}%)` : ''}</div>
        </div>
        ${blocks}
        <div style="text-align:center; margin-top:6px;">
          <button type="button" data-gd-back="1" style="padding:8px 18px; background:rgba(255,255,255,0.06); color:#cbd5e1; border:1px solid rgba(255,255,255,0.15); border-radius:8px; cursor:pointer; font-size:0.85rem;">← 一覧に戻る</button>
        </div>`;
      _gdApplyKatex(list);
      return;
    }

    // 未完了 → 解答フォーム
    const blocks = _gdBlocksWithPassages(questions, data.passages || {}, false, q => _gdRenderQuestionBlock(drillId, q, { review: false }));
    let persist = false;
    if (draftLib()) { try { persist = draftLib().canPersist(_hwSid()); } catch (_) { persist = false; } }
    list.innerHTML = `
      <div style="margin-bottom:12px;">
        <button type="button" data-gd-back="1" style="padding:7px 16px; background:rgba(255,255,255,0.06); color:#cbd5e1; border:1px solid rgba(255,255,255,0.15); border-radius:8px; cursor:pointer; font-size:0.82rem;">← 一覧に戻る</button>
      </div>
      <div style="margin-bottom:14px;">
        <div style="font-size:1.0rem; font-weight:800; color:#fff;">${titleHtml}</div>
        ${meta ? `<div style="font-size:0.8rem; color:#94a3b8; margin-top:3px;">${meta}</div>` : ''}
        <div style="font-size:0.78rem; color:#94a3b8; margin-top:6px;">全 ${questions.length} 問 — すべて答えてから「提出」を押してください。</div>
        <div style="font-size:0.76rem; color:#fbbf24; margin-top:4px;">🤔 勘で答えた問題は「自信なし」にチェック → 正解でも AI が弱点として記録し、復習に出します。</div>
        ${persist ? '<div style="font-size:0.76rem; color:#5eead4; margin-top:4px;">💾 答えはこの端末に自動で保存されます（途中でやめても続きから解けます）</div>' : ''}
        <div data-gd-draft-note style="font-size:0.78rem; color:#99f6e4; margin-top:4px; font-weight:bold;"></div>
      </div>
      <div data-gd-form="${_gdEscape(String(drillId))}">${blocks}</div>
      <div data-gd-submit-msg style="text-align:center; color:#fca5a5; font-size:0.82rem; min-height:1.1em; margin-bottom:8px;"></div>
      <div style="text-align:center;">
        <button type="button" data-gd-submit="${_gdEscape(String(drillId))}" data-gd-total="${questions.length}" style="padding:11px 28px; background:linear-gradient(135deg,#14b8a6,#10b981); color:#fff; border:0; border-radius:10px; font-weight:bold; font-size:0.95rem; cursor:pointer; box-shadow:0 4px 12px rgba(20,184,166,0.3);">📤 提出して採点する</button>
      </div>`;
    // 💾 前に途中まで答えていたら戻す
    cur = { id: drillId, qs: questions };
    const restored = draftRestore(drillId, questions);
    if (restored) {
      const note = list.querySelector('[data-gd-draft-note]');
      if (note) note.textContent = `💾 前に答えた ${restored} 問を戻しました` + (questions.length > restored ? `（あと ${questions.length - restored} 問）` : '');
    }
    _gdApplyKatex(list);
  }

  // 提出 (POST /api/student/grammar-drill/{id}/submit)
  // 🔰 コーチの今日の一手から診断ドリルを直接開くための公開フック (2026-06-11)
  window._gdOpenDrill = openDrill;
  window._gdReloadList = loadList;

  // 採点結果 → LB 復習カード同期 (誤答のみ新規カード化・正解は既存カードの前進のみ)
  function _gdSyncResultsToReview(res) {
    if (!window.LB || !window.LB.recordAttempt) return;
    const results = (res && res.results) || [];
    if (!results.length) return;
    let sid = 'guest';
    try {
      const s = JSON.parse(localStorage.getItem('ai_juku_session_student') || 'null');
      if (s && s.id != null) sid = s.id;
    } catch (_) { /* noop */ }
    const letters = ['A', 'B', 'C', 'D', 'E', 'F'];
    // 復習カードの科目 (LB の科目別プロフィールに入る)。英語系 (英文法・中学英語・英検) は従来どおり「英語」。
    //   res.subject は 2026-09-29 からサーバが返す (旧サーバでは未定義 → 「英語」= 従来の挙動)
    //   🧪 習熟度テスト (2026-10-15) は単元名の頭「高校英語 / 中学数学 …」(サーバ _PTEST_UNIT_RE) の教科にする (読めなければ「英語」)。
    //   📖 英語長文は既定の「英語」のまま。
    const _ptestSubj = (String((res && res.subject) || '') === 'proficiency_test')
      ? ((String((res && res.unit) || '').match(/^(高校|中学)(英語|数学|国語|理科|社会)/) || [])[2] || '') : '';
    const _lbSubj = _ptestSubj || ({ math: '数学', chugaku_math: '数学', chugaku_rika: '理科', chugaku_shakai: '社会', chugaku_kokugo: '国語', physics: '物理', chemistry: '化学', biology: '生物',
      earth: '地学', japanese: '国語', social: '社会' })[String((res && res.subject) || '')] || '英語';
    results.forEach(function (r) {
      try {
        const choices = Array.isArray(r.choices) ? r.choices : [];
        const problem = String(r.stem || '') + '\n' +
          choices.map(function (cTxt, i) { return '(' + (letters[i] || (i + 1)) + ') ' + cTxt; }).join('\n');
        const ci = (r.correct_answer == null) ? null : Number(r.correct_answer);
        // 📐 (2026-10-06) 問題文・選択肢の中の「(1)」「(ア)」(数式の f'(1)・3 進法の _{(3)}・作図の手順 (ア) など) を、復習カードの
        //    選択肢パーサ (learning-brain の _parseChoices は (A)〜(D)・(ア)〜(エ)・(1)〜(4) を拾う) が選択肢の印と取り違え、
        //    「解いてみる」のボタンが崩れて正解を選べなくなる → カードに載せる文だけ「( 1 )」に開く (印は下で付ける (A)〜(D) だけ)。
        //    鍵 (key) は開く前の problem のまま (既存のカードを孤立させない)。KaTeX は数式中の空白を無視するので数式の見た目は同じ。
        const _openMarks = function (t) { return String(t == null ? '' : t).replace(/\(\s*([A-Dア-エ1-4])\s*\)/g, '( $1 )'); };
        const problemCard = _openMarks(r.stem) + '\n' +
          choices.map(function (cTxt, i) { return '(' + (letters[i] || (i + 1)) + ') ' + _openMarks(cTxt); }).join('\n');
        const answer = (ci != null && letters[ci] ? '(' + letters[ci] + ') ' : '') + (ci != null ? _openMarks(choices[ci] || '') : '');
        // 📖 長文型の設問は本文をまたいで同文 (「( 1 ) に入るもの」) になるので、question_id でカードを分ける。
        //    カード本文には本文を先に付ける (本文が無いと「( 1 ) に入るもの」だけのカードになって解けない)。
        //    本文中の「(1)」「(A)」は復習カードの選択肢パーサ (learning-brain の _parseChoices) が拾わないように「( 1 )」に開く。
        const _isPassageQ = (r.passage_id != null && r.question_id != null);
        // 📐 高校数学 (2026-10-06): 共通テスト型は大問の設定文を各 stem の先頭に付けているので、先頭 200 字が同じ問題がある
        //    (統計の 3 問は 244 字まで同じ) → 200 字で切ると別の問題が 1 枚のカードに混ざる。切れる長さの math だけ question_id で分ける
        //    (英語・中学・英検の鍵は従来どおり = 既存のカードを孤立させない)。
        const _longMathQ = (String((res && res.subject) || '') === 'math' && r.question_id != null && ('英語__' + problem).length > 200);
        const key = (_isPassageQ || _longMathQ)
          ? ('英語__gd' + String(r.question_id) + '__' + problem).slice(0, 200)
          : ('英語__' + problem).slice(0, 200);
        let problemFull = problemCard.slice(0, 1200);
        if (_isPassageQ) {
          const _pp = (res.passages || {})[String(r.passage_id)];
          const _pbody = _pp && _pp.body ? String(_pp.body).replace(/\(\s*([A-Dア-エ1-4])\s*\)/g, '( $1 )') : '';
          const _pprob = problemCard.replace(/\(\s*([A-Dア-エ1-4])\s*\)(?=\s*に)/g, '( $1 )');  // 設問文の「(1) に入る」も同様に開く (選択肢の (A) は残す)
          if (_pbody) problemFull = ('【本文】\n' + _pbody.slice(0, 5000) + '\n\n' + _pprob).slice(0, 6500);
        }
        // 🤔 「自信なし(勘)」申告つきの正解は誤答と同様に復習カード化する (2026-07-19 生徒要望):
        //   勘で当たった問題は覚えていないので、翌日の「今日の復習」に出して定着させる。
        if (!r.is_correct || r.guessed) {
          LB.recordAttempt(sid, {
            key: key,
            subject: _lbSubj,
            topic: (r.unit || '英文法').toString(),
            problem: problemFull,
            answer: answer,
            explanation: String(r.explanation || ''),
          }, false);
        } else {
          // 既存カード (過去に間違えた同一問題) のみ前進。
          // ⚠ LB.markCard はカード不在だと alert を出すため、存在を確認してから呼ぶ
          let exists = false;
          try {
            const cardsRaw = localStorage.getItem('ai_juku_lb__' + sid + '__cards');
            exists = !!(cardsRaw && JSON.parse(cardsRaw)[key]);
          } catch (_) { exists = false; }
          if (exists) LB.markCard(key, true, sid);
        }
      } catch (_) { /* 1 問の失敗で他を止めない */ }
    });
  }

  async function submitDrill(drillId, expectedTotal, btn) {
    const form = list.querySelector(`[data-gd-form="${CSS && CSS.escape ? CSS.escape(String(drillId)) : drillId}"]`)
      || list.querySelector('[data-gd-form]');
    const msgEl = list.querySelector('[data-gd-submit-msg]');
    const answers = {};
    const unsure = [];  // 🤔 自信なし(勘)チェック済みの question_id 一覧 (2026-07-19)
    if (form) {
      form.querySelectorAll('input[type="radio"]:checked').forEach(inp => {
        const qid = inp.getAttribute('data-gd-qid');
        if (qid != null) answers[qid] = Number(inp.value);
      });
      form.querySelectorAll('input[data-gd-unsure]:checked').forEach(inp => {
        const qid = inp.getAttribute('data-gd-unsure-qid');
        if (qid != null) unsure.push(qid);
      });
    }
    const answeredN = Object.keys(answers).length;
    if (expectedTotal && answeredN < Number(expectedTotal)) {
      if (msgEl) msgEl.textContent = `⚠ 未回答の問題があります (${answeredN}/${expectedTotal})。すべて答えてください。`;
      return;
    }
    if (msgEl) msgEl.textContent = '';
    if (btn) { btn.disabled = true; btn.textContent = '⏳ 採点中...'; }
    let res;
    try {
      res = await slApiFetch(`/api/student/grammar-drill/${encodeURIComponent(drillId)}/submit`, {
        method: 'POST',
        body: JSON.stringify({ answers, unsure }),
      });
    } catch (e) {
      // 二重提出 (別の端末で先に出した等) は失敗ではない → 下書きを消して提出ずみの画面を開き直す (class.html と同じ)
      if (e && e.status === 409) { draftClear(drillId); openDrill(drillId); return; }
      if (msgEl) msgEl.textContent = '❌ 提出に失敗しました: ' + ((e && (e.message || e)) || '') + '（答えは消えていません。もう一度押してね）';
      if (btn) { btn.disabled = false; btn.textContent = '📤 提出して採点する'; }
      return;
    }
    draftClear(drillId);   // 💾 出したので途中保存は消す
    // 🔁 誤答→復習カード連携 (2026-06-11 塾長指示「自走に必要なもの②」):
    // 間違えた問題を LB (忘却曲線) に登録し翌日「今日の復習」に自動で出す。
    // 正解した問題は「過去に間違えてカード化済み」の場合のみ前進させる (正解問題で復習を埋めない)。
    // フレッシュ提出時のみ実行 (renderResult は完了済みドリルの再閲覧でも呼ばれるためここに置く)。
    try { _gdSyncResultsToReview(res); } catch (_) { /* best-effort */ }
    renderResult(drillId, res);
  }

  // 採点結果表示
  function renderResult(drillId, res) {
    const results = (res && res.results) || [];
    const correct = (res && res.score_correct != null) ? res.score_correct : 0;
    const total = (res && res.score_total != null) ? res.score_total : results.length;
    const pct = (res && res.percentage != null)
      ? res.percentage
      : (total ? Math.round((correct / total) * 100) : 0);
    // 🤔 自信なし申告つきで正解した問題数 (弱点として記録された旨をサマリーに出す・2026-07-19)
    const guessedCorrectN = results.filter(r => r && r.is_correct && r.guessed).length;
    const blocks = _gdBlocksWithPassages(results, (res && res.passages) || {}, true, _gdRenderResultItem);
    list.innerHTML = `
      <div style="margin-bottom:12px;">
        <button type="button" data-gd-back="1" style="padding:7px 16px; background:rgba(255,255,255,0.06); color:#cbd5e1; border:1px solid rgba(255,255,255,0.15); border-radius:8px; cursor:pointer; font-size:0.82rem;">← 一覧に戻る</button>
      </div>
      <div style="text-align:center; margin-bottom:16px; padding:16px; background:linear-gradient(135deg,rgba(20,184,166,0.14),rgba(16,185,129,0.1)); border:1px solid rgba(20,184,166,0.4); border-radius:12px;">
        <div style="font-size:0.85rem; color:#94a3b8; margin-bottom:4px;">採点結果</div>
        <div style="font-size:2rem; font-weight:800; color:#5eead4;">${_gdEscape(String(correct))} / ${_gdEscape(String(total))} <span style="font-size:1.1rem; color:#cbd5e1;">(${_gdEscape(String(pct))}%)</span></div>
        <div style="font-size:0.82rem; color:#cbd5e1; margin-top:6px;">${pct >= 80 ? '🎉 素晴らしい!' : pct >= 60 ? '👍 もう一歩!' : '📖 間違えた問題の解説を確認しましょう'}</div>
        ${res && res.unit === '診断' ? '<div style="font-size:0.8rem; color:#86efac; margin-top:8px; font-weight:700;">🔰 AI があなたの苦手を記録しました。明日からの「コーチの今日の一手」があなた専用になります</div>' : ''}
        ${guessedCorrectN ? `<div style="font-size:0.8rem; color:#fbbf24; margin-top:8px; font-weight:700;">🤔 自信なしの正解 ${_gdEscape(String(guessedCorrectN))} 問は弱点として記録しました。明日の復習にも出します</div>` : ''}
      </div>
      ${blocks}
      <div style="text-align:center; margin-top:6px;">
        <button type="button" data-gd-back="1" style="padding:9px 20px; background:rgba(255,255,255,0.06); color:#cbd5e1; border:1px solid rgba(255,255,255,0.15); border-radius:8px; cursor:pointer; font-size:0.85rem;">← 一覧に戻る</button>
      </div>`;
    _gdApplyKatex(list);
  }

  // 💾 選ぶたびに (ラジオ・🤔 自信なし) この端末に保存
  list.addEventListener('change', () => { if (cur) draftSave(); });
  // イベント委譲 (一覧の行クリック / 戻る / 提出)
  list.addEventListener('click', (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    const back = t.closest('[data-gd-back]');
    if (back) { loadList(); return; }
    const submitBtn = t.closest('[data-gd-submit]');
    if (submitBtn) {
      const did = submitBtn.getAttribute('data-gd-submit');
      const total = submitBtn.getAttribute('data-gd-total');
      submitDrill(did, total, submitBtn);
      return;
    }
    const openEl = t.closest('[data-gd-open]');
    if (openEl) {
      const did = openEl.getAttribute('data-gd-open');
      if (did) openDrill(did);
      return;
    }
  });
  // キーボード操作 (一覧行の Enter/Space で開く)
  list.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const openEl = e.target && e.target.closest && e.target.closest('[data-gd-open]');
    if (openEl) {
      e.preventDefault();
      const did = openEl.getAttribute('data-gd-open');
      if (did) openDrill(did);
    }
  });

  // 初期表示: 解答エリアは通常 非表示。ドリル一覧は宿題セクション(#homeworkSection)が描画し、
  // 「▶ 解いて提出する」で openDrill() がここを表示する (2026-06-16 ドリルを宿題に統合)。
  section.style.display = 'none';
}

// ==========================================================================
// 🧭 コーチの今日の一手 (2026-06-11 塾長指示: 低学力層オンボーディング)
//   課題: 機能が多く「何から始めればいいか分からない」生徒が何も始めずに離脱する
//   (実データ: 離脱者の 71% は機能利用ゼロ・「1回使って挫折」は 0%)。
//   解決: mypage 最上部に「今日はこれだけ」の単一 CTA を毎日 1 枚。優先順位は
//   決定論的ルール (AI 課金ゼロ): ①塾長の宿題ドリル → ②忘却曲線の復習カード →
//   ③弱点 TOP3 (kosei のみ) → ④学習記録 (対象プランのみ) → ⑤基礎レベル演習。
//   ✅達成で streak/XP が「実際に」増える (偽 seed 廃止とセットで本物の数字になる)。
// ==========================================================================
function _yesterdayKeyJST() {
  const jst = new Date(Date.now() + 9 * 60 * 60 * 1000 - 24 * 60 * 60 * 1000);
  return jst.toISOString().slice(0, 10);
}
function _cnmDoneKey() { return 'aj-cnm-done:' + mypageKeyForCurrentStudent(); }
function _cnmLastDoneKey() { return 'aj-cnm-last:' + mypageKeyForCurrentStudent(); }

async function initCoachNextMove(student, ajMode, isPreview) {
  const sec = document.getElementById('coachNextMove');
  if (!sec) return;
  const titleEl = document.getElementById('cnmTitle');
  const reasonEl = document.getElementById('cnmReason');
  const actionBtn = document.getElementById('cnmActionBtn');
  const doneBtn = document.getElementById('cnmDoneBtn');
  const doneMsg = document.getElementById('cnmDoneMsg');
  const streakChip = document.getElementById('cnmStreakChip');
  if (!titleEl || !reasonEl || !actionBtn || !doneBtn) return;

  function showSection() { sec.style.display = ''; }
  function setMove(move) {
    titleEl.textContent = move.title;
    reasonEl.textContent = move.reason;
    if (move.onClick) {
      // 一手がページ内アクション (診断開始等) の場合
      actionBtn.href = '#';
      actionBtn.onclick = function (e) { e.preventDefault(); move.onClick(actionBtn); };
    } else if (move.href) {
      actionBtn.href = move.href;
      actionBtn.onclick = null;
    } else if (move.scrollTo) {
      actionBtn.href = '#';
      actionBtn.onclick = function (e) {
        e.preventDefault();
        const t = document.getElementById(move.scrollTo);
        if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
    }
    // 🎯 [習得ループ完成 2026-06-17] 任意の副アクション(例: 写真質問が主でも「⏱この単元を解く」を併設)。
    //   全 setMove 呼出で必ず通る位置でリセットし、別ブランチの一手に副リンクが残らないようにする。
    const secBtn = document.getElementById('cnmSecondaryBtn');
    if (secBtn) {
      if (move.secondaryHref && move.secondaryLabel) {
        secBtn.href = move.secondaryHref; secBtn.textContent = move.secondaryLabel;
        secBtn.onclick = null; secBtn.style.display = 'inline-flex';
      } else {
        secBtn.style.display = 'none'; secBtn.onclick = null;
      }
    }
    showSection();
  }
  function showDoneState() {
    titleEl.textContent = '✅ 今日のミッション達成！';
    reasonEl.textContent = 'よく頑張った！また明日、新しい一手を出すよ。';
    actionBtn.style.display = 'none';
    doneBtn.style.display = 'none';
    { const sb = document.getElementById('cnmSecondaryBtn'); if (sb) sb.style.display = 'none'; }
    if (doneMsg) { doneMsg.style.display = ''; doneMsg.textContent = '🔥 この調子で毎日 1 つずつ積み上げよう'; }
    showSection();
  }

  // streak チップ (実データ・0 のときは出さない)
  try {
    const d0 = getMypageData();
    if (streakChip && (d0.streak || 0) > 0) {
      streakChip.textContent = '🔥 ' + d0.streak + ' 日連続';
      streakChip.style.display = '';
    }
  } catch (_) { /* noop */ }

  // 👁 塾長プレビュー: 実データを叩かず見た目サンプルのみ (生徒データ非表示の原則)
  if (isPreview) {
    setMove({ title: 'ドリル「仮定法」をやろう（サンプル表示）', reason: 'プレビュー用の表示例です。実際は宿題・復習・弱点データから自動で 1 つ選ばれます。', href: '#' });
    actionBtn.onclick = function (e) { e.preventDefault(); };
    doneBtn.style.opacity = '0.5';
    doneBtn.onclick = null;
    return;
  }

  // 🔰 2026-07-03 [quick-start activation] クイックスタートの「まず1問」CTA (mypage.html?today=1)
  //   から着地した新規生を、迷わせずその場で最初の1問へ直行させる (activation 律速対策:
  //   旧 Trial ウォークスルー撤去後の“最初の一歩”の受け皿がフロント既定導線に無かった)。
  //   下で宣言する startTodayQuestion は関数宣言=hoist 済みでここから呼べる。既存の
  //   ③.5/⑤ 経路と同じ関数・同じ文脈なので新たな失敗経路は増えない。冪等 API のため二度でも安全。
  try {
    if (new URLSearchParams(window.location.search).get('today') === '1') {
      // リロード/戻るでの再発火を防ぐため today を先に除去 (await 前の同期実行)
      try {
        const _u = new URL(window.location.href);
        _u.searchParams.delete('today');
        window.history.replaceState(null, '', _u.pathname + _u.search + _u.hash);
      } catch (_) { /* URL 非対応ブラウザは無視 */ }
      startTodayQuestion();  // fire-and-forget (自前で try/catch/finally 済み)
      // 「まず1問」で来た初回は最初の1問に集中させる。ここで return して、後続の一手ルール
      //   (③.5「今日の1問だけ解こう」カード等) が #coachNextMove に二重表示されるのを防ぐ。
      //   today は上で除去済みなので、次回以降の通常訪問では従来どおりコーチカードが出る。
      return;
    }
  } catch (_) { /* URLSearchParams 非対応は無視 */ }

  // 🔥 2026-09-09: 連続日数はサーバの実績 (/api/student/activity-summary = 演習・学習記録・できた！) を正とする。
  //   従来は端末の localStorage だけで数えていて、実際に解いたかを見ず、端末を変えると消えた。
  //   localStorage 側の加算は「サーバに届かなかった時の控え」として残す (次にサーバ値が取れた時に上書きされる)。
  let _serverTruth = false;  // サーバの連続日数を一度でも受け取ったら true (端末側で streak を勝手に進めない)
  function applyServerSummary(s) {
    if (!s || typeof s !== 'object' || s.streak_days == null) return;
    try {
      _serverTruth = true;
      const data = getMypageData();
      data.streak = Number(s.streak_days || 0);
      if (Array.isArray(s.recent_days) && s.recent_days.length) data.streakHistory = s.recent_days.slice(-14);
      saveMypageData(data);
      render(); // ヘッダーの連続日数・アチーブメント・段階開放を実績値で更新
      if (streakChip) {
        if (data.streak > 0) { streakChip.textContent = '🔥 ' + data.streak + ' 日連続'; streakChip.style.display = ''; }
        else { streakChip.style.display = 'none'; }
      }
      const tp = document.getElementById('todayProblems');
      if (tp && s.today_problems != null) tp.textContent = String(s.today_problems);
    } catch (_) { /* noop */ }
  }

  // ✅ 達成ボタン: 端末に控えを残しつつ、サーバ (events coach_done・1 日 1 回) に記録する
  doneBtn.onclick = function () {
    let _tierUnlocked = false;
    try {
      const _tierBefore = _uiUnlockTier(getMypageData());
      localStorage.setItem(_cnmDoneKey(), todayKeyJST());
      const data = getMypageData();
      const last = localStorage.getItem(_cnmLastDoneKey());
      if (last !== todayKeyJST()) {
        // サーバ実績を受け取っている時は端末側で streak を進めない (review 指摘: サーバの 5 日を 1 で上書きしていた)。
        //   POST の応答 (applyServerSummary) が実績値で更新する。届いていない時だけ従来の端末計算で代用。
        if (!_serverTruth) {
          if (last === _yesterdayKeyJST()) data.streak = (data.streak || 0) + 1;
          else data.streak = 1;
          // streakHistory: 前回達成から空いた日数分 0 を詰めてから今日の 1 を積む (直近14日のみ保持)
          let hist = Array.isArray(data.streakHistory) ? data.streakHistory.slice() : [];
          if (last) {
            const gapDays = Math.max(0, Math.round((new Date(todayKeyJST()) - new Date(last)) / 86400000) - 1);
            for (let i = 0; i < Math.min(gapDays, 14); i++) hist.push(0);
          }
          hist.push(1);
          data.streakHistory = hist.slice(-14);
        }
        data.xp = (data.xp || 0) + 50;
        localStorage.setItem(_cnmLastDoneKey(), todayKeyJST());
        saveMypageData(data);
        render(); // ヘッダーの streak/Lv./XP バーとアチーブメント・シンプルモード開放を実値で更新
        _tierUnlocked = _uiUnlockTier(data) > _tierBefore;
      }
    } catch (_) { /* noop */ }
    showDoneState();
    // 🎉 開放 section は画面下方に出るため、達成メッセージで知らせる (review N4)
    if (_tierUnlocked && doneMsg) {
      doneMsg.textContent = '🎉 おめでとう！新しい機能が開放されたよ。下にスクロールして見てみよう';
    }
    // サーバに記録。成功したら実績値でヘッダーを揃える。失敗しても画面は達成状態のまま (次回開いた時にサーバ値で揃う)
    if (student && student.id != null) {
      slApiFetch('/api/student/coach-done', { method: 'POST', body: JSON.stringify({ title: (titleEl.textContent || '').slice(0, 120) }) })
        .then(function (r) { applyServerSummary(r); })
        .catch(function (e) { console.warn('[coach] coach-done record failed:', e && e.message); });
    }
  };

  const sid = student ? student.id : 'guest';

  // 🔥 サーバ実績 (連続日数・最終活動日) と宿題ドリルを並列で取る (従来は直列 2 本で、一手の表示が 2 往復待ちだった)
  const _pDrills = slApiFetch('/api/student/grammar-drills').catch(function (e) { console.warn('[coach] grammar-drills failed:', e && e.message); return null; });
  const _pSummary = (student && student.id != null)
    ? slApiFetch('/api/student/activity-summary').catch(function (e) { console.warn('[coach] activity-summary failed:', e && e.message); return null; })
    : Promise.resolve(null);
  const _summary = await _pSummary;
  applyServerSummary(_summary);

  // 🔁 復習カードの期限到来は、一手に選ばれなくても (達成済みの日でも) 「要対応」チップに出す
  let _dueReviews = [];
  try { if (window.LB && typeof LB.getDueReviews === 'function') _dueReviews = LB.getDueReviews(sid, 100) || []; } catch (_) { _dueReviews = []; }
  try {
    if (window.AJ_TODO) AJ_TODO.set('reviews', _dueReviews.length > 0 ? { label: '🔁 復習カード ' + (_dueReviews.length > 99 ? '99+' : _dueReviews.length) + ' 枚', target: 'lbTodayReview', order: 3 } : null);
  } catch (_) { /* noop */ }

  // 今日すでに達成済み (端末の控え or サーバの coach_done) なら達成状態で表示
  try {
    if (localStorage.getItem(_cnmDoneKey()) === todayKeyJST() || (_summary && _summary.coach_done_today)) { showDoneState(); return; }
  } catch (_) { /* noop */ }

  const _drillsData = await _pDrills;

  // 👋 おかえり (2026-09-09): 演習・学習記録・できた！のいずれも 7 日以上空いた生徒には、宿題や弱点より先に
  //   「今日は 1 問だけ」を出す。従来は空白期間を画面が知らず通常の一手を出し続けていた
  //   (3 週間ログインで詰まった生徒の週次レポートが止まり、保護者が先に異変に気づいた件と同根)。
  if (_summary && _summary.ever_active && !_summary.active_today
      && (_summary.days_since_activity == null || _summary.days_since_activity >= 7)) {
    const _gap = _summary.days_since_activity;
    const _openDrill = ((_drillsData && _drillsData.items) || []).filter(function (it) { return it && it.status !== 'completed'; })[0];
    setMove({
      title: '👋 おかえり！今日は 1 問だけ解こう',
      reason: (_gap != null ? _gap + ' 日ぶりだね。' : 'しばらくぶりだね。') + '久しぶりの日は軽く 1 問で十分。解けば AI がまた今日から、あなた向けの一手を出し直すよ。',
      onClick: startTodayQuestion,
      secondaryHref: _openDrill ? '#homeworkSection' : null,
      secondaryLabel: _openDrill ? '📝 宿題も見る' : null,
    });
    return;
  }

  // 🔰 2026-07-02 「今日の1問」開始 (超低摩擦オンボーディング・③.5 と ⑤ の一手で共用)。
  //   1問だけの grammar_drill を発行し、既存の解答エリア(grammarDrillSection)をその場で開く。
  //   10問診断より入口を軽くして「最初の1問に辿り着けず離脱」を防ぐのが狙い。
  async function startTodayQuestion(btn) {
    // 🛡️ 二重クリックガード (<a> は disabled 不可のため dataset + pointerEvents で再入防止)
    if (btn && btn.dataset.busy === '1') return;
    const _orig = btn ? btn.textContent : '';
    try {
      if (btn) { btn.dataset.busy = '1'; btn.style.pointerEvents = 'none'; btn.style.opacity = '0.6'; btn.textContent = '⏳ 問題を準備中...'; }
      const r = await slApiFetch('/api/student/today-question/start', { method: 'POST', body: '{}', timeoutMs: 90000 });
      const sec2 = document.getElementById('grammarDrillSection');
      if (sec2) { sec2.style.display = 'block'; sec2.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
      if (r && r.drill_id && typeof window._gdOpenDrill === 'function') {
        window._gdOpenDrill(r.drill_id);
      } else if (typeof window._gdReloadList === 'function') {
        window._gdReloadList();
      }
    } catch (e) {
      alert((e && e.message) ? String(e.message) : '問題の準備に失敗しました。少し待ってからもう一度お試しください。');
    } finally {
      if (btn) { btn.dataset.busy = ''; btn.style.pointerEvents = ''; btn.style.opacity = ''; btn.textContent = _orig || '▶ やってみる'; }
    }
  }

  // ① 塾長からの宿題ドリル (未完了があれば最優先)。やりかけのミニ診断もここで拾う
  let _drillItems = [];
  try {
    const d = _drillsData;  // 上で並列取得済み (失敗時は null → 次のルールへ)
    _drillItems = (d && d.items) || [];
    const open = _drillItems.filter(function (it) { return it && it.status !== 'completed'; });
    if (open.length > 0) {
      const isDiag = open[0].unit === '診断';
      const unit = (open[0].unit || open[0].title || '').toString();
      const firstDrillId = open[0].drill_id;
      setMove({
        title: isDiag ? '🔰 はじめての実力チェック（10問・約3分）'
          : (unit ? 'ドリル「' + unit + '」をやろう' : '塾長からの宿題ドリルをやろう'),
        reason: isDiag
          ? 'やりかけの実力チェックが残っています。終わらせると AI があなたの苦手を見つけます。'
          : '塾長から出ている宿題が ' + open.length + ' 件あります。これを終わらせれば今日は OK！',
        // ドリルは宿題セクションに統合済み。一手から直接 解答エリアを開く (2026-06-16)。
        onClick: function () {
          if (firstDrillId != null && typeof window._gdOpenDrill === 'function') {
            window._gdOpenDrill(firstDrillId);
          } else {
            const sec = document.getElementById('homeworkSection') || document.getElementById('grammarDrillSection');
            if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
        },
      });
      return;
    }
  } catch (_) { /* 未配信/未対応プランは次のルールへ */ }

  // ② 復習カード (忘れかけた頃 = 今日が復習期限のもの)
  try {
    {
      const due = _dueReviews;  // 上で取得済み
      if (due.length > 0) {
        setMove({
          title: '復習カードを ' + Math.min(due.length, 10) + ' 枚やろう',
          reason: '忘れかける今日のタイミングで見直すと、いちばん記憶に残ります。',
          scrollTo: 'lbTodayReview',
        });
        return;
      }
    }
  } catch (_) { /* noop */ }

  // ③ 弱点 TOP3 の 1 位 (大学受験モードのみ・データが溜まっている生徒)
  if (ajMode === 'kosei' && student && student.id != null) {
    try {
      const w = await slApiFetch('/api/student/weakness-top3?student_id=' + encodeURIComponent(sid) + '&limit=1&recommend_each=0');
      const top = ((w && w.weaknesses) || [])[0];
      if (top && (top.topic || top.subject)) {
        const label = (top.topic || top.subject).toString();
        // 🎯 [dojo-drill Phase2/2+ 2026-06-15 / review fix] バックエンドが reason・遅さから出し分けた
        //   recommended_action(label/hint/mode) を title/reason/href すべてで一貫して使う
        //   (片方だけ上書きすると三者矛盾が出るため・review fix #3)。理由データ無しの既定は
        //   mode='ai_tutor' なので従来の topic 深リンクが維持される (review fix #4)。
        const act = top.recommended_action || {};
        const useDrill = act.mode === 'drill';
        let reasonMsg = act.hint || '最近のミスから AI が見つけたあなたの弱点です。';
        if (top.low_confidence) {
          reasonMsg += '（まだ数問なので、もう少し解くと分析の精度が上がります）';
        }
        // 🎯 [習得クローズドループ 2026-06-17] 「習得(卒業)まであと何が必要か」を一手に明示
        if (top.mastery_hint) { reasonMsg += ' 🎯 ' + top.mastery_hint; }
        // 「正答だが遅い単元」は別枠 time_focus で明示 (本命の弱点と別単元なら一言添える・review fix #2)
        const tf = (w && w.time_focus) || null;
        if (tf && tf.topic && tf.topic !== (top.topic || '')) {
          reasonMsg += ' なお「' + tf.topic + '」は正答できていますが解くのが遅めです。時間配分も意識を。';
        }
        // これまで習得(卒業)した単元数をモチベ表示
        if (w && w.mastered_count > 0) { reasonMsg += ' ✅ これまで ' + w.mastered_count + ' 単元を習得済み。'; }
        const moveTitle = act.label
          ? ('苦手の 1 位「' + label + '」: ' + act.label)
          : ('苦手の 1 位「' + label + '」を 1 問だけ質問してみよう');
        // 🎯 ワンタップ演習: ドリル推奨ならその弱点単元の隙間ドリルを直接開く (?w_subject/w_topic で自動起動)
        const drillHref = 'dojo-drill.html?w_subject=' + encodeURIComponent(top.subject || '') + '&w_topic=' + encodeURIComponent(top.topic || '');
        setMove({
          title: moveTitle,
          reason: reasonMsg + (useDrill ? ' ⏱ この単元の隙間ドリルをすぐ開けます。' : ' 写真を撮って送るだけで 3 つの AI が解説します。'),
          href: useDrill ? drillHref : ('ai-tutor-photo.html?subject=' + encodeURIComponent(top.subject || '') + '&topic=' + encodeURIComponent(top.topic || '')),
          // 主アクションが写真質問のときは「解く」導線(=卒業ルート)を副ボタンで併設。主がドリルなら重複させない。
          secondaryHref: useDrill ? null : drillHref,
          secondaryLabel: useDrill ? null : '⏱ この単元を解く',
        });
        return;
      }
      // 🎯 [習得クローズドループ 2026-06-17] 弱点が空 + 習得済みあり = 苦手を全クリア → 称賛して次の単元へ
      if (w && w.mastered_count > 0) {
        setMove({
          title: '🎉 苦手だった ' + w.mastered_count + ' 単元を習得！次の単元に挑戦しよう',
          reason: '記録された苦手をすべて基準クリアしました。新しい単元のドリルを解くと、また弱点を見つけて対策できます。',
          href: 'dojo-drill.html',
        });
        return;
      }
    } catch (_) { /* noop */ }
  }

  // ③.5 🔰 今日の1問 (2026-07-02 塾長方針: オンボーディング最優先)。弱点データがまだ無い =
  // AI がまだその子を知らない状態では、10問診断より「1問だけ」を最初の一手にして着手の壁を最小化する。
  // 1問でも解けば question_attempts に記録され、翌日からの一手・弱点集計が個別化していく。
  if (ajMode === 'kosei' && student && student.id != null) {
    setMove({
      title: '📝 今日の1問だけ解こう（約30秒）',
      reason: 'まずは1問だけ。ここから始めれば、AI があなたの苦手を見つけて、明日からの「一手」をあなた専用にします。',
      onClick: startTodayQuestion,
    });
    return;
  }

  // ③-中学 🧒 弱点 TOP3 (中学生モード・chugaku プール限定 / 2026-07-03)。kosei の ③ を中学生向けに複製。
  //   pool=chugaku で大学プール由来の弱点を除外 → 苦手の1位を chugaku ドリルで直接開く(w_subject=chugaku)。
  //   データが無ければ「まず中学生ドリルで1単元」= 解けば弱点が個別化する activation 導線。
  if (ajMode === 'chugaku' && student && student.id != null) {
    try {
      const w = await slApiFetch('/api/student/weakness-top3?student_id=' + encodeURIComponent(sid) + '&limit=1&recommend_each=0&pool=chugaku');
      const top = ((w && w.weaknesses) || [])[0];
      if (top && (top.topic || top.subject)) {
        const label = (top.topic || top.subject).toString();
        let reasonMsg = (top.recommended_action && top.recommended_action.hint) || '最近のミスから見つけた苦手単元です。';
        if (top.low_confidence) { reasonMsg += '（まだ数問なので、もう少し解くと分析の精度が上がります）'; }
        if (top.mastery_hint) { reasonMsg += ' 🎯 ' + top.mastery_hint; }
        if (w && w.mastered_count > 0) { reasonMsg += ' ✅ これまで ' + w.mastered_count + ' 単元を習得済み。'; }
        // 中学生プールの弱点は必ずドリルで解ける(写真質問ルートは大学志向のため使わない)。
        const drillHref = 'dojo-drill.html?w_subject=' + encodeURIComponent(top.subject || '') + '&w_topic=' + encodeURIComponent(top.topic || '');
        setMove({
          title: '苦手の 1 位「' + label + '」を練習しよう',
          reason: reasonMsg + ' ⏱ この単元の中学生ドリルをすぐ開けます。',
          href: drillHref,
        });
        return;
      }
      if (w && w.mastered_count > 0) {
        setMove({
          title: '🎉 苦手だった ' + w.mastered_count + ' 単元を習得！次の単元に挑戦しよう',
          reason: '記録された苦手をすべて基準クリアしました。新しい単元のドリルを解くと、また弱点を見つけて対策できます。',
          href: 'dojo-drill.html',
        });
        return;
      }
    } catch (_) { /* noop → 下の activation 導線へ */ }
    // 弱点データがまだ無い中学生 → まず中学生ドリルで最初の1単元(解けば弱点集計が個別化していく)。
    setMove({
      title: '🧒 中学生ドリルで1単元やってみよう',
      reason: '苦手な単元を1つ選んで解くと、AI があなたの弱点を見つけて、明日からの一手をあなた専用にします。',
      href: 'dojo-drill.html',
    });
    return;
  }

  // ④ 学習記録 (対象プランのみ・データ上いちばん多い「最初の一歩」)
  try {
    const authStudent = (window.AuthGuard && window.AuthGuard.getStudent && window.AuthGuard.getStudent()) || student;
    if (authStudent && _canUseStudyMgmt(authStudent)) {
      setMove({
        title: '今日の勉強を 30 秒で記録しよう',
        reason: '続けて記録した人から伸びています。「⚡ 30分」ボタンを押すだけ！',
        scrollTo: 'study-log',
      });
      return;
    }
  } catch (_) { /* noop */ }

  // ⑤ fallback: 基礎レベル演習 (大学名を選ばず 1 タップで開始できる導線)
  if (ajMode === 'chugaku' || ajMode === 'shougaku') {
    setMove({
      title: 'AI の模試で実力チェックをしてみよう',
      reason: 'まずは今の実力を知るところから始めよう。',
      href: 'mock-exam.html',
    });
  } else {
    // 🔰 2026-07-02: 別ページへ遷移させず、その場で「今日の1問」に着手させる(着手の壁を最小化)。
    setMove({
      title: '📝 今日の1問だけ解こう（約30秒）',
      reason: '大学名はまだ選ばなくて OK。まず1問だけ、ここから始めよう。基礎〜標準レベルから出題します。',
      onClick: startTodayQuestion,
    });
  }
}


// ==========================================================================
// 🔰 シンプルモード Phase 2 (2026-06-11 塾長指示: 低学力層オンボーディング)
//   新規アカウント (created_at >= 導入日) のみ、mypage を基本機能だけに絞って開始。
//   ✅達成の積み上げ (xp) で段階開放: tier1 (3日分=150xp) → aj-adv1 表示 /
//   tier2 (7日分=350xp) → 全表示。「すべての機能を表示する」で手動切替もいつでも可 (永続)。
//   既存生徒 (created_at が導入日より前 or 取得不能) は何も変わらない (fail-safe = full)。
//   表示機構: body class (aj-hide-adv1/2) を外すだけ — 各 section は元の inline/JS 状態に
//   戻るため、JS の show/hide 制御と衝突しない (中学生モードと同じ思想)。
// ==========================================================================
const _UI_SIMPLE_CUTOFF = '2026-06-11'; // この日以降に作成されたアカウントのみシンプル開始
function _uiFullOverrideKey() { return 'aj-ui-full:' + mypageKeyForCurrentStudent(); }
function _uiTierSeenKey() { return 'aj-ui-tier-seen:' + mypageKeyForCurrentStudent(); }

function _uiSimpleEligible() {
  try {
    const s = (window.AuthGuard && window.AuthGuard.getStudent && window.AuthGuard.getStudent()) || null;
    if (!s || !s.created_at) return false; // created_at 不明 = 既存セッション → 全表示 (fail-safe)
    // 学習管理機能 (学習計画/カリキュラム/模試) を「購入済み」の生徒・コース生は対象外 (review N1)。
    // 買った中核機能を初日に隠さない + 2026-05-13「絶対に消えない」指示の section を購入者には隠さない。
    // ⚠ trial の plan は申込時の「希望プラン」(checkout のデフォルト radio = founder_special) が
    // 入るため、plan だけで除外すると主対象の新規体験生がほぼ全員対象外になる (review 指摘)。
    // → 除外は「購入済み (paid / past_due=猶予中の課金者) × _canUseStudyMgmt 該当プラン」に限定。
    if (s.course === 'kokuritsu_nankan') return false; // 国公立難関コース生は契約形態によらず全表示
    const _purchased = s.status === 'paid' || s.status === 'past_due';
    if (_purchased && _canUseStudyMgmt(s)) return false;
    const ca = String(s.created_at).slice(0, 10);
    return ca >= _UI_SIMPLE_CUTOFF;
  } catch (_) { return false; }
}
function _uiUnlockTier(data) {
  const xp = (data && data.xp) || 0;
  if (xp >= 350) return 2; // ✅ 7日分
  if (xp >= 150) return 1; // ✅ 3日分
  return 0;
}
// メール (週次プリント focus=worksheet) やアンカー直リンクが隠れ section を指す時は
// その訪問だけ全表示にして dead-end を防ぐ (review N3・永続化はしない)
function _uiDeepLinkWantsFull() {
  try {
    if (new URLSearchParams(window.location.search).get('focus') === 'worksheet') return true;
    const h = (window.location.hash || '').replace('#', '');
    if (!h) return false;
    const el = document.getElementById(h);
    return !!(el && el.closest && el.closest('section.aj-adv1, section.aj-adv2'));
  } catch (_) { return false; }
}

function applyUiLevel() {
  try {
    const body = document.body;
    // 塾長プレビュー: ?preview_ui=simple|simple1|simple2|full (preview_mode と独立・併用可)
    const pv = new URLSearchParams(window.location.search).get('preview_ui');
    let simple = false;
    let tier = 0;
    let transientFull = false;
    if (pv) {
      simple = pv.indexOf('simple') === 0;
      tier = pv === 'simple1' ? 1 : (pv === 'simple2' ? 2 : 0);
    } else if (_uiSimpleEligible()) {
      let manualFull = false;
      try { manualFull = localStorage.getItem(_uiFullOverrideKey()) === '1'; } catch (_) { /* noop */ }
      simple = !manualFull;
      tier = _uiUnlockTier(getMypageData());
      if (simple && tier < 2 && _uiDeepLinkWantsFull()) { tier = 2; transientFull = true; }
    }
    body.classList.toggle('aj-hide-adv1', simple && tier < 1);
    body.classList.toggle('aj-hide-adv2', simple && tier < 2);
    renderUiToggle(simple, tier, !!pv, transientFull);
  } catch (_) { /* 表示系のみ・失敗時は全表示のまま */ }
}

function renderUiToggle(simple, tier, isPreviewUi, transientFull) {
  const sec = document.getElementById('uiLevelToggle');
  const msg = document.getElementById('uiLevelMsg');
  const btn = document.getElementById('uiLevelBtn');
  if (!sec || !msg || !btn) return;
  const eligible = isPreviewUi || _uiSimpleEligible();
  if (!eligible) { sec.style.display = 'none'; return; }
  sec.style.display = '';
  // 残り日数は xp から動的計算 (review N5: 固定「3日/4日」は途中達成で不正確になる)
  let xp = 0;
  try { xp = (getMypageData().xp || 0); } catch (_) { /* noop */ }
  const daysTo = function (target) { return Math.max(1, Math.ceil((target - xp) / 50)); };
  // 🎉 新規開放の検知。preview / 一時全表示 (deep link) では seen を汚さない (review 指摘)
  let seen = 0;
  try { seen = parseInt(localStorage.getItem(_uiTierSeenKey()) || '0', 10) || 0; } catch (_) { /* noop */ }
  const newlyUnlocked = simple && !isPreviewUi && !transientFull && tier > seen;
  if (!isPreviewUi && !transientFull && tier > seen) {
    try { localStorage.setItem(_uiTierSeenKey(), String(tier)); } catch (_) { /* noop */ }
  }
  if (transientFull) {
    msg.textContent = '🔰 リンク先を表示するため、今回はすべての機能を表示しています';
    btn.style.display = 'none';
    return;
  }
  if (simple) {
    if (tier >= 2) {
      msg.textContent = (newlyUnlocked ? '🎉 全機能が開放されました！' : '🔰 全機能が開放済みです。') + 'これからも 1 日 1 つ積み上げよう';
      btn.style.display = 'none';
    } else if (tier === 1) {
      msg.textContent = (newlyUnlocked ? '🎉 配布プリント・弱点分析が開放されました！' : '🔰 シンプル表示中。') + '✅をあと ' + daysTo(350) + ' 日達成すると全機能が開放';
      btn.style.display = '';
      btn.textContent = 'すべての機能を表示する';
    } else {
      msg.textContent = '🔰 いまは基本機能だけを表示しています。✅をあと ' + daysTo(150) + ' 日達成すると新しい機能が開放！';
      btn.style.display = '';
      btn.textContent = 'すべての機能を表示する';
    }
  } else {
    msg.textContent = '全機能を表示中です。表示をシンプルに戻すこともできます';
    btn.style.display = '';
    btn.textContent = '🔰 シンプル表示に戻す';
  }
  if (isPreviewUi) { btn.onclick = null; btn.style.display = 'none'; return; }
  btn.onclick = function () {
    try {
      if (simple) localStorage.setItem(_uiFullOverrideKey(), '1');
      else localStorage.removeItem(_uiFullOverrideKey());
    } catch (_) { /* noop */ }
    applyUiLevel();
  };
}
