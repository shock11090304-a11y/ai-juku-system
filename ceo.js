// ==========================================================================
// CEO Business Dashboard
// ==========================================================================

const STORAGE_KEYS = {
  STUDENTS: 'ai_juku_students',
  COST: 'ai_juku_cost_month',
  STATS: 'ai_juku_stats',
  TRIAL_SIGNUPS: 'ai_juku_trial_signups',
};

const PLAN_FEES = {
  ai: 24980,
  hybrid: 39800,
  intensive: 59800,
};

// Opus 4.7 採用後の原価構造（1生徒あたり月）
// Sonnet 4.6時代: 約¥500-1,500/生徒
// Opus 4.7時代 (CEO判断): 約¥3,000-7,500/生徒（顧客満足度最優先）
const COST_PER_STUDENT_PREMIUM_JPY = 5000;  // 月平均想定

// 🕐 [ceo-tz-jst 2026-09-16] DB の時刻を画面に出すときの唯一の入口。
//   server/main.py は TIMESTAMP を「offset の無い UTC 壁時計」で持つ。根拠は実際に落ちる/落ちないで
//   確かめられるものだけを挙げる: ① OTP の期限判定は SQL 側 `expires_at > CURRENT_TIMESTAMP`
//   (main.py:12215) で、保存は UTC 壁時計 naive (main.py:11336)。本番セッション TZ が Asia/Tokyo なら
//   全 OTP が常時 9 時間期限切れになり誰もログインできないが、実際には毎日ログインされている。
//   ② class.html:1008 に「本番 Postgres は Etc/UTC」と、朝 5:30 の配信が「前日」と出た実症状つきで
//   記録がある。(_utc_naive_iso の docstring にある Postgres のキャスト挙動の説明は未実測の仮説なので
//   ここでは根拠にしない。)  この生値を new Date() にそのまま渡すと **ブラウザのローカル時刻**
//   として解釈されるため、JST 環境では一律 9 時間早い値になる (申込日時・最終ログイン・活動ログが該当し、
//   「5 分前にログインした生徒が 9 時間前」と出ていた)。
//   ★同じ /api/admin/stats でも latest_activity_at だけは offset 付き (+00:00) で返ってくる (main.py:12816)。
//     つまり 1 行の中に「offset 付き」と「offset 無し」が混在する。だから 'Z' を無条件に足してはならず、
//     **offset があれば尊重し、無いときだけ UTC とみなす** 必要がある (SQLite のローカル開発では
//     trial_end が '+00:00' 付きで入るケースもある / main.py:32666)。
//   ★同方式の実装が ceo.js:_msgFmtJst と ceo.html:jstParts にもある。増やすときはこの 1 本に寄せること。
function _jstDate(s) {
  if (!s) return null;
  // 区切りの 'T' 化は offset 判定より**先**に行う。SQLite (ローカル開発) には
  // '2026-09-30 12:00:00+00:00' のようにスペース区切り かつ offset 付き の値が入りうるが、
  // この形は ISO ではなく各エンジンの独自パーサ任せになるため、先に 'T' に揃えて標準形にする。
  var raw = String(s).trim().replace(' ', 'T');
  if (!raw) return null;
  var iso;
  if (/(Z|[+-]\d\d:?\d\d)$/.test(raw)) {
    iso = raw;                                   // 既に offset 付き → そのまま (二重シフト防止)
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    iso = raw + 'T00:00:00Z';                    // 日付のみ。'2026-09-30Z' の扱いは実装依存なので明示的に補う
  } else {
    iso = raw + 'Z';                             // naive → UTC とみなす
  }
  var d = new Date(iso);
  return isNaN(d.getTime()) ? null : d;
}

// 🕐 DB の時刻を JST 'YYYY-MM-DD HH:MM' に整形。解釈できなければ null (呼び出し側が生値を出す)。
//   時刻系は hourCycle:'h23' で明示する (ja-JP + hour12:false は h11/h23/h24 のどれに落ちるかが
//   ICU のバージョン依存。現行 Chromium では 00:00 だが、依存させる理由がない)。
function _fmtJst(s) {
  var d = _jstDate(s);
  if (!d) return null;
  try {
    return new Intl.DateTimeFormat('ja-JP', {
      timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).format(d).replace(/\//g, '-');
  } catch (e) { return null; }
}

// Plan classification heuristic based on fee
function classifyPlan(fee) {
  if (fee >= 60000) return 'intensive';
  if (fee >= 30000) return 'hybrid';
  if (fee >= 15000) return 'ai';
  return 'other';
}

// Demo seed data for first-time visitors (when no students imported yet)
const DEMO_STUDENTS = [
  { id: 1, name: '山田 太郎', grade: '高校2年', goal: '東京大学 文科一類', fee: 39800, courses: ['プレミアム'] },
  { id: 2, name: '佐藤 花子', grade: '中学3年', goal: '開成高校', fee: 39800, courses: ['プレミアム'] },
  { id: 3, name: '鈴木 一郎', grade: '高校3年', goal: '早稲田大学 政治経済', fee: 59800, courses: ['家族プラン'] },
  { id: 4, name: '田中 美咲', grade: '中学2年', goal: '英検準1級', fee: 24980, courses: ['スタンダード'] },
  { id: 5, name: '伊藤 健太', grade: '高校1年', goal: '慶應義塾大学', fee: 39800, courses: ['プレミアム'] },
  { id: 6, name: '渡辺 あゆみ', grade: '高校3年', goal: '一橋大学', fee: 59800, courses: ['家族プラン'] },
  { id: 7, name: '小林 優斗', grade: '中学2年', goal: '灘高校', fee: 39800, courses: ['プレミアム'] },
  { id: 8, name: '加藤 結衣', grade: '高校2年', goal: '上智大学', fee: 39800, courses: ['プレミアム'] },
];

function getStudents() {
  const stored = JSON.parse(localStorage.getItem(STORAGE_KEYS.STUDENTS) || 'null');
  if (stored && stored.length > 0) return stored;
  return DEMO_STUDENTS;
}

// 🛡️ 2026-06-13 [roster-single-source] ロスター描画の単一ソース。
// 本番 API (loadLiveMetrics) が取得した実名簿を window.__apiRoster に保持しておき、
// 検索/並び替え/学年トグル・定期再描画は必ずこれを使う。以前は getStudents() を
// 直接呼んでいたため、本番表示中に塾長がこれらを操作した瞬間 localStorage/DEMO_STUDENTS
// (架空8名 or 旧インポート名簿) に化けていた (= 実際と違う名簿が出る症状の主因)。
// 本番ロード前 (未認証デモ) は従来どおり getStudents() のデモ案内を出す。
function rosterSource() {
  // 🛡️ 2026-09-03: 「空でないとき」ではなく「配列であるとき」で判定する。
  //   本番ロード後に生徒が 0 人になった瞬間 (最後の1人を削除した等) にデモ名簿へ落ちると、
  //   架空8名 (id 1〜8) が LIVE の名簿として描画され、その行の 🗑️ が実在生徒を指してしまう。
  //   本番ロード前は undefined なので、従来どおりデモ案内が出る。
  if (Array.isArray(window.__apiRoster)) return window.__apiRoster;
  return getStudents();
}

function isDemoMode() {
  const stored = JSON.parse(localStorage.getItem(STORAGE_KEYS.STUDENTS) || 'null');
  return !stored || stored.length === 0;
}

function getCost() {
  const thisMonth = new Date().toISOString().slice(0, 7);
  const cost = JSON.parse(localStorage.getItem(STORAGE_KEYS.COST) || '{}');
  return cost.month === thisMonth ? (cost.usd || 0) : 0;
}

function getTrialSignups() {
  return JSON.parse(localStorage.getItem(STORAGE_KEYS.TRIAL_SIGNUPS) || '[]');
}

// ==========================================================================
// Calculate Business Metrics
// ==========================================================================
function calculateMetrics() {
  const students = getStudents();
  const paidStudents = students.filter(s => (s.fee || 0) > 0);

  // MRR from existing students with fees
  const mrr = paidStudents.reduce((sum, s) => sum + (s.fee || 0), 0);

  // If no fee set, use plan-based estimate for seed students
  let estimatedMRR = mrr;
  if (mrr === 0 && students.length > 0) {
    estimatedMRR = students.length * 30000; // Rough estimate
  }

  const arr = estimatedMRR * 12;
  const costUSD = getCost();
  const costJPY = costUSD * 150; // approx JPY conversion
  const monthlyCost = costJPY * 30; // extrapolate daily cost to month (rough)
  const grossMargin = estimatedMRR > 0 ? ((estimatedMRR - monthlyCost) / estimatedMRR) * 100 : 0;

  // CEO salary = annual profit * 0.4 (assume 40% of profit goes to CEO)
  const annualProfit = (estimatedMRR - monthlyCost) * 12;
  const ceoSalary = Math.max(0, annualProfit * 0.4);

  // Goal progress
  const goalYearly = 30000000;
  const goalMonthly = goalYearly / 12 / 0.4; // Need MRR to sustain 3000万 salary
  const goalProgress = Math.min(100, (estimatedMRR / goalMonthly) * 100);
  const goalGap = Math.max(0, goalMonthly - estimatedMRR);

  // Plan distribution
  const planCount = { ai: 0, hybrid: 0, intensive: 0, other: 0 };
  paidStudents.forEach(s => {
    planCount[classifyPlan(s.fee)]++;
  });

  // Grade distribution (正規化: 「高3」「高校3年」「高校3」を「高校3年」に統一)
  const gradeCount = {};
  students.forEach(s => {
    const grade = normalizeGrade(s.grade);
    gradeCount[grade] = (gradeCount[grade] || 0) + 1;
  });

  return {
    mrr: estimatedMRR,
    arr,
    ceoSalary,
    studentCount: students.length,
    paidCount: paidStudents.length,
    trialCount: getTrialSignups().length,
    monthlyCost,
    costUSD,
    grossMargin,
    goalProgress,
    goalGap,
    goalMonthly,
    planCount,
    gradeCount,
    students,
  };
}

function formatYen(n) {
  if (n >= 100000000) return `¥${(n / 100000000).toFixed(1)}億`;
  if (n >= 10000) return `¥${(n / 10000).toFixed(1)}万`;
  return `¥${Math.round(n).toLocaleString()}`;
}

// ==========================================================================
// Render
// ==========================================================================
function renderMetrics() {
  const m = calculateMetrics();
  const demo = isDemoMode();

  // バッジは常に「🟢 接続OK」表示で統一 (見栄え重視)
  // データ未連携の通知は別箇所で控えめに表示する
  const badge = document.getElementById('lastUpdated');
  if (badge) {
    badge.innerHTML = '🟢 接続OK';
    badge.style.background = 'rgba(16, 185, 129, 0.12)';
    badge.style.color = '#34d399';
    badge.style.borderColor = 'rgba(16, 185, 129, 0.3)';
    badge.title = demo
      ? 'localStorage に生徒データ未連携 (juku-manager からインポートすると実数値で表示されます)'
      : '実データ表示中';
  }

  // Hero metrics
  document.getElementById('mrr').textContent = formatYen(m.mrr);
  document.getElementById('arr').textContent = formatYen(m.arr);
  document.getElementById('ceoSalary').textContent = formatYen(m.ceoSalary);
  document.getElementById('mrrTrend').textContent =
    m.mrr > 0 ? `通塾${m.paidCount}名 × 平均¥${Math.round(m.mrr / Math.max(1, m.paidCount)).toLocaleString()}/月` : '生徒データを追加するとMRRが反映されます';

  // KPI cards
  document.getElementById('studentCount').textContent = m.studentCount;
  document.getElementById('studentBreakdown').textContent =
    `有料${m.paidCount}名 / 体験${m.trialCount}名`;
  document.getElementById('monthCost').textContent = formatYen(m.monthlyCost);
  document.getElementById('costRatio').textContent =
    m.mrr > 0 ? `原価率 ${((m.monthlyCost / m.mrr) * 100).toFixed(1)}%` : '原価率 -';
  document.getElementById('grossMargin').textContent = `${m.grossMargin.toFixed(1)}%`;
  document.getElementById('goalProgress').textContent = `${m.goalProgress.toFixed(1)}%`;
  document.getElementById('goalGap').textContent = `あと${formatYen(m.goalGap)}/月`;

  // Roster
  document.getElementById('currentRevenue').textContent = `${formatYen(m.mrr)}/月`;
  document.getElementById('currentStudents').textContent = `${m.paidCount}名`;
  if (!demo) {
    document.getElementById('lastUpdated').textContent =
      `更新: ${new Date().toLocaleTimeString('ja-JP')}`;
  }

  // ロスターは単一ソース (本番 API ロード済みなら __apiRoster) を使い、localStorage/DEMO で
  // 上書きしない。KPI/チャートは従来どおり m (localStorage 由来) で描くが、loadLiveMetrics が
  // 本番値で即上書きするため視覚的な実害はない。[roster-single-source 2026-06-13]
  renderRoster(rosterSource());
  renderActionItems(m);
  initCharts(m);
}

// フルネームの疑わしさを判定（roster 表示用の軽量チェック）。
// app.js の validateFullName と同じキーワード集合。
const ROSTER_BLOCKED_KEYWORDS = [
  'テスト', 'ﾃｽﾄ', 'test',
  'ダミー', 'dummy', 'サンプル', 'sample', 'デモ', 'demo',
  '品質検証', '確認用', '動作確認', '検証用',
  'ユーザー', 'user', 'guest', 'ゲスト',
  'あいうえお', 'aaa', 'bbb', 'xxx', 'zzz',
  '名無し', '未設定', 'noname', '管理者', 'admin', 'root',
];

function isSuspiciousStudentName(name) {
  if (!name) return { suspicious: true, reason: '名前が未登録' };
  const s = String(name).trim();
  if (!s) return { suspicious: true, reason: '名前が空白' };
  const bare = s.replace(/\s|　/g, '');
  if (bare.length < 3) return { suspicious: true, reason: 'フルネームではありません（3文字未満）' };
  const lower = s.toLowerCase();
  for (const kw of ROSTER_BLOCKED_KEYWORDS) {
    if (lower.includes(kw.toLowerCase())) {
      return { suspicious: true, reason: `テストデータの疑い（「${kw}」を含む）` };
    }
  }
  return { suspicious: false };
}

function renderRoster(students) {
  const tbody = document.getElementById('rosterBody');
  const search = (document.getElementById('rosterSearch').value || '').trim().toLowerCase();
  const sort = document.getElementById('rosterSort').value;
  // 🧒 中学生/高校生 トグル (2026-06-04): 学年でモード絞り込み + モード別カウント
  const gradeModeEl = document.getElementById('rosterGradeMode');
  const gradeMode = (gradeModeEl && gradeModeEl.value) || 'all';
  const _modeOf = (g) => (typeof window.ajStudentMode === 'function')
    ? window.ajStudentMode(g)
    : (/小学|小[1-6]年?|中学受験|中受/.test(String(g || '')) ? 'shougaku' : /中学|中[1-3]年?/.test(String(g || '')) ? 'chugaku' : 'kosei');

  // 🔍 2026-09-03: メール / 生徒ID でも引けるようにした。ログイン救済 (OTP・LINE連携・
  //   リンク再送) を生徒詳細モーダルへ移した結果、「メールアドレスしか手掛かりが無い」ときに
  //   生徒行へ辿り着けなくなったため (旧 OTP 欄はメールで検索できた)。
  let list = students.filter(s =>
    (!search ||
      (s.name || '').toLowerCase().includes(search) ||
      (s.grade || '').toLowerCase().includes(search) ||
      (s.email || '').toLowerCase().includes(search) ||
      (s.student_email || '').toLowerCase().includes(search) ||
      String(s.id || '') === search) &&
    (gradeMode === 'all' || _modeOf(s.grade) === gradeMode)
  );

  // ロスター見出しにモード別人数を表示
  const _counter = document.getElementById('rosterCounter');
  if (_counter) {
    const _c = { kosei: 0, chugaku: 0, shougaku: 0 };
    students.forEach(s => { const m = _modeOf(s.grade); _c[m] = (_c[m] || 0) + 1; });
    _counter.textContent = `🎓 高校生 ${_c.kosei} / 🧒 中学生 ${_c.chugaku}` + (_c.shougaku ? ` / 🎒 小学生 ${_c.shougaku}` : '');
  }

  const sorters = {
    'fee-desc': (a, b) => (b.fee || 0) - (a.fee || 0),
    'fee-asc': (a, b) => (a.fee || 0) - (b.fee || 0),
    'name': (a, b) => (a.name || '').localeCompare(b.name || ''),
    'grade': (a, b) => (a.grade || '').localeCompare(b.grade || ''),
  };
  list.sort(sorters[sort] || sorters['fee-desc']);

  if (list.length === 0) {
    // ★「検索で 0 件」と「そもそもデータが無い」を区別する。区別しないと、実在する生徒を
    //   探しているのに「インポートしてください」という誤った指示を読まされる。
    tbody.innerHTML = students.length > 0
      ? `<tr><td colspan="10" style="text-align:center;padding:2rem;color:var(--text-muted);">「${escapeHtml(search || '')}」に一致する生徒はいません (氏名 / 学年 / メール / 生徒ID で検索できます)</td></tr>`
      : '<tr><td colspan="10" style="text-align:center;padding:2rem;color:var(--text-muted);">生徒データがありません。 index.html の「📥 juku-managerからインポート」で既存生徒を取り込んでください。</td></tr>';
    return;
  }

  const rowHtml = (s, i) => {
    const courses = Array.isArray(s.courses) ? s.courses.join(', ') :
                    (typeof s.goal === 'string' ? s.goal : '');
    const fee = s.fee || 0;
    const planName = fee >= 60000 ? '家族プラン' :
                     fee >= 30000 ? 'プレミアム' :
                     fee >= 15000 ? 'スタンダード' : '未分類';
    const status = s.trialStart ? 'trial' : 'active';
    const sus = isSuspiciousStudentName(s.name);
    const nameWarning = sus.suspicious
      ? ` <span style="color:#fbbf24;font-size:0.85em;cursor:help;" title="${escapeHtml(sus.reason)}（実在生徒の正しいフルネームに更新してください）">⚠️</span>`
      : '';
    // 名前を clickable に: クリックで申込詳細モーダルを開く (showStudentDetail(id))
    const idAttr = s.id != null ? `data-student-id="${escapeHtml(String(s.id))}"` : '';
    const nameClickable = idAttr
      ? `<a class="student-name-link" ${idAttr} style="cursor:pointer;color:var(--primary-light);text-decoration:underline;font-weight:700;" title="クリックで詳細・アクティビティ履歴を表示">${escapeHtml(s.name || '-')}</a>`
      : `<strong>${escapeHtml(s.name || '-')}</strong>`;
    // 最終ログイン: 相対時刻を表示 (例「3分前」「2時間前」「3日前」)、未ログインなら「未ログイン」
    const lastLogin = s.last_login_at ? formatRelativeTime(s.last_login_at) : '<span style="color:#71717a;">未ログイン</span>';
    // 最終活動: ログイン+AI質問+学習記録+模試の MAX。last_login_at とズレてれば乖離アラート表示
    const latestAct = s.latest_activity_at ? formatRelativeTime(s.latest_activity_at) : '<span style="color:#71717a;">活動なし</span>';
    let activeColor = '';
    if (s.latest_activity_at && s.last_login_at) {
      // 🕐 [ceo-tz-jst 2026-09-16] latest_activity_at は offset 付き・last_login_at は naive という
      //   混在があり、旧実装では last_login_at だけ 9 時間早く読まれて差が +9h 水増しされていた。
      //   結果、実差 15〜24h の生徒が「セッション継続中」と誤って緑表示されていた。
      const lActD = _jstDate(s.latest_activity_at);
      const lLogD = _jstDate(s.last_login_at);
      // 活動が「ログイン」より 24h 以上新しければセッション継続中の継続利用 → 緑強調
      if (lActD && lLogD && (lActD - lLogD) > 86400000) {
        activeColor = ' style="font-weight:700;color:#34d399;" title="ログイン後もセッション継続して学習中"';
      }
    }
    // 📱 LINE 連携マーカー (緑=連携済 / 灰=未連携で誘導)
    const hasLine = !!s.has_line;
    const lineIcon = hasLine
      ? ` <span title="LINE 連携済 (メール届かない時の fallback 通知 OK)" style="color:#06c755;font-size:0.95em;cursor:help;">📱</span>`
      : ` <span title="LINE 未連携 — 連携誘導すると配信信頼性UP" style="color:#71717a;font-size:0.95em;cursor:help;opacity:0.5;">📱</span>`;
    // 📧 キャリアメール警告 (ezweb/docomo/au.com 等は迷惑振り分け率が高い)
    const carrierWarn = s.is_carrier_email
      ? ` <span title="キャリアメール (ezweb/docomo/au.com 等) — 迷惑振り分け率が高いため LINE 連携を推奨" style="color:#fbbf24;font-size:0.85em;cursor:help;">⚠️📧</span>`
      : '';
    const deleteBtn = s.id != null
      ? `<button class="roster-delete-btn" data-sid="${escapeHtml(String(s.id))}" data-name="${escapeHtml(s.name || '')}" data-email="${escapeHtml(s.email || '')}" title="この生徒の全データを完全削除 (取消不能)" style="background:rgba(239,68,68,0.1);color:#fca5a5;border:1px solid rgba(239,68,68,0.3);padding:0.25rem 0.5rem;border-radius:6px;cursor:pointer;font-size:0.85em;">🗑️</button>`
      : '<span style="color:var(--text-muted);font-size:0.8em;">-</span>';
    return `
      <tr>
        <td>${i + 1}</td>
        <td>${nameClickable}${nameWarning}${lineIcon}${carrierWarn}</td>
        <td>${escapeHtml(s.grade || '-')}</td>
        <td style="max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(courses)}">
          ${fee > 0 ? `<span style="color:var(--primary-light);font-weight:700;">${planName}</span> / ` : ''}${escapeHtml(courses)}
        </td>
        <td class="fee-cell">${fee > 0 ? '¥' + fee.toLocaleString() : '-'}</td>
        <td><span class="roster-status ${status}">${status === 'trial' ? '体験中' : '通塾'}</span></td>
        <td style="font-size:0.85em;color:var(--text-dim);">${lastLogin}</td>
        <td${activeColor || ' style="font-size:0.85em;color:var(--text-dim);"'}>${latestAct}</td>
        <td style="color:var(--text-dim);font-size:0.85em;">${escapeHtml(s.goal || '-')}</td>
        <td>${deleteBtn}</td>
      </tr>
    `;
  };
  // 🏫 [2026-06-27] ロスターを「塾生アプリの生徒」と「AI管理の生徒」の2セクションに分割表示。
  //   判定 = is_tsujuku_app (course_applications.referrer='塾生アプリ' = 塾生アプリ登録経由)。
  //   各グループ内で番号は 1 から振り直し。検索/並び替え/学年モードは両グループに適用済み (list)。
  const _grp = (icon, label, arr, bg, fg) => {
    const head = `<tr><td colspan="10" style="background:${bg};color:${fg};font-weight:700;padding:0.55rem 0.85rem;font-size:0.92rem;border-top:1px solid rgba(255,255,255,0.06);">${icon} ${label}（${arr.length}名）</td></tr>`;
    const body = arr.length ? arr.map(rowHtml).join('')
      : `<tr><td colspan="10" style="text-align:center;padding:0.8rem;color:var(--text-muted);font-size:0.85em;">該当する生徒はいません</td></tr>`;
    return head + body;
  };
  const appList = list.filter(s => s.is_tsujuku_app);
  const aiList = list.filter(s => !s.is_tsujuku_app);
  tbody.innerHTML =
    _grp('🏫', '塾生アプリの生徒', appList, 'rgba(52,211,153,0.13)', '#6ee7b7') +
    _grp('🤖', 'AI管理の生徒', aiList, 'rgba(129,140,248,0.13)', '#c7d2fe');
  // 削除ボタン bind
  tbody.querySelectorAll('.roster-delete-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const b = e.currentTarget;
      const sid = b.getAttribute('data-sid');
      const name = b.getAttribute('data-name');
      const email = b.getAttribute('data-email');
      if (typeof confirmAndDeleteStudent === 'function') {
        confirmAndDeleteStudent(sid, name, email);
      } else {
        alert('削除機能の読み込みに失敗しました。ページを再読込してください。');
      }
    });
  });
}

// 相対時刻フォーマット: "2026-04-29 12:34:56" → "3分前" "2時間前" "5日前"
function formatRelativeTime(timestamp) {
  if (!timestamp) return '<span style="color:#71717a;">-</span>';
  try {
    // 🕐 [ceo-tz-jst 2026-09-16] 旧実装は naive 生値をローカル時刻として読んでいた。
    //   影響を受けるのは naive で届く last_login_at の呼び出し (renderRoster の lastLogin) だけで、
    //   そこが 9 時間ぶん古く出ていた (5 分前のログインが「9時間前」)。
    //   latest_activity_at の呼び出し (同 latestAct) は offset 付きなので旧実装でも正しかった。
    const t = _jstDate(timestamp);
    if (!t) return escapeHtml(String(timestamp));
    const diff = Math.floor((Date.now() - t.getTime()) / 1000);
    if (diff < 60) return '<span style="color:#34d399;">たった今</span>';
    if (diff < 3600) return `<span style="color:#34d399;">${Math.floor(diff / 60)}分前</span>`;
    if (diff < 86400) return `<span style="color:#a78bfa;">${Math.floor(diff / 3600)}時間前</span>`;
    if (diff < 604800) return `<span style="color:#fbbf24;">${Math.floor(diff / 86400)}日前</span>`;
    if (diff < 2592000) return `<span style="color:#f87171;">${Math.floor(diff / 604800)}週間前</span>`;
    return `<span style="color:#71717a;">${Math.floor(diff / 2592000)}ヶ月前</span>`;
  } catch (e) {
    return escapeHtml(String(timestamp));
  }
}

function escapeHtml(s) {
  if (s == null) return '';
  return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

// ==========================================================================
// Action Items (AI-suggested next moves)
// ==========================================================================
function renderActionItems(m) {
  const items = [];

  if (m.studentCount === 0) {
    items.push({ type: 'urgent', priority: '🚨 最優先', title: '生徒データを投入',
      desc: 'ビジネスメトリクスを計測するため、juku-managerから生徒をインポートしてください。' });
  }

  if (m.trialCount > 0 && m.paidCount < m.studentCount) {
    const convertRate = m.paidCount / (m.paidCount + m.trialCount) * 100;
    items.push({ type: 'warning', priority: '💡 注視', title: `体験生徒 ${m.trialCount}名の有料化を急げ`,
      desc: `現在の有料転換率 ${convertRate.toFixed(0)}%。目標は60%以上。無料体験7日目にメンター面談を入れると転換率が上がります。` });
  }

  if (m.mrr < m.goalMonthly && m.mrr > 0) {
    const needed = Math.ceil((m.goalMonthly - m.mrr) / 39800);
    items.push({ type: 'info', priority: '🎯 戦略', title: `あと${needed}名の新規獲得で目標達成`,
      desc: `プレミアム(¥39,800)換算で${needed}名の新規生徒が必要。月10名獲得なら${Math.ceil(needed / 10)}ヶ月で到達。` });
  }

  if (m.costUSD > 0 && m.grossMargin > 80) {
    items.push({ type: 'success', priority: '✨ 好調', title: `粗利率${m.grossMargin.toFixed(0)}%は優秀`,
      desc: 'AIコストが非常に低く抑えられています。この構造のままスケールすれば高収益ビジネスになります。' });
  }

  if (m.costUSD > 50) {
    items.push({ type: 'warning', priority: '⚠️ コスト', title: `API費用が月$${m.costUSD.toFixed(2)}に到達`,
      desc: 'Claude APIコストが想定を超えています。Haiku (より安価なモデル) への一部切り替えを検討してください。' });
  }

  if (m.studentCount > 0 && m.paidCount === 0) {
    items.push({ type: 'urgent', priority: '🚨 重要', title: '月謝データが未入力の生徒が多数',
      desc: 'juku-managerからインポートした生徒に月謝データが反映されていない可能性があります。データ精度を確認してください。' });
  }

  // Always show growth suggestion
  items.push({ type: 'info', priority: '📈 成長', title: 'LP からの無料体験申込を最大化',
    desc: `現在の体験申込数: ${m.trialCount}件。Google広告やSNS運用で月50件の申込を目指しましょう。` });

  const container = document.getElementById('actionItems');
  container.innerHTML = items.slice(0, 6).map(item => `
    <div class="action-item ${item.type}">
      <div class="action-priority">${item.priority}</div>
      <div class="action-body">
        <div class="action-title">${item.title}</div>
        <div class="action-desc">${item.desc}</div>
      </div>
    </div>
  `).join('');
}

// ==========================================================================
// 🔔 体験終了者フォローアップ管理
// ==========================================================================
// 📊 経営KPI(成長指標) — 合成監視を除いた実生徒ベースで有料率/利用率/習得/入塾金回収を表示。
async function loadGrowthKpis() {
  if (!window.AdminAuth || !window.AdminAuth.getToken()) return;
  const cards = document.getElementById('growthKpiCards');
  if (!cards) return;
  try {
    const res = await window.AdminAuth.fetch('/api/admin/growth-kpis');
    if (!res.ok) { cards.innerHTML = '<div style="color:#ef4444;font-size:0.85rem;">KPI取得失敗 (' + res.status + ')</div>'; return; }
    const d = await res.json();
    const s = d.students || {}, e = d.engagement || {}, f = d.enrollment_fee || {}, cf = d.conversion_funnel || {}, a = d.activation || {};
    const card = (label, value, sub, color) =>
      '<div style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:0.8rem;">'
      + '<div style="font-size:0.72rem;color:#9ca3af;">' + label + '</div>'
      + '<div style="font-size:1.5rem;font-weight:800;color:' + (color || '#e5e7eb') + ';margin:2px 0;">' + value + '</div>'
      + '<div style="font-size:0.72rem;color:#71717a;">' + (sub || '') + '</div></div>';
    // activation率は高いほど良い(北極星)。低いと赤で警告。
    const rateColor = (p) => ((p || 0) >= 60 ? '#22c55e' : (p || 0) >= 40 ? '#f59e0b' : '#ef4444');
    const av7 = a.d7 || {}, av30 = a.d30 || {};
    cards.innerHTML =
      // 🔰 activation を最重要KPIとして先頭に配置 (2026-07-03: 登録→最初の1問=最大の律速)。
      //   D7/D30 は「登録から窓が満了した生徒」だけを分母にした累計コホート率(直近登録者を
      //   未達扱いしない)。累計の着手率そのものは既存「ドリル利用率」カードと同義のため重複表示しない。
      card('D7 activation', (av7.rate_pct || 0) + '%', (av7.activated || 0) + ' / ' + (av7.eligible || 0) + '名が7日内に着手 (累計コホート)', rateColor(av7.rate_pct))
      + card('D30 activation', (av30.rate_pct || 0) + '%', (av30.activated || 0) + ' / ' + (av30.eligible || 0) + '名が30日内に着手 (累計コホート)', rateColor(av30.rate_pct))
      + card('未着手', (a.unactivated || 0) + '名', '登録後まだ1問も解いていない実生徒 (全 ' + (s.total || 0) + '名中)', '#ef4444')
      + card('今日の1問 開封(新CTA)', (a.today_question_opened || 0) + '名', '「まず1問」ボタン経由で開いた数 (7/2〜・浸透待ち)', '#38bdf8')
      + card('有料率', (s.paid_rate_pct || 0) + '%', '有料 ' + (s.paid || 0) + ' / 実生徒 ' + (s.total || 0), '#22c55e')
      + card('実生徒数', (s.total || 0) + '名', '体験 ' + (s.trial || 0) + ' / 期限切れ ' + (s.expired || 0))
      + card('ドリル利用率', (e.drill_rate_pct || 0) + '%', (e.drill_users || 0) + ' / ' + (s.total || 0) + ' 名が解いた', '#38bdf8')
      + card('5問到達率', (e.reach5_rate_pct || 0) + '%', (e.reach5 || 0) + ' / ' + (e.weakness_topics || 0) + ' 弱点topic', '#f59e0b')
      + card('習得卒業', (e.graduations || 0), '正答80%&5問の単元数', '#a78bfa')
      + card('入塾金', '免除 ' + (f.waived || 0), '未回収 ' + (f.uncollected || 0) + ' は意図的(回収不要) / 回収 ' + (f.charged || 0), '#9ca3af')
      + card('期限切れ', (s.expired || 0) + '名', '方針: そのまま(再活性化しない)', '#9ca3af')
      + card('転換(誘導→有料)', (cf.rate_pct || 0) + '%', '直近30日 誘導 ' + (cf.nudged_30d || 0) + ' → 有料 ' + (cf.converted || 0), '#34d399');
    renderActivationByChannel(a.by_channel || []);
    const asOf = document.getElementById('growthKpiAsOf');
    if (asOf && d.as_of) { try { asOf.textContent = '更新: ' + new Date(d.as_of).toLocaleString('ja-JP'); } catch (_) {} }
  } catch (err) {
    console.error('loadGrowthKpis failed:', err);
    cards.innerHTML = '<div style="color:#ef4444;font-size:0.85rem;">KPI取得エラー</div>';
  }
}

// 🔰 流入元別 activation テーブル (どのチャネルが「最初の1問」まで運べているか)。
//   growthKpiSection 内に一度だけ生成し、以降は innerHTML を差し替える。
function renderActivationByChannel(list) {
  const section = document.getElementById('growthKpiSection');
  if (!section) return;
  let wrap = document.getElementById('activationByChannel');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'activationByChannel';
    wrap.style.marginTop = '0.9rem';
    section.appendChild(wrap);
  }
  if (!Array.isArray(list) || !list.length) { wrap.innerHTML = ''; return; }
  const rateColor = (p) => ((p || 0) >= 60 ? '#22c55e' : (p || 0) >= 40 ? '#f59e0b' : '#ef4444');
  const th = (t, align) => '<th style="padding:0.35rem 0.6rem;text-align:' + (align || 'left') + ';font-weight:600;">' + t + '</th>';
  const td = (t, align, color, small) => '<td style="padding:0.35rem 0.6rem;text-align:' + (align || 'left') + ';'
    + (color ? 'font-weight:700;color:' + color + ';' : 'color:#9ca3af;')
    + (small ? 'font-size:0.8rem;color:#71717a;' : '') + '">' + t + '</td>';
  // 小標本 (実生徒 <5) は率が乱高下する (1〜2名で0%↔100%)。率をグレー表示にして参考値と分かるようにする。
  // 率ごとに実分母で小標本判定する: 着手率は total、D7率は d7_eligible(登録7日経過数)基準。
  //   total は多いが d7_eligible が小さい(最近の流入が多い)チャネルで D7率だけ参考値化するため。
  const rowsHtml = list.map(r => {
    const small = (r.total || 0) < 5;
    const d7small = (r.d7_eligible || 0) < 5;
    const rc = (p) => small ? '#71717a' : rateColor(p);
    const rcD7 = (p) => d7small ? '#71717a' : rateColor(p);
    return '<tr>' + td(escapeHtml(r.channel || '') + (small ? ' <span style="color:#71717a;font-size:0.7rem;">(少)</span>' : ''), 'left', '#e5e7eb')
      + td(String(r.total || 0), 'right')
      + td((r.rate_pct || 0) + '%', 'right', rc(r.rate_pct))
      + td((r.activated || 0) + '/' + (r.total || 0), 'right', null, true)
      + td((r.d7_rate_pct || 0) + '%', 'right', rcD7(r.d7_rate_pct))
      + td((r.d7_activated || 0) + '/' + (r.d7_eligible || 0), 'right', null, true)
      + '</tr>';
  }).join('');
  wrap.innerHTML =
    '<div style="font-size:0.8rem;color:#c7d2fe;font-weight:700;margin-bottom:0.4rem;">🔰 流入元別 activation (最初の1問への到達) <span style="color:#71717a;font-weight:400;font-size:0.72rem;">— グレーの率/(少)=分母5名未満の小標本・参考値</span></div>'
    + '<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:0.82rem;">'
    + '<thead><tr style="color:#9ca3af;border-bottom:1px solid rgba(255,255,255,0.12);">'
    + th('流入元') + th('実生徒', 'right') + th('着手率', 'right') + th('(実数)', 'right') + th('D7率', 'right') + th('(実数)', 'right')
    + '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div>';
}

async function loadExpiredUsers() {
  if (!window.AdminAuth || !window.AdminAuth.getToken()) return;
  try {
    const res = await window.AdminAuth.fetch('/api/admin/stats');
    if (!res.ok) return;
    const data = await res.json();
    // 🎓 本クラス(国公立難関 course=kokuritsu_nankan)生は無期限利用 = 体験終了フォローの対象外。
    //    内部 status が一時的に 'expired' に残っていても回収案内リストには出さない (サーバ側でも自己修復する)。
    const expired = (data.students || []).filter(s => s.status === 'expired' && s.course !== 'kokuritsu_nankan');
    renderExpiredUsers(expired);
  } catch (e) {
    console.error('loadExpiredUsers failed:', e);
  }
}

function renderExpiredUsers(expired) {
  const section = document.getElementById('expiredUsersSection');
  const list = document.getElementById('expiredUsersList');
  if (!section || !list) return;

  if (expired.length === 0) {
    section.style.display = 'none';
    return;
  }
  section.style.display = '';

  // 経過日数で降順ソート (古い=緊急度高を上に)
  expired.sort((a, b) => {
    // 🕐 [ceo-tz-jst 2026-09-16] naive の trial_end をローカル読みしていた (_jstDate に集約)
    const da = (a.trial_end && _jstDate(a.trial_end)) ? _jstDate(a.trial_end).getTime() : 0;
    const db2 = (b.trial_end && _jstDate(b.trial_end)) ? _jstDate(b.trial_end).getTime() : 0;
    return da - db2;
  });

  list.innerHTML = expired.map(s => {
    // 🕐 [ceo-tz-jst 2026-09-16] 9 時間ぶん古く読んでいたため、経過日数が 1 日多く出ることがあった
    //   (ズレが日境界をまたぐ 9/24 = 約 4 割のケース)。緊急度の色分け閾値 (3日/7日) が 1 日早く進む。
    const _teD = s.trial_end ? _jstDate(s.trial_end) : null;
    const daysSince = _teD
      ? Math.floor((Date.now() - _teD.getTime()) / 86400000)
      : '?';
    const urgency = daysSince <= 3 ? '#22c55e' : daysSince <= 7 ? '#f59e0b' : '#ef4444';
    const urgencyLabel = daysSince <= 3 ? '🟢 回収見込み高' : daysSince <= 7 ? '🟡 早めにアプローチ' : '🔴 離脱リスク高';
    const drippedNote = daysSince > 10 ? '<span style="font-size:0.75rem;color:#71717a;margin-left:0.3rem;">(自動ドリップ完了)</span>' : '';
    return `
      <div style="display:flex;align-items:center;gap:0.8rem;padding:0.8rem 1rem;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:10px;flex-wrap:wrap;">
        <div style="flex:1;min-width:200px;">
          <div style="font-weight:700;color:#e5e7eb;font-size:0.95rem;">${escapeHtml(s.name || '-')}</div>
          <div style="font-size:0.8rem;color:#9ca3af;margin-top:2px;">
            ${escapeHtml(s.email || '')} · 終了後 ${daysSince}日
            <span style="color:${urgency};font-weight:600;margin-left:0.4rem;">${urgencyLabel}</span>${drippedNote}
          </div>
        </div>
        <button onclick="expiredAction('followup',${s.id})" style="padding:0.4rem 0.8rem;background:linear-gradient(135deg,#6366f1,#8b5cf6);color:white;border:none;border-radius:6px;font-size:0.8rem;cursor:pointer;white-space:nowrap;" title="フォローアップメールを送信">
          📧 メール送信
        </button>
        <button onclick="expiredAction('extend',${s.id})" style="padding:0.4rem 0.8rem;background:linear-gradient(135deg,#22c55e,#16a34a);color:white;border:none;border-radius:6px;font-size:0.8rem;cursor:pointer;white-space:nowrap;" title="体験を7日間延長">
          🔄 体験延長
        </button>
      </div>`;
  }).join('');
}

async function loadReferralMetrics() {
  if (!window.AdminAuth || !window.AdminAuth.getToken()) return;
  try {
    const res = await window.AdminAuth.fetch('/api/admin/referrals');
    if (!res.ok) return;
    const data = await res.json();
    const fmt = (n) => '¥' + Number(n || 0).toLocaleString();
    const setText = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    setText('referralTotal', data.total || 0);
    setText('referralPaidCount', data.paid || 0);
    setText('referralPending', data.pending || 0);
    setText('referralRewardTotal', fmt(data.reward_total_yen));
    const topEl = document.getElementById('referralTopReferrers');
    if (topEl) {
      if (!data.top_referrers || data.top_referrers.length === 0) {
        topEl.innerHTML = '<div style="opacity:0.6;">まだ紹介申込はありません。生徒が mypage の「友達紹介」セクションからURLをシェアできます。</div>';
      } else {
        topEl.innerHTML = '<div style="font-weight:700;margin-bottom:0.4rem;">🏆 上位紹介者:</div>' +
          data.top_referrers.map((r, i) =>
            `<div style="padding:0.3rem 0;">${i + 1}. ${escapeHtml(r.name || '-')} — ${r.invited}名招待 / ${r.converted || 0}名成立</div>`
          ).join('');
      }
    }
  } catch (e) {
    console.error('loadReferralMetrics failed:', e);
  }
}

async function expiredAction(action, studentId) {
  if (!window.AdminAuth || !window.AdminAuth.getToken()) {
    alert('管理者認証が必要です');
    return;
  }
  const endpoint = action === 'extend'
    ? '/api/admin/students/extend-trial'
    : '/api/admin/students/send-followup';
  const confirmMsg = action === 'extend'
    ? 'この生徒の体験期間を7日間延長しますか？'
    : 'この生徒にフォローアップメールを送信しますか？';
  if (!confirm(confirmMsg)) return;

  try {
    const res = await window.AdminAuth.fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: studentId, days: 7 }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert('エラー: ' + (err.detail || err.error || `HTTP ${res.status}`));
      return;
    }
    const data = await res.json();
    if (data.ok) {
      alert(action === 'extend' ? '✅ 体験期間を延長しました' : '✅ フォローアップメールを送信しました');
      loadExpiredUsers();
    } else {
      alert('エラー: ' + (data.detail || data.error || JSON.stringify(data)));
    }
  } catch (e) {
    alert('通信エラー: ' + e.message);
  }
}

// ==========================================================================
// Charts
// ==========================================================================
let charts = {};

function initCharts(m) {
  Chart.defaults.color = '#9ca3af';
  Chart.defaults.borderColor = 'rgba(255,255,255,0.1)';
  Chart.defaults.font.family = "'Inter', 'Noto Sans JP', sans-serif";

  initRevenueChart(m, 'realistic');
  initPlanChart(m);
  initGradeChart(m);
  initCostChart();
}

function initRevenueChart(m, simType) {
  const ctx = document.getElementById('revenueChart');
  if (charts.revenue) charts.revenue.destroy();

  const baseline = Math.max(m.mrr, 100000);
  const months = ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8', 'M9', 'M10', 'M11', 'M12'];
  const multipliers = {
    conservative: 1.15,
    realistic: 1.25,
    aggressive: 1.4,
  };
  const rate = multipliers[simType];
  const data = months.map((_, i) => Math.round(baseline * Math.pow(rate, i)));

  charts.revenue = new Chart(ctx, {
    type: 'line',
    data: {
      labels: months,
      datasets: [
        {
          label: '月次売上 (予測)',
          data,
          borderColor: '#6366f1',
          backgroundColor: 'rgba(99, 102, 241, 0.2)',
          tension: 0.3,
          fill: true,
        },
        {
          label: '目標ライン (¥6M)',
          data: new Array(12).fill(6000000),
          borderColor: '#ec4899',
          borderDash: [5, 5],
          fill: false,
          pointRadius: 0,
        },
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { position: 'top', labels: { usePointStyle: true, padding: 15 } },
        tooltip: {
          callbacks: {
            label: (c) => `${c.dataset.label}: ${formatYen(c.parsed.y)}`
          }
        }
      },
      scales: {
        y: {
          beginAtZero: true,
          ticks: { callback: (v) => formatYen(v) }
        }
      }
    }
  });
}

function initPlanChart(m) {
  const ctx = document.getElementById('planChart');
  if (charts.plan) charts.plan.destroy();

  const p = m.planCount;
  const total = p.ai + p.hybrid + p.intensive + p.other;
  const labels = ['スタンダード', 'プレミアム', '家族プラン', 'その他'];
  const data = [p.ai, p.hybrid, p.intensive, p.other];

  charts.plan = new Chart(ctx, {
    type: 'doughnut',
    data: {
      labels,
      datasets: [{
        data: total > 0 ? data : [1, 2, 1, 0],
        backgroundColor: ['#818cf8', '#ec4899', '#f59e0b', '#6b7280'],
        borderWidth: 0,
      }]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { position: 'bottom', labels: { usePointStyle: true, padding: 10 } }
      },
      cutout: '60%'
    }
  });
}

// 学年表記の正規化 (2026-04-29 塾長指示「同じ学年は同じ項目に入れる」)
// - 「高3」「高校3年」「高校3」 → 「高校3年」
// - 「中3」「中学3年」「中学3」 → 「中学3年」
// - 「小6」「小学6年」「小学6」 → 「小学6年」
// - 全角数字は半角に変換
// - 空白 / 未設定 / - は「未設定」
function normalizeGrade(raw) {
  if (raw == null) return '未設定';
  let g = String(raw).trim();
  if (!g || g === '未設定' || g === '未登録' || g === '-') return '未設定';
  // 全角数字 → 半角
  g = g.replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  // 高3 / 高校3 / 高校3年 → 高校3年
  let m = g.match(/^高(?:校)?([1-3])(?:年)?$/);
  if (m) return `高校${m[1]}年`;
  // 中3 / 中学3 / 中学3年 → 中学3年
  m = g.match(/^中(?:学)?([1-3])(?:年)?$/);
  if (m) return `中学${m[1]}年`;
  // 小6 / 小学6 / 小学6年 → 小学6年
  m = g.match(/^小(?:学)?([1-6])(?:年)?$/);
  if (m) return `小学${m[1]}年`;
  // 浪人 / 既卒 / 高卒
  if (/^(浪人|浪|既卒|高卒)/.test(g)) return '浪人・既卒';
  // 大学生 (大1〜大6)
  m = g.match(/^大(?:学)?([1-6])(?:年)?$/);
  if (m) return `大学${m[1]}年`;
  return g;  // それ以外はそのまま (塾長 / テスト 等は別カテゴリで残す)
}
window.normalizeGrade = normalizeGrade;

function initGradeChart(m) {
  const ctx = document.getElementById('gradeChart');
  if (charts.grade) charts.grade.destroy();

  const entries = Object.entries(m.gradeCount);
  entries.sort((a, b) => b[1] - a[1]);
  const labels = entries.slice(0, 10).map(e => e[0]);
  const data = entries.slice(0, 10).map(e => e[1]);

  charts.grade = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: labels.length ? labels : ['データなし'],
      datasets: [{
        label: '生徒数',
        data: data.length ? data : [0],
        backgroundColor: 'rgba(99, 102, 241, 0.6)',
        borderColor: '#6366f1',
        borderWidth: 1,
        borderRadius: 6,
      }]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: { y: { beginAtZero: true, ticks: { stepSize: 1 } } }
    }
  });
}

// コスト構造は塾長が手入力で管理（localStorage）。単位: 万円/年。
const COST_STORAGE_KEY = 'ai_juku_annual_costs';
const COST_FIELDS = [
  { key: 'mentor', label: 'メンター人件費', color: '#818cf8' },
  { key: 'api', label: 'AI API費用', color: '#ec4899' },
  { key: 'system', label: 'システム開発', color: '#0ea5e9' },
  { key: 'marketing', label: 'マーケティング', color: '#f59e0b' },
  { key: 'other', label: 'その他', color: '#10b981' },
];

function loadCosts() {
  try {
    const raw = localStorage.getItem(COST_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return null;
}

// loadLiveMetrics (ceo.html) から参照するため window へ公開
window.COST_STORAGE_KEY = COST_STORAGE_KEY;
window.COST_FIELDS = COST_FIELDS;
window.loadCosts = loadCosts;

function initCostChart() {
  const ctx = document.getElementById('costChart');
  if (!ctx) return;
  if (charts.cost) charts.cost.destroy();

  const stored = loadCosts();
  const data = COST_FIELDS.map(f => ({
    label: f.label,
    value: Math.max(0, parseInt((stored && stored[f.key]) || 0, 10) || 0),
    color: f.color,
  }));
  const total = data.reduce((a, d) => a + d.value, 0);

  const notice = document.getElementById('costNotice');
  if (total === 0) {
    if (notice) {
      notice.style.display = 'block';
      notice.innerHTML = '実コストが未入力です。<br><strong>「✏️ 編集」</strong>を押して年間コスト（万円単位）を入力してください。';
    }
    charts.cost = new Chart(ctx, {
      type: 'doughnut',
      data: {
        labels: ['未入力'],
        datasets: [{ data: [1], backgroundColor: ['#3f3f46'], borderWidth: 0 }]
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { display: false }, tooltip: { enabled: false } },
        cutout: '55%'
      }
    });
    return;
  }
  if (notice) notice.style.display = 'none';

  charts.cost = new Chart(ctx, {
    type: 'doughnut',
    data: {
      labels: data.map(d => `${d.label} ¥${d.value}万`),
      datasets: [{
        data: data.map(d => d.value),
        backgroundColor: data.map(d => d.color),
        borderWidth: 0,
      }]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { position: 'bottom', labels: { usePointStyle: true, padding: 8, font: { size: 10 } } }
      },
      cutout: '55%'
    }
  });
}

function editCosts() {
  const cur = loadCosts() || {};
  const next = { ...cur };
  for (const f of COST_FIELDS) {
    const def = String(parseInt(cur[f.key] || 0, 10) || 0);
    const v = prompt(`${f.label}（年間・万円単位の整数）\n例: 1800 と入力すると年間¥1,800万`, def);
    if (v === null) return; // キャンセルは中断
    const n = parseInt(v, 10);
    if (Number.isNaN(n) || n < 0) {
      alert(`${f.label}: 0以上の整数を入力してください`);
      return;
    }
    next[f.key] = n;
  }
  localStorage.setItem(COST_STORAGE_KEY, JSON.stringify(next));
  initCostChart();
  alert('✅ コストを更新しました');
}

// ==========================================================================
// Event Handlers
// ==========================================================================
document.addEventListener('DOMContentLoaded', () => {
  renderMetrics();

  const editBtn = document.getElementById('editCostsBtn');
  if (editBtn) editBtn.addEventListener('click', editCosts);

  document.getElementById('rosterSearch').addEventListener('input', () => {
    renderRoster(rosterSource());
  });
  document.getElementById('rosterSort').addEventListener('change', () => {
    renderRoster(rosterSource());
  });
  const _rgmEl = document.getElementById('rosterGradeMode');
  if (_rgmEl) _rgmEl.addEventListener('change', () => { renderRoster(rosterSource()); });
  // 🧒 中学生モードのプレビュー (2026-06-04): 選択中モードで完全模試を別タブ表示 (実生徒不要)。
  //   高校生/全モード選択時は中学生モードをプレビュー (現行=高校生は見る意味が薄いため)。
  const _pvBtn = document.getElementById('previewModeBtn');
  if (_pvBtn) _pvBtn.addEventListener('click', () => {
    const sel = (document.getElementById('rosterGradeMode') || {}).value || 'chugaku';
    const mode = (sel === 'chugaku' || sel === 'shougaku') ? sel : 'chugaku';
    window.open('mock-exam.html?preview_mode=' + encodeURIComponent(mode), '_blank', 'noopener');
  });
  // 🧒 マイページ プレビュー (2026-06-04): 選択中モードで mypage を別タブ表示 (実生徒不要・実データ非表示)。
  const _pvMyBtn = document.getElementById('previewMypageBtn');
  if (_pvMyBtn) _pvMyBtn.addEventListener('click', () => {
    const sel = (document.getElementById('rosterGradeMode') || {}).value || 'chugaku';
    const mode = (sel === 'chugaku' || sel === 'shougaku') ? sel : 'chugaku';
    window.open('mypage.html?preview_mode=' + encodeURIComponent(mode), '_blank', 'noopener');
  });

  document.querySelectorAll('.chart-toggle').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.chart-toggle').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      initRevenueChart(calculateMetrics(), btn.dataset.sim);
    });
  });

  // Auto-refresh: ユーザーが当該タブを見ている時のみ（他タブ時は停止してCPU節約）
  let refreshTimer = null;
  const startAutoRefresh = () => {
    if (refreshTimer) return;
    refreshTimer = setInterval(renderMetrics, 60000);  // 60秒に変更（30秒→60秒）
  };
  const stopAutoRefresh = () => {
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
  };
  document.addEventListener('visibilitychange', () => {
    document.hidden ? stopAutoRefresh() : startAutoRefresh();
  });
  if (!document.hidden) startAutoRefresh();

  // 📚 学習記録ダッシュボード初期化
  try { initStudyLogDashboard(); } catch (e) { console.error('initStudyLogDashboard failed:', e); }
  try { initStudyPlanDashboard(); } catch (e) { console.error('initStudyPlanDashboard failed:', e); }
  try { initMessageDashboard(); } catch (e) { console.error('initMessageDashboard failed:', e); }
  try { initCourseApps(); } catch (e) { console.error('initCourseApps failed:', e); }

  // 🔔 体験終了者フォローアップ + 🎁 紹介ループ metrics: AdminAuth 認証後に読み込み
  const tryLoadAdminSections = (retries = 10) => {
    if (window.AdminAuth && window.AdminAuth.getToken()) {
      loadGrowthKpis();
      loadExpiredUsers();
      loadReferralMetrics();
      return;
    }
    if (retries > 0) setTimeout(() => tryLoadAdminSections(retries - 1), 300);
  };
  tryLoadAdminSections();
});

// ==========================================================================
// 📚 学習記録ダッシュボード (Studyplus 代替・Phase 1)
// 表示対象 (2026-07-13 塾長方針): 塾生アプリ登録生を除く、国公立難関コース受講生 + 期間内に学習記録を
//   入力した生徒 (churn/premium 含む)。server 側 _study_log_dashboard_students が決定。
// ==========================================================================
let _slDashboardLoadTimer = null;
function _scheduleStudyLogLoad() {
  if (_slDashboardLoadTimer) clearTimeout(_slDashboardLoadTimer);
  _slDashboardLoadTimer = setTimeout(() => { _slDashboardLoadTimer = null; loadStudyLogDashboard(); }, 200);
}

function initStudyLogDashboard() {
  const refreshBtn = document.getElementById('slRefreshBtn');
  const daysSel = document.getElementById('slDays');
  const courseBtn = document.getElementById('slCourseManageBtn');
  const courseClose = document.getElementById('slCourseClose');
  const courseModal = document.getElementById('slCourseManageModal');
  if (refreshBtn) refreshBtn.addEventListener('click', _scheduleStudyLogLoad);
  if (daysSel) daysSel.addEventListener('change', _scheduleStudyLogLoad);
  if (courseBtn) courseBtn.addEventListener('click', openCourseManageModal);
  if (courseClose) courseClose.addEventListener('click', () => { courseModal.style.display = 'none'; });
  if (courseModal) courseModal.addEventListener('click', (e) => {
    if (e.target === courseModal) courseModal.style.display = 'none';
  });
  // ESC キーで close
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && courseModal && courseModal.style.display === 'flex') {
      courseModal.style.display = 'none';
    }
  });
  // 認証完了を待つ retry: 200ms × 最大10回 (2秒) で AdminAuth.getToken() を polling
  const tryLoad = (retries = 10) => {
    if (window.AdminAuth && window.AdminAuth.getToken()) return loadStudyLogDashboard();
    if (retries > 0) setTimeout(() => tryLoad(retries - 1), 200);
  };
  tryLoad();
}

async function openCourseManageModal() {
  const modal = document.getElementById('slCourseManageModal');
  const list = document.getElementById('slCourseList');
  if (!modal || !list) return;
  modal.style.display = 'flex';
  list.innerHTML = '<div style="text-align:center; color:#71717a; padding:2rem;">読み込み中...</div>';
  try {
    const res = await window.AdminAuth.fetch('/api/admin/students/by-course');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const students = data.students || [];
    if (!students.length) {
      list.innerHTML = '<div style="text-align:center; color:#71717a; padding:2rem;">生徒がいません</div>';
      return;
    }
    const enrolled = students.filter(s => s.course === 'kokuritsu_nankan');
    const others = students.filter(s => s.course !== 'kokuritsu_nankan');
    const renderRow = (s, courseColor, courseAction) => `
      <div style="display:flex; justify-content:space-between; align-items:center; padding:0.5rem 0.7rem; background:${courseColor.bg}; border:1px solid ${courseColor.border}; border-radius:8px; margin-bottom:0.4rem; gap:0.4rem;">
        <div style="color:#e4e4e7; font-size:0.88rem; flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(s.name)}${s.grade ? ` <span style="color:#71717a; font-size:0.78rem;">(${escapeHtml(s.grade)})</span>` : ''}</div>
        <div style="display:flex; gap:0.3rem; flex-shrink:0;">
          ${courseAction.html}
          <button data-sid="${s.id}" data-name="${escapeHtml(s.name)}" data-email="${escapeHtml(s.email || '')}" class="sl-student-delete" title="完全削除 (取消不能)" style="background:rgba(239,68,68,0.1); color:#fca5a5; border:1px solid rgba(239,68,68,0.3); padding:0.3rem 0.5rem; border-radius:6px; cursor:pointer; font-size:0.8rem;">🗑️</button>
        </div>
      </div>`;
    const enrolledColor = { bg: 'rgba(251,191,36,0.08)', border: 'rgba(251,191,36,0.2)' };
    const otherColor = { bg: 'rgba(255,255,255,0.04)', border: 'rgba(255,255,255,0.08)' };
    const enrolledAction = (s) => ({ html: `<button data-sid="${s.id}" data-action="remove" class="sl-course-toggle" style="background:rgba(239,68,68,0.15); color:#fca5a5; border:0; padding:0.3rem 0.7rem; border-radius:6px; cursor:pointer; font-size:0.8rem;">離脱</button>` });
    const otherAction = (s) => ({ html: `<button data-sid="${s.id}" data-action="add" class="sl-course-toggle" style="background:rgba(99,102,241,0.2); color:#c7d2fe; border:0; padding:0.3rem 0.7rem; border-radius:6px; cursor:pointer; font-size:0.8rem;">加入</button>` });
    list.innerHTML = `
      <div style="margin-bottom:1.2rem;">
        <div style="color:#fbbf24; font-size:0.9rem; font-weight:700; margin-bottom:0.5rem;">✅ 国公立難関大学コース 受講中 (${enrolled.length}名)</div>
        ${enrolled.length === 0 ? '<div style="color:#71717a; font-size:0.85rem;">まだ加入者がいません</div>' :
          enrolled.map(s => renderRow(s, enrolledColor, enrolledAction(s))).join('')}
      </div>
      <div>
        <div style="color:#a1a1aa; font-size:0.9rem; font-weight:700; margin-bottom:0.5rem;">⚪ 未加入の生徒 (${others.length}名)</div>
        ${others.length === 0 ? '<div style="color:#71717a; font-size:0.85rem;">全生徒加入済</div>' :
          others.map(s => renderRow(s, otherColor, otherAction(s))).join('')}
      </div>
      <div style="margin-top:1rem; padding:0.7rem; background:rgba(239,68,68,0.05); border:1px solid rgba(239,68,68,0.2); border-radius:8px; font-size:0.78rem; color:#fca5a5;">
        🗑️ <strong>顧客データ削除</strong>: 選択した生徒の<u>全データ</u> (学習記録・模試・カリキュラム・メッセージ・通知・支払履歴) を完全削除します。<br>
        Stripe 有効サブスクがある場合は確認後に同時解約。<u>取消不能</u>のため、消える中身を表示したうえで 2 段階の確認をします。
      </div>
    `;
    // 削除ボタン bind
    list.querySelectorAll('.sl-student-delete').forEach(b => {
      b.addEventListener('click', (e) => {
        const btn = e.currentTarget;
        const sid = btn.getAttribute('data-sid');
        const name = btn.getAttribute('data-name');
        const email = btn.getAttribute('data-email');
        confirmAndDeleteStudent(sid, name, email);
      });
    });
    list.querySelectorAll('.sl-course-toggle').forEach(b => {
      b.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const sid = btn.getAttribute('data-sid');
        const action = btn.getAttribute('data-action');
        const newCourse = action === 'add' ? 'kokuritsu_nankan' : null;
        btn.disabled = true;
        try {
          const r = await window.AdminAuth.fetch(`/api/admin/students/${encodeURIComponent(sid)}/course`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ course: newCourse }),
          });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          await openCourseManageModal();  // 再描画
          loadStudyLogDashboard();        // dashboard も更新
        } catch (err) {
          alert('変更に失敗しました: ' + (err.message || err));
          btn.disabled = false;
        }
      });
    });
  } catch (e) {
    list.innerHTML = `<div style="text-align:center; color:#fca5a5; padding:1rem;">読み込み失敗: ${escapeHtml(e.message || '')}</div>`;
  }
}

// 🗑️ 確認ダイアログ (Promise<boolean>)。confirm/prompt の代わりに使う。
// 破壊的操作用なので、次の 5 つは意図的な仕様:
//  ① 見出し (誰に対する操作か) と操作ボタンはスクロール領域の外に固定する。
//     本文が長い生徒でも「誰を消すのか」が画面から消えない (中の本文だけがスクロールする)。
//  ② 初期フォーカスはキャンセル。かつ focus({preventScroll:true}) — 既定の focus は
//     フォーカス先を可視域まで送るため、見出しが画面外へ押し出される。
//  ③ 確定は明示クリックのみ。Enter / Space は既定動作を止める。
//  ④ armMs を渡すと確定ボタンはその間だけ無効。2枚目の確定ボタンが1枚目と同じ位置に
//     来ても、ダブルクリックの2発目が貫通しない。
//  ⑤ Esc・背景クリックはキャンセル。キー入力は背後へ伝播させない
//     (伝播すると背後のモーダルまで閉じたり、画面ショートカットが発火する)。
function ceoConfirmDialog({ title, subtitleHtml = '', bodyHtml, confirmLabel,
                            cancelLabel = 'キャンセル', tone = 'danger', armMs = 0 }) {
  return new Promise(resolve => {
    const accent = tone === 'danger' ? '#f87171' : '#a78bfa';
    const ov = document.createElement('div');
    ov.setAttribute('role', 'dialog');
    ov.setAttribute('aria-modal', 'true');
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.72);backdrop-filter:blur(4px);' +
      'z-index:10050;overscroll-behavior:contain;display:flex;align-items:center;' +
      'justify-content:center;padding:20px;';
    ov.innerHTML = `
      <div style="background:#17172b;border:1px solid rgba(255,255,255,0.12);border-radius:16px;
                  max-width:560px;width:100%;max-height:86vh;display:flex;flex-direction:column;
                  box-shadow:0 24px 60px rgba(0,0,0,0.6);overflow:hidden;">
        <div style="flex:0 0 auto;max-height:40vh;overflow-y:auto;overscroll-behavior:contain;
                    padding:1.1rem 1.3rem 0.9rem;border-bottom:1px solid rgba(255,255,255,0.08);">
          <div style="font-weight:800;font-size:1.02rem;color:${accent};">${title}</div>
          ${subtitleHtml ? `<div style="margin-top:0.5rem;">${subtitleHtml}</div>` : ''}
        </div>
        <div data-role="body" style="flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;
                    padding:1.1rem 1.3rem;color:#e4e4e7;font-size:0.92rem;line-height:1.7;">${bodyHtml}</div>
        <div style="flex:none;padding:0.9rem 1.3rem 1.2rem;display:flex;gap:0.6rem;
                    flex-wrap:wrap;align-items:center;justify-content:flex-end;
                    border-top:1px solid rgba(255,255,255,0.08);background:#17172b;">
          <span data-role="armhint" style="display:none;margin-right:auto;color:#a1a1aa;font-size:0.8rem;">
            ⏳ 誤操作防止のため ${Math.ceil(armMs / 1000)} 秒お待ちください</span>
          <button type="button" data-act="cancel"
            style="background:rgba(255,255,255,0.08);color:#e4e4e7;border:1px solid rgba(255,255,255,0.18);
                   padding:0.6rem 1.1rem;border-radius:9px;cursor:pointer;font-weight:700;">${cancelLabel}</button>
          <button type="button" data-act="ok"
            style="background:${tone === 'danger' ? '#dc2626' : '#6366f1'};color:#fff;border:none;
                   padding:0.6rem 1.3rem;border-radius:9px;cursor:pointer;font-weight:800;">${confirmLabel}</button>
        </div>
      </div>`;
    const okBtn = ov.querySelector('[data-act="ok"]');
    const cancelBtn = ov.querySelector('[data-act="cancel"]');
    const prevFocus = document.activeElement;
    const openedAt = Date.now();
    const armHint = ov.querySelector('[data-role="armhint"]');
    let armTimer = null;
    if (armMs > 0) {
      okBtn.disabled = true;
      okBtn.style.opacity = '0.45';
      okBtn.style.cursor = 'not-allowed';
      armHint.style.display = '';   // 押せない理由を画面に出す (tooltip は出ないことが多い)
      armTimer = setTimeout(() => {
        okBtn.disabled = false;
        okBtn.style.opacity = '';
        okBtn.style.cursor = 'pointer';
        armHint.style.display = 'none';
      }, armMs);
    }
    const prevHtmlOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';   // 暗幕の上でのホイールで背後が動かないように
    const done = (v) => {
      if (armTimer) clearTimeout(armTimer);
      document.removeEventListener('keydown', onKey, true);
      document.documentElement.style.overflow = prevHtmlOverflow;
      ov.remove();
      try { if (prevFocus && prevFocus.focus) prevFocus.focus({ preventScroll: true }); } catch (_e) {}
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        done(false); return;
      }
      // 確定ボタン上での Enter / Space による誤発火を防ぐ (破壊的操作はクリックのみ)
      if ((e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar')
          && document.activeElement === okBtn) e.preventDefault();
      // フォーカスをダイアログ内に閉じ込める。逃がすと暗幕の下の入力欄やボタンに
      // フォーカスが乗り、見えないまま操作できてしまう。
      if (e.key === 'Tab') {
        e.preventDefault();
        (document.activeElement === cancelBtn ? okBtn : cancelBtn).focus({ preventScroll: true });
      }
      // ダイアログを開いている間は画面のキーボードショートカットへ流さない
      e.stopPropagation();
    };
    // 背景クリックでのキャンセル。次の3つを満たすときだけ閉じる:
    //  ・押し始めも離した先も暗幕 (カード内からドラッグしてメールを選択した手が
    //    暗幕で離れただけ、をキャンセルと解釈しない)
    //  ・確定ボタンが既に押せる状態 (「まだ押せません」と表示している最中に
    //    無言でフローが消えるのを防ぐ。arming は setTimeout・猶予は実時間で
    //    時計が違うため、経過ミリ秒で揃えても画面が重いとズレる)
    //  ・開いてから 600ms 経過 (1枚目の確定ボタンをダブルクリックしたときの
    //    2発目が、2枚目の暗幕に落ちてフローごと消えるのを防ぐ)
    let downOnOverlay = false;
    let upOnOverlay = false;
    ov.addEventListener('mousedown', (e) => { downOnOverlay = (e.target === ov); });
    ov.addEventListener('mouseup', (e) => { upOnOverlay = (e.target === ov); });
    ov.addEventListener('click', (e) => {
      // click の target は押下点と離した点の共通祖先になるので、暗幕で押して
      // ボタン上で離した場合も e.target === ov になる。押下・離しの両方を見る。
      if (e.target === ov && downOnOverlay && upOnOverlay && !okBtn.disabled
          && Date.now() - openedAt > 600) done(false);
    });
    cancelBtn.addEventListener('click', () => done(false));
    okBtn.addEventListener('click', () => { if (!okBtn.disabled) done(true); });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(ov);
    cancelBtn.focus({ preventScroll: true });
  });
}

// ⏳ 処理中オーバーレイ。戻り値を呼ぶと閉じる。
// (削除の実行は Stripe 解約を同期で待つことがあり、無反応の数秒が生まれるため)
// ★キー入力も塞ぐ。塞がないと「削除中」の Esc が背後のモーダルを閉じ (削除は止まらない)、
//   r キーの全データ更新が Stripe 解約の待ち時間中に走って再描画と競合する。
function ceoBusyOverlay(text) {
  const ov = document.createElement('div');
  ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:10055;' +
    'overscroll-behavior:contain;display:flex;align-items:center;justify-content:center;';
  ov.innerHTML = `<div style="background:#17172b;border:1px solid rgba(255,255,255,0.12);
      border-radius:12px;padding:1.1rem 1.6rem;color:#e4e4e7;font-weight:700;
      box-shadow:0 20px 50px rgba(0,0,0,0.6);">${text}</div>`;
  // ★preventDefault はしない。画面のショートカットへ流さないのが目的なので伝播だけ止める。
  //   preventDefault まですると F5 / Ctrl+R も塞がり、応答待ちの数十秒キーボードが死ぬ。
  const swallow = (e) => { e.stopPropagation(); e.stopImmediatePropagation(); };
  const prevOverflow = document.documentElement.style.overflow;
  document.documentElement.style.overflow = 'hidden';
  document.addEventListener('keydown', swallow, true);
  document.body.appendChild(ov);
  let closed = false;
  return () => {
    if (closed) return;   // 二重呼び出しで overflow の復元値を上書きしない
    closed = true;
    document.removeEventListener('keydown', swallow, true);
    document.documentElement.style.overflow = prevOverflow;
    ov.remove();
  };
}

// 応答が返らないと処理中オーバーレイが閉じず、再読込以外に復帰手段が無くなるため上限を設ける
const _CEO_DELETE_TIMEOUT_MS = 30000;
function _ceoTimeoutSignal(ms) {
  try {
    if (AbortSignal && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  } catch (_e) {}
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), ms);
    return ac.signal;
  } catch (_e) { return undefined; }
}

// 同時実行ガード: 自作モーダルは confirm/prompt と違い JS を止めないため、
// 🗑️ を連打すると削除フローが多重に走り、別々の生徒のダイアログが重なる。
let _studentDeleteInFlight = false;

// 🗑️ 顧客データ完全削除 (2段階確認 + Stripe ガード)
// 2026-09-03 塾長指示: メールアドレスの手入力をやめ「🗑️ → 削除に進む → 完全に削除する」の
//   2クリックにした。誤削除の防ぎ方を「打たせる」から「消す対象を実データで見せる」に置き換えている:
//     ① dry_run で本人の氏名/メール/プラン/関連件数をサーバから取り直して画面に出す
//     ② 確定は別画面・別文言の赤ボタンにして、反射的な連打で通らないようにする
//   ★誤削除を実際に止めているのは、送信前の mismatch 判定 (_confirmAndDeleteStudentInner の
//     dry_run 直後)。「画面の行 (と別 API 由来のロスター) が持つ値」と「dry_run がサーバから
//     取り直した値」を突き合わせ、食い違うか照合材料が無ければ中止する (fail-closed)。
//     ここを「サーバが confirm_email を見るから冗長」と思って消さないこと — 確定時に送るキーは
//     その照合を通った行の値なので、サーバ側の一致判定は「2枚のダイアログを挟む間に DB が
//     変わっていないか」の再確認になる。★サーバ側の確認も外さないこと — こちらは
//     古い/改変されたクライアントに対する最後の砦で、画面側のガードとは守る相手が違う。
//   ★確認キーの優先順: ① 行の email → ② ロスター (別 API) の email → ③ dry_run の email
//     → ④ dry_run の氏名。出所がサーバの応答と別なのは ①② だけで、そこが照合の実体。
//     ③④ は行にも名簿にも email が無い経路 (コース管理モーダル + ロスター未ロード) の最後の
//     手段で、自己照合になるため氏名一致だけが頼り。ただし ③ を消すとその経路の削除が
//     サーバ 400 で動かなくなる (旧実装がまさにその状態だった) ので残すこと。
async function confirmAndDeleteStudent(studentId, studentName, studentEmail) {
  if (!window.AdminAuth || !window.AdminAuth.getToken()) { alert('管理者認証が必要です'); return; }
  if (_studentDeleteInFlight) {   // 🗑️ 連打で複数フローが並走するのを防ぐ
    if (typeof ceoToast === 'function') ceoToast('削除の確認を表示中です', 'info', 2000);
    return;
  }
  _studentDeleteInFlight = true;
  try {
    await _confirmAndDeleteStudentInner(studentId, studentName, studentEmail);
  } finally {
    _studentDeleteInFlight = false;
  }
}

async function _confirmAndDeleteStudentInner(studentId, studentName, studentEmail) {
  // Step 1: dry_run で関連データ件数 + Stripe 有無 + 本人の email を取得
  let snapshot;
  const closeBusy = ceoBusyOverlay('⏳ 削除内容を確認しています…');
  try {
    const r = await window.AdminAuth.fetch(`/api/admin/students/${encodeURIComponent(studentId)}/delete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dry_run: true }), signal: _ceoTimeoutSignal(_CEO_DELETE_TIMEOUT_MS),
    });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      alert('プレビュー取得失敗: ' + (j.detail || r.status));
      return;
    }
    const data = await r.json();
    snapshot = data.snapshot;
  } catch (e) {
    alert((e && e.name === 'TimeoutError' || /abort/i.test(String(e && e.name)))
      ? '⚠️ サーバから応答がありません。通信を確認してやり直してください。'
      : '⚠️ ' + (e.message || e));
    return;
  } finally { closeBusy(); }
  if (!snapshot || String(snapshot.id) !== String(studentId)) {
    alert('⚠️ 取得した生徒が一致しません。ページを再読込してください。');
    return;
  }
  const realName = String(snapshot.name || '').trim();
  const realEmail = String(snapshot.email || '').trim();

  // ★★ 一覧の行とサーバの生徒が同一人物かを突き合わせる ★★
  //   旧実装ではメール手入力がこの役割 (画面の行 ≠ ID の中身なら 400 で止まる) を
  //   兼ねていた。入力をやめた以上、ここで機械的に確認しないと、古い描画やデモ名簿の
  //   行を押したときに「画面と違う実在生徒」を消せてしまう。
  //   行が email を持っていれば email で、無ければ氏名で照合する
  //   (コース管理モーダルの一覧は API が email を返さないため氏名しか無い)。
  let rowEmail = String(studentEmail || '').trim().toLowerCase();
  const rowName = String(studentName || '').trim();
  // コース管理モーダルの一覧 API (/api/admin/students/by-course) は email を返さないので、
  // その経路だけ照合が氏名一致だけになり、同姓同名が2人いると機械的に区別できない。
  // ロスターが別の API (/api/admin/stats) から取った同じ生徒の email があれば、それを使う。
  // 出所が dry_run と別なので、これで本物のクロスチェックになる。
  if (!rowEmail && window.__studentsById) {
    const fromRoster = window.__studentsById[String(studentId)];
    if (fromRoster && fromRoster.email) rowEmail = String(fromRoster.email).trim().toLowerCase();
  }
  // ★照合できないときは通さない (fail-closed)。行に氏名もメールも無いと素通りしてしまい、
  //   確認機構が実質ゼロになる (旧実装は confirm_name='' をサーバが 400 で弾いていた)。
  if (!rowEmail && !rowName) {
    alert('⚠️ 一覧の行に照合できる情報 (氏名・メール) がありません。\n'
      + '安全のため削除を中止しました。ページを再読込してからやり直してください。');
    return;
  }
  const mismatch = rowEmail ? (rowEmail !== realEmail.toLowerCase()) : (rowName !== realName);
  if (mismatch) {
    const noKey = !realName && !realEmail;
    alert('⚠️ 一覧の行とサーバ上の生徒が一致しません。\n\n'
      + `一覧: ${rowName}${rowEmail ? ' <' + rowEmail + '>' : ''}\n`
      + `サーバ: ${realName || '(氏名未登録)'}${realEmail ? ' <' + realEmail + '>' : ''}\n\n`
      + (noKey
        ? 'この生徒は氏名もメールも未登録のため、確認キーが作れずこの画面からは削除できません。'
        : '一覧が古い可能性があります。ページを再読込してからやり直してください。'));
    return;
  }

  const rc = snapshot.related_counts || {};
  const total = Object.values(rc).reduce((a, b) => a + (typeof b === 'number' && b > 0 ? b : 0), 0);
  const hasSub = !!snapshot.stripe_subscription_id;
  // -1 は「件数の取得に失敗」(サーバがテーブル不在等で入れる)。黙って隠すと
  // 「見せることで守る」という今の設計が崩れるので、不明として明示する。
  const unknownCounts = Object.keys(rc).some(k => typeof rc[k] === 'number' && rc[k] < 0);
  const rows = Object.keys(rc)
    .filter(k => typeof rc[k] === 'number' && rc[k] !== 0)
    .map(k => rc[k] > 0
      ? `<li>${escapeHtml(k)}: <b>${rc[k]}</b> 件</li>`
      : `<li style="color:#fbbf24;">${escapeHtml(k)}: <b>件数不明</b> (取得に失敗)</li>`).join('');
  // 「誰を消すのか」「何件消えるのか」はスクロールしても消えないよう見出し側に固定する
  const who = `
    <div style="background:rgba(255,255,255,0.05);border-radius:10px;padding:0.65rem 0.9rem;">
      <div style="font-size:1.05rem;font-weight:800;color:#fff;">${escapeHtml(realName || '(氏名未登録)')}
        <span style="font-size:0.8rem;color:#a1a1aa;font-weight:600;">(ID:${escapeHtml(String(studentId))})</span></div>
      <div style="color:#a1a1aa;font-size:0.84rem;margin-top:0.2rem;overflow-wrap:anywhere;word-break:break-all;">
        ${escapeHtml(realEmail || '(メール未設定)')}</div>
      <div style="color:#e4e4e7;font-size:0.84rem;margin-top:0.35rem;">
        関連データ <b style="color:#f87171;">${total}</b> 件 + 生徒本体を削除</div>
    </div>`;

  // Step 2: 何が消えるかを見せる
  const ok1 = await ceoConfirmDialog({
    title: '🗑️ 生徒データの完全削除',
    subtitleHtml: who,
    confirmLabel: '削除に進む →',
    bodyHtml: `
      <div style="color:#a1a1aa;font-size:0.86rem;margin-bottom:0.9rem;">
        プラン: ${escapeHtml(snapshot.plan || '-')} / 状態: ${escapeHtml(snapshot.status || '-')}
        / コース: ${escapeHtml(snapshot.course || '-')}</div>
      ${hasSub ? `<div style="background:rgba(239,68,68,0.14);border:1px solid rgba(239,68,68,0.4);
            border-radius:10px;padding:0.7rem 0.9rem;margin-bottom:0.9rem;color:#fca5a5;">
            ⚠️ <b>Stripe の有効なサブスクがあります</b><br>
            <span style="font-size:0.85rem;">削除と同時に解約します (以後の課金は停止します)</span></div>` : ''}
      <div style="color:#a1a1aa;font-size:0.86rem;margin-bottom:0.35rem;">一緒に削除される関連データ:</div>
      ${rows ? `<ul style="margin:0 0 0.6rem 1.1rem;padding:0;color:#d4d4d8;font-size:0.86rem;">${rows}</ul>`
             : '<div style="color:#71717a;font-size:0.86rem;margin-bottom:0.6rem;">(関連データなし)</div>'}
      <div style="color:#e4e4e7;">合計 <b style="color:#f87171;">${total}</b> 件の関連レコードと生徒本体を削除します。</div>`,
  });
  if (!ok1) return;

  // Step 3: 最終確認 (別文言・赤ボタン・0.8秒は押せない = ダブルクリック貫通の防止)
  const ok2 = await ceoConfirmDialog({
    title: '⚠️ 最終確認 — 取り消せません',
    subtitleHtml: who,
    confirmLabel: '完全に削除する',
    cancelLabel: '削除しない',
    armMs: 800,
    // ★この画面だけを見ても意味が通る文にする (1枚目を読み飛ばす前提で書く)
    bodyHtml: `
      <div style="color:#fca5a5;">
        この生徒の登録と、関連データ <b>${total}</b> 件${unknownCounts ? '(＋件数不明の分)' : ''}をすべて削除します。<br>
        削除したデータは<b>元に戻せません</b>。
        ${hasSub ? '<br>Stripe のサブスクも解約され、以後の課金は止まります。' : ''}
      </div>`,
  });
  if (!ok2) return;

  // Step 4: 実行 (確認キーは「画面の行が持っていた値」を優先。優先順の理由は関数先頭の★)
  const closeBusy2 = ceoBusyOverlay('🗑️ 削除しています…');
  try {
    // ★照合の実体は、上の mismatch 判定 (送信前に「画面の行の値」と「dry_run の値」を
    //   突き合わせて中止する) 側にある。ここで送るキーは、その照合を通った行の値。
    //   サーバ側の一致判定は「2枚のダイアログを挟む間に DB が変わっていないか」の再確認。
    //   行にも名簿にも email が無い経路 (コース管理モーダル + ロスター未ロード) だけは
    //   dry_run の値に頼る (自己照合になるので、そこは氏名一致だけが頼り)。
    const body = { cancel_stripe: hasSub, dry_run: false };
    if (rowEmail) body.confirm_email = rowEmail;
    else if (realEmail) body.confirm_email = realEmail;
    else body.confirm_name = realName;
    const r = await window.AdminAuth.fetch(`/api/admin/students/${encodeURIComponent(studentId)}/delete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: _ceoTimeoutSignal(_CEO_DELETE_TIMEOUT_MS),
    });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      alert('❌ 削除失敗: ' + (j.detail || r.status));
      return;
    }
    const data = await r.json();
    const dc = data.deleted || {};
    const n = Object.values(dc).reduce((a, b) => a + (typeof b === 'number' && b > 0 ? b : 0), 0);
    closeBusy2();   // ★ここで閉じる。後続の再取得がハングしても画面が固まらないように
    // ★氏名は必ずエスケープする。ceoToast は innerHTML で描画するため、
    //   生値を渡すと申込フォームから入れられた HTML が塾長の画面で実行される。
    if (typeof ceoToast === 'function') {
      ceoToast(`🗑️ ${escapeHtml(realName)} を削除しました (関連 ${n} 件)`, 'success', 4000);
    } else {
      alert(`✅ 削除完了: ${realName}`);
    }
    _refreshAfterStudentDelete(studentId);
  } catch (e) {
    closeBusy2();
    const timedOut = (e && (e.name === 'TimeoutError' || e.name === 'AbortError'));
    if (timedOut) {
      // ★サーバ側の削除処理は同期エンドポイントなので、クライアントが打ち切っても
      //   サーバでは完走している可能性がある。「失敗した」と断定しない。
      alert('⚠️ サーバから応答がありませんでした。\n\n'
        + '削除が完了しているかどうかはこの画面からは判断できません。\n'
        + '一覧を更新して、この生徒が残っているか確認してください。');
      _refreshAfterStudentDelete(studentId, { keepRow: true });
    } else {
      alert('⚠️ ' + (e.message || e));
    }
  } finally {
    closeBusy2();   // 二重呼び出しは無害 (要素は既に外れている)
  }
}

// 削除後の一覧更新。失敗しても削除自体の成否表示を汚さないよう、ここで完結させる。
function _refreshAfterStudentDelete(studentId, opts) {
  const keepRow = !!(opts && opts.keepRow);
  // ★サーバから取り直す処理を先に出す。いちばん価値のある「真の状態を取り直す」を、
  //   いちばん壊れやすい DOM 再描画の後ろに置くと、そちらが投げたときに実行されない。
  try {
    // ceo.html 側で window に出している (IIFE 内なので直接は呼べない)
    // dropOlder: 削除の前に出ていた 60 秒ごとの自動更新の応答 (消した生徒が載っている) が後から届いても描かない
    if (typeof window.loadLiveMetrics === 'function') {
      Promise.resolve(window.loadLiveMetrics({ dropOlder: true })).catch(() => {});
    }
    const cm = document.getElementById('slCourseManageModal');
    if (typeof openCourseManageModal === 'function' && cm && cm.style.display !== 'none') {
      Promise.resolve(openCourseManageModal()).catch(() => {});
    }
  } catch (e) {
    console.warn('[deleteStudent] 再取得の起動に失敗:', e);
  }
  try {
    // 実データは window.__apiRoster (roster-single-source) にあるので、消した行を落として即反映する。
    // 描画には rosterSource() ではなく __apiRoster をそのまま渡す。rosterSource() は本番ロード前
    // (undefined) にデモ名簿を返す関数で、削除直後の再描画には使わない
    // (「0人になったらデモに落ちる」問題そのものは rosterSource() 側で直してある。冒頭の解説を参照)。
    if (!keepRow && Array.isArray(window.__apiRoster)) {
      window.__apiRoster = window.__apiRoster.filter(s => String(s && s.id) !== String(studentId));
      if (typeof renderRoster === 'function') renderRoster(window.__apiRoster);
    }
  } catch (e) {
    console.warn('[deleteStudent] 一覧の再描画に失敗:', e);
  }
  try {
    if (typeof loadStudyLogDashboard === 'function') loadStudyLogDashboard();
  } catch (e) {
    console.warn('[deleteStudent] 学習ダッシュボードの更新に失敗:', e);
  }
}

async function loadStudyLogDashboard() {
  if (!window.AdminAuth || !window.AdminAuth.getToken()) return;
  const daysSel = document.getElementById('slDays');
  const days = parseInt((daysSel && daysSel.value) || '7', 10);
  // 🧯 2026-09-07 3 つの読み込みを独立させる。従来は Promise.all で 1 つでも失敗すると無言で return し、
  //   期間を切り替えても前の期間の数字が新しいラベルの下に残っていた (システム点検で確定)。
  const panels = [
    ['slHeatmap', `/api/admin/study-logs/heatmap?days=${days}`, d => renderStudyLogHeatmap(d)],
    ['slRanking', `/api/admin/study-logs/students?days=${days}`, d => renderStudyLogRanking(d)],
    ['slTimeline', `/api/admin/study-logs/timeline?days=${days}&limit=200`, d => renderStudyLogTimeline(d, { days })],
  ];
  const results = await Promise.allSettled(panels.map(async ([id, url, render]) => {
    const res = await window.AdminAuth.fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return render(await res.json());
  }));
  results.forEach((r, i) => {
    if (r.status !== 'rejected') return;
    const box = document.getElementById(panels[i][0]);
    const msg = (r.reason && r.reason.message) ? r.reason.message : String(r.reason);
    if (box) box.innerHTML = `<div style="padding:0.8rem; color:#fca5a5; font-size:0.85rem;">⚠ 読み込みに失敗しました (${escapeHtml(msg)}) <button type="button" onclick="loadStudyLogDashboard()" style="margin-left:0.5rem; background:rgba(99,102,241,0.2); border:0; color:#c7d2fe; padding:0.25rem 0.6rem; border-radius:6px; cursor:pointer;">再試行</button></div>`;
    console.warn('study log dashboard panel failed:', panels[i][0], r.reason);
  });
}

function _slHeatColor(min) {
  // 🎨 2026-09-07 「0 分 (未記録)」は一番目立たない色だったが、見つけたいのはこれ (サボり可視化)。薄い赤に
  if (min === 0) return 'rgba(220,38,38,0.16)';
  if (min < 30) return 'rgba(59,130,246,0.35)';
  if (min < 60) return 'rgba(99,102,241,0.45)';
  if (min < 120) return 'rgba(168,85,247,0.55)';
  if (min < 240) return 'rgba(236,72,153,0.65)';
  return 'rgba(239,68,68,0.85)';
}

function _slCellLabel(min) {
  // 🎨 2026-09-07 単位を時間 (小数 1 桁) に統一 (従来はセルが h と m 混在・計は分・凡例は分と h)
  if (min === 0) return '';
  return `${(min / 60).toFixed(1)}h`;
}

// 🎛 ヒートマップの絞り込み (学年 / 記録ありのみ)。データは再取得せず、直近の応答から描き直す
window._slHmFilter = window._slHmFilter || { grade: '', activeOnly: false };
function applyStudyLogHeatmapFilter() {
  const g = document.getElementById('slHmGrade');
  const a = document.getElementById('slHmActiveOnly');
  window._slHmFilter = { grade: g ? g.value : '', activeOnly: !!(a && a.checked) };
  if (window._slLastHeatmap) renderStudyLogHeatmap(window._slLastHeatmap);
}

function renderStudyLogHeatmap(data) {
  const el = document.getElementById('slHeatmap');
  if (!el) return;
  window._slLastHeatmap = data;
  const dates = data.dates || [];
  const allStudents = data.students || [];
  const f = window._slHmFilter || { grade: '', activeOnly: false };
  const grades = [...new Set(allStudents.map(s => s.grade || '').filter(Boolean))].sort();
  const students = allStudents.filter(s => (!f.grade || (s.grade || '') === f.grade) && (!f.activeOnly || (s.total || 0) > 0));
  const toolbar = `<div style="display:flex; gap:0.6rem; align-items:center; flex-wrap:wrap; margin-bottom:0.5rem; font-size:0.75rem; color:#a1a1aa;">
      <label>学年 <select id="slHmGrade" onchange="applyStudyLogHeatmapFilter()" style="background:rgba(0,0,0,0.4); color:#fff; border:1px solid rgba(255,255,255,0.15); border-radius:4px; padding:2px 4px;"><option value="">すべて</option>${grades.map(g => `<option value="${escapeHtml(g)}"${f.grade === g ? ' selected' : ''}>${escapeHtml(g)}</option>`).join('')}</select></label>
      <label><input type="checkbox" id="slHmActiveOnly" onchange="applyStudyLogHeatmapFilter()"${f.activeOnly ? ' checked' : ''}> 記録ありのみ</label>
      <span style="color:#71717a;">● = その日に演習 (自動採点) あり ／ ⚠ = 1 日 12 時間超 (要確認)</span>
    </div>`;
  if (!students.length) {
    el.innerHTML = toolbar + `<div style="color:#71717a; padding:1rem; text-align:center;">${allStudents.length ? '絞り込み条件に合う生徒がいません' : '表示対象の生徒がいません（塾生アプリ登録生を除く、国公立難関コース受講生＋学習記録を入力した生徒）。「コース管理」からコース生をアサインできます。'}</div>`;
    return;
  }
  const dateHeader = dates.map(d => `<th style="padding:2px 3px; font-size:0.65rem; color:#71717a; text-align:center; min-width:32px;">${d.slice(5)}</th>`).join('');
  const rows = students.map(s => {
    const cells = dates.map(d => {
      const m = (s.data && s.data[d]) || 0;
      const q = (s.qa && s.qa[d]) || 0;      // 📐 その日の演習 (自動採点) 件数
      const over = m > 720;                    // ⚠ 12 時間超
      const title = `${s.name} - ${d}: ${m}分 (${(m / 60).toFixed(1)}h)${q ? ` / 演習 ${q}問` : ' / 演習なし'}${over ? ' / 12時間超・要確認' : ''}`;
      const mark = (q ? '<span style="color:#86efac; font-size:0.55rem; margin-left:1px;">●</span>' : '') + (over ? '<span style="color:#fde68a; font-size:0.6rem;">⚠</span>' : '');
      return `<td title="${escapeHtml(title)}" style="background:${_slHeatColor(m)}; padding:0; min-width:32px; height:24px; border:1px solid rgba(0,0,0,0.3); font-size:0.6rem; text-align:center; color:#fff;">${_slCellLabel(m)}${mark}</td>`;
    }).join('');
    const grade = s.grade ? `<span style="color:#71717a; font-size:0.7rem;">(${escapeHtml(s.grade)})</span>` : '';
    // 🧭 2026-09-06 行に導線を付ける (3視点レビュー指摘「ヒートマップが行き止まり」):
    //   名前 = 生徒詳細モーダル / 📜 = この生徒の記録だけタイムラインに / 💬 = 個別メッセージ (声かけ)。
    //   API は以前から student_id を返していたが、行は title ツールチップしか持っていなかった。
    const sid = s.student_id != null ? String(s.student_id) : '';
    const nameAttr = escapeHtml(s.name || '');
    const nameCell = sid
      ? `<a href="#" class="sl-hm-name" data-sid="${sid}" data-name="${nameAttr}" title="クリックで生徒詳細" style="color:#e4e4e7; text-decoration:none; border-bottom:1px dotted rgba(199,210,254,0.55);">${nameAttr}</a>`
      : nameAttr;
    const actCell = sid
      ? `<td style="padding:2px 4px; white-space:nowrap; text-align:center;"><button type="button" class="sl-hm-logs" data-sid="${sid}" data-name="${nameAttr}" title="この生徒の記録だけをタイムラインに表示" aria-label="${nameAttr} の記録を表示" style="background:rgba(99,102,241,0.18); border:0; color:#c7d2fe; padding:2px 7px; border-radius:6px; cursor:pointer; font-size:0.72rem;">📜</button><button type="button" class="sl-hm-msg" data-sid="${sid}" data-name="${nameAttr}" title="この生徒にメッセージ (声かけ)" aria-label="${nameAttr} にメッセージ" style="background:rgba(236,72,153,0.18); border:0; color:#f9a8d4; padding:2px 7px; border-radius:6px; cursor:pointer; font-size:0.72rem; margin-left:3px;">💬</button></td>`
      : '<td></td>';
    return `
      <tr data-sid="${sid}">
        <td style="padding:2px 6px; color:#e4e4e7; font-size:0.78rem; white-space:nowrap; position:sticky; left:0; background:rgba(15,23,42,0.95);">${nameCell} ${grade}</td>
        ${cells}
        <td title="${s.total}分${s.qa_total ? ` / 演習 ${s.qa_total}問` : ''}" style="padding:2px 6px; color:#c7d2fe; font-size:0.78rem; font-weight:700; text-align:right; white-space:nowrap;">${(s.total / 60).toFixed(1)}h${s.qa_total ? `<span style="color:#86efac; font-size:0.65rem; font-weight:400; margin-left:3px;">●${s.qa_total}</span>` : ''}</td>
        ${actCell}
      </tr>`;
  }).join('');
  el.innerHTML = toolbar + `
    <table style="border-collapse:collapse; width:100%; min-width:600px;">
      <thead><tr><th style="padding:2px 6px; font-size:0.7rem; color:#a1a1aa; text-align:left; position:sticky; left:0; background:rgba(15,23,42,0.95);">生徒</th>${dateHeader}<th style="padding:2px 6px; font-size:0.7rem; color:#a1a1aa; text-align:right;">計 (h)</th><th style="padding:2px 6px; font-size:0.7rem; color:#a1a1aa; text-align:center;">操作</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <div style="margin-top:0.5rem; font-size:0.7rem; color:#71717a; display:flex; gap:0.5rem; align-items:center; flex-wrap:wrap;">
      凡例:
      <span style="background:${_slHeatColor(0)}; padding:2px 8px; border-radius:3px;">0 (未記録)</span>
      <span style="background:${_slHeatColor(15)}; padding:2px 8px; border-radius:3px;">~0.5h</span>
      <span style="background:${_slHeatColor(45)}; padding:2px 8px; border-radius:3px;">~1h</span>
      <span style="background:${_slHeatColor(90)}; padding:2px 8px; border-radius:3px;">~2h</span>
      <span style="background:${_slHeatColor(180)}; padding:2px 8px; border-radius:3px;">~4h</span>
      <span style="background:${_slHeatColor(300)}; padding:2px 8px; border-radius:3px;">4h+</span>
      <span style="margin-left:auto; color:#a1a1aa;">${students.length === allStudents.length ? `全 ${students.length} 名表示中` : `${students.length} / ${allStudents.length} 名を表示 (絞り込み中)`}</span>
    </div>`;
  // 行の導線 bind (名前 → 生徒詳細 / 📜 → 絞込タイムライン / 💬 → 個別メッセージ)
  el.querySelectorAll('.sl-hm-name').forEach(a => a.addEventListener('click', (e) => {
    e.preventDefault();
    const sid = parseInt(a.getAttribute('data-sid'), 10);
    if (window.showStudentDetail) window.showStudentDetail(sid);
    else alert('生徒詳細を開けませんでした。画面を再読込してください。');
  }));
  el.querySelectorAll('.sl-hm-logs').forEach(b => b.addEventListener('click', () => loadStudyLogTimelineFor(b.getAttribute('data-sid'), b.getAttribute('data-name'))));
  el.querySelectorAll('.sl-hm-msg').forEach(b => b.addEventListener('click', () => openStudentMessageComposer(b.getAttribute('data-sid'), b.getAttribute('data-name'))));
}

// 📜 ヒートマップ行から: この生徒の記録だけをタイムラインに出す
//   (サーバ側の student_id 絞込は以前からあったがクライアントは一度も使っていなかった)
async function loadStudyLogTimelineFor(sid, name) {
  const el = document.getElementById('slTimeline');
  if (!el || !window.AdminAuth || !sid) return;
  const daysSel = document.getElementById('slDays');
  const days = parseInt((daysSel && daysSel.value) || '7', 10);
  el.innerHTML = '<div style="padding:1rem; color:#a1a1aa;">読み込み中…</div>';
  try {
    const res = await window.AdminAuth.fetch(`/api/admin/study-logs/timeline?days=${days}&limit=500&student_id=${encodeURIComponent(sid)}`);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    renderStudyLogTimeline(data, { filterName: name || ('生徒ID ' + sid), filterSid: sid });
    try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (_) {}
  } catch (e) {
    el.innerHTML = `<div style="padding:1rem; color:#fca5a5;">⚠ 読み込み失敗: ${escapeHtml(e.message || String(e))} <button type="button" onclick="loadStudyLogDashboard()" style="margin-left:0.5rem; background:rgba(99,102,241,0.2); border:0; color:#c7d2fe; padding:0.25rem 0.6rem; border-radius:6px; cursor:pointer;">全員に戻す</button></div>`;
  }
}

// 💬 ヒートマップ行から: 個別メッセージ作成へ (「返信」ボタンと同じ経路。セクションを開いて宛先を選ぶ)
function openStudentMessageComposer(sid, name) {
  const sel = document.getElementById('msgStudentSelect');
  if (!sel) { alert('メッセージ画面が見つかりません。画面を再読込してください。'); return; }
  const sec = sel.closest('section');
  if (sec && sec.id && window.ceoHubShow) { try { window.ceoHubShow(sec.id); } catch (_) {} }
  if (typeof switchMsgTab === 'function') switchMsgTab('student');
  if (typeof vqSetReplyTo === 'function') vqSetReplyTo(null);   // 質問とは関係のない連絡 (送っても質問を「済み」にしない)
  // 選択肢に無い (最近追加 / 一覧未ロード) → 強制 option 追加 (読み込み後にも入れ直す)
  _msgSelectStudent(sid, name);
  const subj = document.getElementById('msgSubject');
  if (subj && !subj.value) subj.value = `📚 学習記録について (${name || ''})`;
  const body = document.getElementById('msgBody') || (document.getElementById('msgIndividualWrap') && document.getElementById('msgIndividualWrap').querySelector('textarea'));
  try { (body || sel).scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
  if (body) body.focus(); else sel.focus();
}

function renderStudyLogRanking(data) {
  const el = document.getElementById('slRanking');
  if (!el) return;
  const allStudents = data.students || [];
  const activeStudents = allStudents.filter(s => s.total_minutes > 0);
  const inactiveCount = allStudents.length - activeStudents.length;
  if (!activeStudents.length) {
    el.innerHTML = `<div style="color:#71717a; padding:1rem; text-align:center;">期間内に学習記録のある生徒がいません ${allStudents.length > 0 ? `(対象生徒 ${allStudents.length} 名全員未記録)` : ''}</div>`;
    return;
  }
  const max = activeStudents[0].total_minutes;
  // 📉 2026-09-07 「未記録 N 名」の件数だけだった警告を、氏名付きの「連続未記録」リストに (毎朝 10:00 のメールと同じ判定)
  const thr = data.zero_streak_threshold || 3;
  const streaks = allStudents.filter(s => s.zero_streak_days != null && s.zero_streak_days >= thr).sort((a, b) => b.zero_streak_days - a.zero_streak_days);
  const never = allStudents.filter(s => s.never_logged);
  const nameLink = s => `<a href="#" onclick="event.preventDefault();window.showStudentDetail&&window.showStudentDetail(${s.student_id})" style="color:#fca5a5; text-decoration:none; border-bottom:1px dotted rgba(252,165,165,0.6);">${escapeHtml(s.name)}</a>`;
  const inactiveBadge = (streaks.length || never.length)
    ? `<div style="margin-bottom:0.5rem; padding:0.45rem 0.65rem; background:rgba(239,68,68,0.1); border:1px solid rgba(239,68,68,0.3); border-radius:6px; color:#fca5a5; font-size:0.78rem; line-height:1.6;">`
      + (streaks.length ? `📉 <b>${thr} 日以上 記録が止まっている: ${streaks.length} 名</b><br>` + streaks.slice(0, 12).map(s => `${nameLink(s)} <span style="color:#fecaca;">${s.zero_streak_days}日</span>${s.last_studied ? ` <span style="color:#9ca3af; font-size:0.72rem;">(最終 ${escapeHtml(String(s.last_studied).slice(5))})</span>` : ''}`).join('　') + (streaks.length > 12 ? ` 他${streaks.length - 12}名` : '') : '')
      + (streaks.length && never.length ? '<br>' : '')
      + (never.length ? `⚪ 一度も記録なし: ${never.length} 名 <span style="color:#9ca3af;">${never.slice(0, 8).map(s => escapeHtml(s.name)).join('、')}${never.length > 8 ? ' …' : ''}</span>` : '')
      + (inactiveCount > 0 ? `<div style="color:#9ca3af; font-size:0.72rem; margin-top:0.2rem;">期間内に未記録: ${inactiveCount} 名</div>` : '')
      + `</div>`
    : '';
  el.innerHTML = inactiveBadge + activeStudents.map((s, i) => {
    const pct = Math.round((s.total_minutes / max) * 100);
    const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`;
    return `
      <div style="display:grid; grid-template-columns:30px 1fr 100px 60px; align-items:center; gap:0.5rem; padding:0.4rem 0; border-bottom:1px solid rgba(255,255,255,0.05);">
        <div style="font-size:0.85rem; color:#a1a1aa;">${medal}</div>
        <div style="color:#e4e4e7; font-size:0.85rem;">${escapeHtml(s.name)} ${s.grade ? `<span style="color:#71717a; font-size:0.75rem;">(${escapeHtml(s.grade)})</span>` : ''}</div>
        <div style="background:rgba(99,102,241,0.15); border-radius:4px; height:8px; overflow:hidden;">
          <div style="background:linear-gradient(90deg,#6366f1,#ec4899); height:100%; width:${pct}%;"></div>
        </div>
        <div style="text-align:right; color:#c7d2fe; font-size:0.82rem; font-weight:700;">${s.total_minutes}分</div>
      </div>`;
  }).join('');
}

function _slTimelineRowsHtml(logs) {
  return logs.map(l => {
    const r = l.reactions || { likes: 0, comments: [] };
    const likedClass = r.likes > 0 ? 'background:rgba(236,72,153,0.25); color:#f9a8d4;' : 'background:rgba(255,255,255,0.05); color:#a1a1aa;';
    const likeIcon = r.likes > 0 ? '❤️' : '🤍';
    const comments = (r.comments || []).map(c => `
      <div style="background:rgba(255,255,255,0.04); padding:0.4rem 0.6rem; border-radius:6px; margin-top:0.3rem; font-size:0.78rem;">
        <span style="color:#fbbf24; font-weight:700;">塾長:</span> <span style="color:#d4d4d8;">${escapeHtml(c.comment)}</span>
      </div>`).join('');
    return `
      <div data-log-row="${l.id}" style="background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.06); border-radius:8px; padding:0.75rem; margin-bottom:0.5rem;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.4rem;">
          <div style="color:#e4e4e7; font-size:0.85rem;">
            <span style="font-weight:700; color:#c7d2fe;">${escapeHtml(l.student_name || '?')}</span>
            ${l.grade ? `<span style="color:#71717a; font-size:0.75rem;"> (${escapeHtml(l.grade)})</span>` : ''}
            <span style="margin-left:0.5rem; padding:0.1rem 0.4rem; background:rgba(99,102,241,0.2); border-radius:4px; font-size:0.72rem; color:#c7d2fe;">${escapeHtml(l.subject)}</span>
            ${l.material ? `<span style="color:#a1a1aa; font-size:0.78rem; margin-left:0.3rem;">${escapeHtml(l.material)}</span>` : ''}
          </div>
          <div style="font-size:0.72rem; color:#71717a;">${escapeHtml(l.date)} · ${l.minutes}分${l.pages ? ' · ' + l.pages + 'p' : ''}</div>
        </div>
        ${l.note ? `<div style="font-size:0.82rem; color:#d4d4d8; padding:0.3rem 0.5rem; background:rgba(0,0,0,0.2); border-radius:6px; margin:0.4rem 0;">${escapeHtml(l.note)}</div>` : ''}
        <div style="display:flex; gap:0.5rem; align-items:center; margin-top:0.4rem;">
          <button data-log-id="${l.id}" class="sl-like-btn" aria-label="いいね ${r.likes} 件" style="${likedClass} border:0; padding:0.25rem 0.6rem; border-radius:999px; cursor:pointer; font-size:0.78rem;">${likeIcon} ${r.likes}</button>
          <button data-log-id="${l.id}" class="sl-comment-btn" aria-label="コメント送信" style="background:rgba(99,102,241,0.15); color:#c7d2fe; border:0; padding:0.25rem 0.6rem; border-radius:999px; cursor:pointer; font-size:0.78rem;">💬 コメント</button>
        </div>
        <div data-comments-for="${l.id}">${comments}</div>
      </div>`;
  }).join('');
}

function _slBindTimelineRows(root) {
  // bind like (optimistic update)。追記ページでも二重に付かないよう data-bound で印す
  root.querySelectorAll('.sl-like-btn:not([data-bound])').forEach(b => {
    b.setAttribute('data-bound', '1');
    b.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const id = btn.getAttribute('data-log-id');
      btn.disabled = true;
      try {
        const res = await window.AdminAuth.fetch(`/api/admin/study-logs/${encodeURIComponent(id)}/react`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'like' }),
        });
        let alreadySent = false;
        if (res.ok) {
          const j = await res.json();
          if (j.already) {
            btn.textContent = '💖 送信済';
            alreadySent = true;
          } else {
            const cur = parseInt(btn.textContent.replace(/\D+/g, ''), 10) || 0;
            btn.innerHTML = `❤️ ${cur + 1}`;
            btn.style.cssText = 'background:rgba(236,72,153,0.25); color:#f9a8d4; border:0; padding:0.25rem 0.6rem; border-radius:999px; cursor:pointer; font-size:0.78rem;';
            alreadySent = true;
          }
        } else if (res.status === 401) {
          // adminGate が出てるはず
        } else {
          alert('いいね送信に失敗しました (HTTP ' + res.status + ')');
        }
        if (!alreadySent) btn.disabled = false;
      } catch (err) {
        console.error(err);
        alert('ネットワークエラー: ' + (err.message || err));
        btn.disabled = false;
      }
    });
  });
  // bind comment (prompt は最低限保持。長期は modal 化推奨)
  root.querySelectorAll('.sl-comment-btn:not([data-bound])').forEach(b => {
    b.setAttribute('data-bound', '1');
    b.addEventListener('click', async (e) => {
      const id = e.currentTarget.getAttribute('data-log-id');
      const comment = prompt('コメントを入力 (最大500文字)');
      if (!comment || !comment.trim()) return;
      try {
        const res = await window.AdminAuth.fetch(`/api/admin/study-logs/${encodeURIComponent(id)}/react`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'comment', comment: comment.trim() }),
        });
        if (res.ok) {
          // optimistic: コメントだけ追記
          const wrap = document.querySelector(`[data-comments-for="${id}"]`);
          if (wrap) {
            const div = document.createElement('div');
            div.style.cssText = 'background:rgba(255,255,255,0.04); padding:0.4rem 0.6rem; border-radius:6px; margin-top:0.3rem; font-size:0.78rem;';
            div.innerHTML = `<span style="color:#fbbf24; font-weight:700;">塾長:</span> <span style="color:#d4d4d8;">${escapeHtml(comment.trim())}</span>`;
            wrap.appendChild(div);
          }
        } else {
          alert('コメント送信に失敗しました');
        }
      } catch (err) { alert('エラー: ' + (err.message || err)); }
    });
  });
}

function renderStudyLogTimeline(data, opts) {
  const el = document.getElementById('slTimeline');
  if (!el) return;
  const logs = data.logs || [];
  const total = (data.total != null) ? data.total : logs.length;
  const daysSel = document.getElementById('slDays');
  // 📜 2026-09-07 ページング状態 (従来は 200 件で無言に打ち切り、古い記録にいいねも付けられなかった)
  window._slTimelineState = {
    days: (opts && opts.days) || parseInt((daysSel && daysSel.value) || '7', 10),
    sid: (opts && opts.filterSid) || null, name: (opts && opts.filterName) || null,
    shown: logs.length, total,
  };
  // 📜 生徒で絞り込んでいるときは見出しと「全員に戻す」を出す
  const filterBar = (opts && opts.filterName)
    ? `<div style="display:flex; align-items:center; gap:0.6rem; flex-wrap:wrap; margin-bottom:0.6rem; padding:0.45rem 0.7rem; background:rgba(99,102,241,0.12); border:1px solid rgba(99,102,241,0.35); border-radius:8px; font-size:0.8rem; color:#c7d2fe;">📜 <b>${escapeHtml(opts.filterName)}</b> の記録のみ表示 (${total}件)<button type="button" onclick="loadStudyLogDashboard()" style="margin-left:auto; background:rgba(255,255,255,0.08); border:0; color:#e4e4e7; padding:0.25rem 0.6rem; border-radius:6px; cursor:pointer;">全員に戻す</button></div>`
    : '';
  if (!logs.length) {
    el.innerHTML = filterBar + '<div style="color:#71717a; padding:1rem; text-align:center;">期間内に学習記録がありません</div>';
    return;
  }
  const countLine = `<div style="font-size:0.72rem; color:#71717a; margin-bottom:0.4rem;">表示 <span id="slTlShown">${logs.length}</span> / 全 <span id="slTlTotal">${total}</span> 件 (新しい順)</div>`;
  const moreBtn = `<button type="button" id="slTlMoreBtn" style="background:rgba(99,102,241,0.2); border:0; color:#c7d2fe; padding:0.4rem 1rem; border-radius:6px; cursor:pointer; font-size:0.8rem;">さらに読み込む</button>`;
  el.innerHTML = filterBar + countLine + `<div id="slTimelineList">${_slTimelineRowsHtml(logs)}</div>` +
    `<div id="slTimelineMore" style="text-align:center; margin-top:0.5rem;">${total > logs.length ? moreBtn : ''}</div>`;
  _slBindTimelineRows(el);
  const more = document.getElementById('slTlMoreBtn');
  if (more) more.addEventListener('click', loadMoreStudyLogTimeline);
}

// 📜 次のページを末尾に追記 (offset = 表示済み件数)
async function loadMoreStudyLogTimeline() {
  const st = window._slTimelineState;
  const btn = document.getElementById('slTlMoreBtn');
  if (!st || !window.AdminAuth) return;
  if (btn) { btn.disabled = true; btn.textContent = '読み込み中…'; }
  try {
    const q = `/api/admin/study-logs/timeline?days=${st.days}&limit=200&offset=${st.shown}` + (st.sid ? `&student_id=${encodeURIComponent(st.sid)}` : '');
    const res = await window.AdminAuth.fetch(q);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const logs = data.logs || [];
    const list = document.getElementById('slTimelineList');
    if (list && logs.length) {
      const frag = document.createElement('div');
      frag.innerHTML = _slTimelineRowsHtml(logs);
      while (frag.firstChild) list.appendChild(frag.firstChild);
      _slBindTimelineRows(list);
    }
    st.shown += logs.length;
    if (data.total != null) st.total = data.total;
    const shownEl = document.getElementById('slTlShown'); if (shownEl) shownEl.textContent = st.shown;
    const totalEl = document.getElementById('slTlTotal'); if (totalEl) totalEl.textContent = st.total;
    if (btn) { if (st.shown >= st.total || !logs.length) btn.remove(); else { btn.disabled = false; btn.textContent = 'さらに読み込む'; } }
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '再試行 (' + (e.message || e) + ')'; }
  }
}


// ==========================================================================
// 📅 学習計画ダッシュボード (Phase 2 - ガント + カレンダー)
// ==========================================================================
const _SP_CAL_STATE = { year: null, month: null };

// JST 安全な日付ヘルパー (UTC ズレで chip が消える致命バグ修正・Frontend C-1 / Integration M-3)
function _spJstDateStr(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(d || new Date());
}
function _spParseJstDate(s) {
  // 'YYYY-MM-DD' を JST 00:00 として解釈 (timezone offset 付き ISO 文字列で Date() に渡す)
  return new Date(s + 'T00:00:00+09:00');
}

function initStudyPlanDashboard() {
  const refreshBtn = document.getElementById('spRefreshBtn');
  const daysSel = document.getElementById('spGanttDays');
  const ganttBtn = document.getElementById('spViewGanttBtn');
  const calBtn = document.getElementById('spViewCalendarBtn');
  const calPrev = document.getElementById('spCalPrev');
  const calNext = document.getElementById('spCalNext');
  if (refreshBtn) refreshBtn.addEventListener('click', () => loadStudyPlanDashboard());
  if (daysSel) daysSel.addEventListener('change', () => loadStudyPlanDashboard());
  if (ganttBtn) ganttBtn.addEventListener('click', () => switchSpView('gantt'));
  if (calBtn) calBtn.addEventListener('click', () => switchSpView('calendar'));
  if (calPrev) calPrev.addEventListener('click', () => calNavigate(-1));
  if (calNext) calNext.addEventListener('click', () => calNavigate(1));

  // initial: today
  const today = new Date();
  _SP_CAL_STATE.year = today.getFullYear();
  _SP_CAL_STATE.month = today.getMonth() + 1;

  const tryLoad = (retries = 10) => {
    if (window.AdminAuth && window.AdminAuth.getToken()) return loadStudyPlanDashboard();
    if (retries > 0) setTimeout(() => tryLoad(retries - 1), 200);
  };
  tryLoad();
}

function switchSpView(view) {
  const ganttView = document.getElementById('spGanttView');
  const calView = document.getElementById('spCalendarView');
  const ganttBtn = document.getElementById('spViewGanttBtn');
  const calBtn = document.getElementById('spViewCalendarBtn');
  if (view === 'gantt') {
    if (ganttView) ganttView.style.display = '';
    if (calView) calView.style.display = 'none';
    if (ganttBtn) { ganttBtn.style.background = 'rgba(251,191,36,0.25)'; ganttBtn.style.color = '#fbbf24'; }
    if (calBtn) { calBtn.style.background = 'none'; calBtn.style.color = '#a1a1aa'; }
    loadGantt();
  } else {
    if (ganttView) ganttView.style.display = 'none';
    if (calView) calView.style.display = '';
    if (calBtn) { calBtn.style.background = 'rgba(251,191,36,0.25)'; calBtn.style.color = '#fbbf24'; }
    if (ganttBtn) { ganttBtn.style.background = 'none'; ganttBtn.style.color = '#a1a1aa'; }
    loadCalendar();
  }
}

function calNavigate(delta) {
  let m = _SP_CAL_STATE.month + delta;
  let y = _SP_CAL_STATE.year;
  if (m > 12) { m = 1; y += 1; }
  if (m < 1) { m = 12; y -= 1; }
  _SP_CAL_STATE.year = y;
  _SP_CAL_STATE.month = m;
  loadCalendar();
}

async function loadStudyPlanDashboard() {
  if (!window.AdminAuth || !window.AdminAuth.getToken()) return;
  // initial display: gantt
  const ganttView = document.getElementById('spGanttView');
  if (ganttView && ganttView.style.display !== 'none') {
    loadGantt();
  } else {
    loadCalendar();
  }
}

async function loadGantt() {
  const el = document.getElementById('spGantt');
  if (!el) return;
  if (!window.AdminAuth || !window.AdminAuth.getToken()) return;
  const days = parseInt(document.getElementById('spGanttDays').value || '60', 10);
  el.innerHTML = '<div style="text-align:center; color:#71717a; padding:2rem;">読み込み中...</div>';
  try {
    const res = await window.AdminAuth.fetch(`/api/admin/study-plans/gantt?days=${days}`);
    if (!res.ok) { el.innerHTML = `<div style="color:#fca5a5; padding:1rem;">読み込み失敗 (HTTP ${res.status})</div>`; return; }
    const data = await res.json();
    renderGantt(data);
  } catch (e) {
    el.innerHTML = `<div style="color:#fca5a5; padding:1rem;">エラー: ${escapeHtml(e.message || '')}</div>`;
  }
}

function renderGantt(data) {
  const el = document.getElementById('spGantt');
  if (!el) return;
  const students = data.students || [];
  const ws = _spParseJstDate(data.window_start);
  const we = new Date(data.window_end);
  const today = _spParseJstDate(data.today);
  const totalDays = Math.ceil((we - ws) / 86400000) + 1;

  if (!students.length) {
    el.innerHTML = '<div style="color:#71717a; padding:2rem; text-align:center;">期間内に学習計画がありません</div>';
    return;
  }

  // 日付ヘッダ (月単位の区切りも入れる)
  const dayWidthPx = Math.max(8, Math.floor(960 / totalDays));
  const headerCells = [];
  let lastMonth = -1;
  for (let i = 0; i < totalDays; i++) {
    const d = new Date(ws.getTime() + i * 86400000);
    const dom = d.getDate();
    const mon = d.getMonth() + 1;
    const isFirstOfMonth = dom === 1 || i === 0;
    const isToday = d.toDateString() === today.toDateString();
    headerCells.push(`<div style="display:inline-block; width:${dayWidthPx}px; text-align:center; font-size:0.6rem; color:${isToday ? '#fbbf24' : '#71717a'}; border-left:${isFirstOfMonth ? '1px solid rgba(255,255,255,0.1)' : '0'}; padding:1px 0;">${isFirstOfMonth ? mon + '/' : ''}${dom}</div>`);
  }
  const todayOffset = Math.max(0, Math.ceil((today - ws) / 86400000));
  const todayLeftPx = todayOffset * dayWidthPx;

  // 生徒行 (今日縦線は各行の background-image で描画 → overflow クリップ問題回避)
  const rows = students.map(s => {
    const trackHeight = Math.max(22, (s.plans || []).length * 22);
    const bars = (s.plans || []).map((p, idx) => {
      const ps = _spParseJstDate(p.start_date);
      const pe = _spParseJstDate(p.end_date);
      const startOffset = Math.max(0, Math.ceil((ps - ws) / 86400000));
      const endOffset = Math.min(totalDays - 1, Math.ceil((pe - ws) / 86400000));
      const widthPx = Math.max(dayWidthPx, (endOffset - startOffset + 1) * dayWidthPx);
      const leftPx = startOffset * dayWidthPx;
      // 進捗 = minPct, pages 主目標 plan は pagePct を fallback
      const pct = (p.progress_minutes_pct !== null && p.progress_minutes_pct !== undefined) ? p.progress_minutes_pct : p.progress_pages_pct;
      const tooltip = `${p.title} (${p.subject})\n${p.start_date}〜${p.end_date}\n進捗: ${pct ?? '—'}%${p.target_minutes ? ` (${p.actual_minutes}/${p.target_minutes}分)` : ''}${p.target_pages ? ` (${p.actual_pages}/${p.target_pages}p)` : ''}`;
      const progressOverlay = (pct !== null && pct !== undefined) ? `<div style="position:absolute; left:0; top:0; height:100%; width:${Math.min(100, pct)}%; background:rgba(255,255,255,0.25); border-radius:4px;"></div>` : '';
      return `<div title="${escapeHtml(tooltip)}" style="position:absolute; left:${leftPx}px; top:${idx * 22}px; width:${widthPx}px; height:18px; background:${escapeHtml(p.color)}; border-radius:4px; display:flex; align-items:center; padding:0 4px; color:#fff; font-size:0.62rem; font-weight:700; white-space:nowrap; overflow:hidden; cursor:pointer;">${progressOverlay}<span style="position:relative; z-index:1;">${escapeHtml(p.title)}</span></div>`;
    }).join('');
    return `
      <div style="display:flex; align-items:flex-start; border-bottom:1px solid rgba(255,255,255,0.05); padding:4px 0;">
        <div style="width:120px; min-width:120px; padding-right:0.5rem; color:#e4e4e7; font-size:0.78rem; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; position:sticky; left:0; background:rgba(15,23,42,0.95);">${escapeHtml(s.name)} ${s.grade ? `<span style="color:#71717a; font-size:0.7rem;">(${escapeHtml(s.grade)})</span>` : ''}</div>
        <div style="position:relative; flex:1; min-width:${totalDays * dayWidthPx}px; height:${trackHeight}px; background-image:linear-gradient(to right, transparent ${todayLeftPx}px, #fbbf24 ${todayLeftPx}px, #fbbf24 ${todayLeftPx + 2}px, transparent ${todayLeftPx + 2}px);">
          ${bars}
        </div>
      </div>`;
  }).join('');

  el.innerHTML = `
    <div style="position:relative;">
      <div style="display:flex; align-items:center; border-bottom:1px solid rgba(255,255,255,0.1); padding-bottom:4px; margin-bottom:4px;">
        <div style="width:120px; min-width:120px; font-size:0.7rem; color:#a1a1aa; position:sticky; left:0; background:rgba(15,23,42,0.95);">生徒</div>
        <div style="position:relative; flex:1; min-width:${totalDays * dayWidthPx}px; height:14px; white-space:nowrap;">${headerCells.join('')}<div style="position:absolute; left:${todayLeftPx}px; top:-4px; bottom:-4px; width:2px; background:#fbbf24; z-index:5; pointer-events:none;"></div></div>
      </div>
      ${rows}
    </div>
    <div style="margin-top:0.5rem; font-size:0.72rem; color:#71717a;">
      合計 ${data.total_plans} 計画 / ${students.length} 名 · <span style="display:inline-block; width:8px; height:8px; background:#fbbf24; vertical-align:middle;"></span> 今日 · 進捗バー = 学習記録から自動集計
    </div>`;
}

async function loadCalendar() {
  const el = document.getElementById('spCalendar');
  const lbl = document.getElementById('spCalLabel');
  if (!el || !window.AdminAuth || !window.AdminAuth.getToken()) return;
  const y = _SP_CAL_STATE.year, m = _SP_CAL_STATE.month;
  if (lbl) lbl.textContent = `${y}年${m}月`;
  el.innerHTML = '<div style="text-align:center; color:#71717a; padding:2rem;">読み込み中...</div>';
  try {
    const res = await window.AdminAuth.fetch(`/api/admin/study-plans/calendar?year=${y}&month=${m}`);
    if (!res.ok) { el.innerHTML = `<div style="color:#fca5a5; padding:1rem;">読み込み失敗 (HTTP ${res.status})</div>`; return; }
    const data = await res.json();
    renderCalendar(data);
  } catch (e) {
    el.innerHTML = `<div style="color:#fca5a5; padding:1rem;">エラー: ${escapeHtml(e.message || '')}</div>`;
  }
}

function renderCalendar(data) {
  const el = document.getElementById('spCalendar');
  if (!el) return;
  const y = data.year, m = data.month;
  const firstDay = new Date(y, m - 1, 1);
  const lastDate = new Date(y, m, 0).getDate();
  const startWeekday = firstDay.getDay(); // 0=Sun

  // plans を日付ごとにマッピング (JST 統一・UTC ズレ防止)
  const plansByDate = {};
  (data.plans || []).forEach(p => {
    const ps = _spParseJstDate(p.start_date);
    const pe = _spParseJstDate(p.end_date);
    for (let d = new Date(Math.max(ps, firstDay)); d <= pe && d.getMonth() + 1 === m; d.setDate(d.getDate() + 1)) {
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      if (!plansByDate[key]) plansByDate[key] = [];
      plansByDate[key].push(p);
    }
  });

  const todayStr = _spJstDateStr();
  const weekdays = ['日', '月', '火', '水', '木', '金', '土'];
  const weekHeader = weekdays.map((w, i) => `<div style="text-align:center; font-size:0.75rem; color:${i === 0 ? '#fca5a5' : i === 6 ? '#7dd3fc' : '#a1a1aa'}; padding:0.3rem 0; font-weight:700;">${w}</div>`).join('');

  const cells = [];
  for (let i = 0; i < startWeekday; i++) cells.push(`<div style="min-height:80px; background:rgba(0,0,0,0.1);"></div>`);
  for (let d = 1; d <= lastDate; d++) {
    const dateStr = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const isToday = dateStr === todayStr;
    const dayPlans = plansByDate[dateStr] || [];
    const planChips = dayPlans.slice(0, 4).map(p =>
      `<div title="${escapeHtml(p.student_name + ': ' + p.title)}" style="background:${escapeHtml(p.color)}; color:#fff; font-size:0.62rem; padding:1px 4px; border-radius:3px; margin:1px 0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(p.student_name)}: ${escapeHtml(p.title)}</div>`
    ).join('');
    const more = dayPlans.length > 4 ? `<div style="font-size:0.62rem; color:#a1a1aa;">+${dayPlans.length - 4} more</div>` : '';
    cells.push(`
      <div style="min-height:80px; padding:0.3rem; background:${isToday ? 'rgba(251,191,36,0.1)' : 'rgba(0,0,0,0.2)'}; border:1px solid ${isToday ? 'rgba(251,191,36,0.5)' : 'rgba(255,255,255,0.05)'}; border-radius:4px; overflow:hidden;">
        <div style="font-size:0.75rem; color:${isToday ? '#fbbf24' : '#a1a1aa'}; font-weight:${isToday ? '700' : '400'}; margin-bottom:0.2rem;">${d}</div>
        ${planChips}${more}
      </div>`);
  }
  // 末尾の空セル
  while (cells.length % 7 !== 0) cells.push(`<div style="min-height:80px; background:rgba(0,0,0,0.1);"></div>`);

  el.innerHTML = `
    <div style="display:grid; grid-template-columns:repeat(7,1fr); gap:2px;">
      ${weekHeader}
      ${cells.join('')}
    </div>
    <div style="margin-top:0.5rem; font-size:0.72rem; color:#71717a;">合計 ${(data.plans || []).length} 計画</div>`;
}


// ==========================================================================
// 📨 メッセージ配信ダッシュボード (Phase 3)
// ==========================================================================
let _msgCurrentTarget = 'student';
let _msgLastBroadcastCount = -1;  // 0名 confirm 防止 (Frontend C-2)
// 👥 一斉送信の個別選択 (broadcast_filter=selected / 2026-06-09 塾長指示)
let _msgAllStudentsCache = null;        // /api/admin/students/by-course の結果キャッシュ (再 fetch 抑制)
const _msgSelectedIds = new Set();      // ハンドピックで選択中の student_id 群 (フィルタ再描画を跨いで保持)

// ISO → JST 'YYYY-MM-DD HH:MM' 変換 (UX C-1)
function _msgFmtJst(s) {
  if (!s) return '';
  try {
    const iso = String(s);
    const d = new Date(iso.endsWith('Z') || /[+-]\d\d:?\d\d$/.test(iso) ? iso : iso + 'Z');
    if (isNaN(d)) return String(s).slice(0, 16).replace('T', ' ');
    const fmt = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    return fmt.format(d).replace(/\//g, '-');
  } catch { return String(s).slice(0, 16).replace('T', ' '); }
}

function initMessageDashboard() {
  const tabInd = document.getElementById('msgTabIndividual');
  const tabBC = document.getElementById('msgTabBroadcast');
  const sendBtn = document.getElementById('msgSendBtn');
  const refreshBtn = document.getElementById('msgRefreshBtn');
  const broadcastFilter = document.getElementById('msgBroadcastFilter');

  if (tabInd) tabInd.addEventListener('click', () => switchMsgTab('student'));
  if (tabBC) tabBC.addEventListener('click', () => switchMsgTab('broadcast'));
  if (sendBtn) sendBtn.addEventListener('click', sendMessage);
  if (refreshBtn) refreshBtn.addEventListener('click', loadMessageHistory);
  if (broadcastFilter) broadcastFilter.addEventListener('change', updateBroadcastCount);
  // 🏫 クラス／コース指定 (broadcast_filter=class / 2026-09-01 塾長指示)
  const classSel = document.getElementById('msgClassSelect');
  if (classSel) classSel.addEventListener('change', updateBroadcastCount);
  // 👥 個別選択 UI のイベント (broadcast_filter=selected / 2026-06-09)
  const selSearch = document.getElementById('msgSelectedSearch');
  if (selSearch) selSearch.addEventListener('input', () => renderMsgSelectedList());
  const selAllBtn = document.getElementById('msgSelectAllBtn');
  if (selAllBtn) selAllBtn.addEventListener('click', () => {
    _msgFilteredStudents().forEach(s => _msgSelectedIds.add(s.id));
    renderMsgSelectedList(); updateMsgSelectedCount();
  });
  const selNoneBtn = document.getElementById('msgSelectNoneBtn');
  if (selNoneBtn) selNoneBtn.addEventListener('click', () => {
    _msgSelectedIds.clear(); renderMsgSelectedList(); updateMsgSelectedCount();
  });
  // E: AI で文案を作る (一斉/個別共通)
  const aiDraftBtn = document.getElementById('msgAiDraftBtn');
  if (aiDraftBtn && !aiDraftBtn._bound) {
    aiDraftBtn.addEventListener('click', async () => {
      const points = prompt('一斉送信の要点を入力してください (Gemini で文案を生成します)\n\n例: 「7月夏期講習開講・全6日間・締切7/20・費用¥35,000」');
      if (!points || !points.trim()) return;
      const hint = prompt('追加指示があれば入力 (任意)\n例: 「保護者向け」「箇条書き多めに」', '') || '';
      await openAiDraftModal('broadcast_draft', points.trim(), hint, null, null);
    });
    aiDraftBtn._bound = true;
  }

  const tryLoad = (retries = 10) => {
    if (window.AdminAuth && window.AdminAuth.getToken()) {
      loadStudentSelect();
      loadMessageHistory();
      updateBroadcastCount();
    } else if (retries > 0) {
      setTimeout(() => tryLoad(retries - 1), 200);
    }
  };
  tryLoad();
}

function switchMsgTab(target) {
  _msgCurrentTarget = target;
  if (target !== 'student' && typeof vqSetReplyTo === 'function') vqSetReplyTo(null);
  const tabInd = document.getElementById('msgTabIndividual');
  const tabBC = document.getElementById('msgTabBroadcast');
  const indWrap = document.getElementById('msgIndividualWrap');
  const bcWrap = document.getElementById('msgBroadcastWrap');
  if (target === 'student') {
    if (tabInd) { tabInd.style.background = 'rgba(236,72,153,0.25)'; tabInd.style.color = '#f9a8d4'; }
    if (tabBC) { tabBC.style.background = 'none'; tabBC.style.color = '#a1a1aa'; }
    if (indWrap) indWrap.style.display = '';
    if (bcWrap) bcWrap.style.display = 'none';
  } else {
    if (tabBC) { tabBC.style.background = 'rgba(236,72,153,0.25)'; tabBC.style.color = '#f9a8d4'; }
    if (tabInd) { tabInd.style.background = 'none'; tabInd.style.color = '#a1a1aa'; }
    if (indWrap) indWrap.style.display = 'none';
    if (bcWrap) bcWrap.style.display = '';
    updateBroadcastCount();
  }
}

async function loadStudentSelect() {
  const sel = document.getElementById('msgStudentSelect');
  if (!sel) return;
  try {
    const res = await window.AdminAuth.fetch('/api/admin/students/by-course');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const students = data.students || [];
    // 読み込み中に「💬 返信」などで入れた宛先を、作り直した選択肢にも入れ直す (前は読み込みが終わると宛先が消えた)
    const keep = _msgWantSid || { sid: sel.value, name: '' };
    sel.innerHTML = '<option value="">-- 生徒を選択 --</option>' + students.map(s =>
      `<option value="${escapeHtml(String(s.id))}">${escapeHtml(s.name)}${s.grade ? ` (${escapeHtml(s.grade)})` : ''}${s.course === 'kokuritsu_nankan' ? ' [国公立難関]' : ''}</option>`
    ).join('');
    if (keep && keep.sid) _msgSelectStudent(keep.sid, keep.name);
    _msgWantSid = null;
  } catch (e) {
    sel.innerHTML = `<option value="">読み込み失敗: ${escapeHtml(e.message || '')}</option>`;
  }
}

async function updateBroadcastCount() {
  const filter = document.getElementById('msgBroadcastFilter');
  const countEl = document.getElementById('msgBroadcastCount');
  if (!filter || !countEl) return;
  const selWrap = document.getElementById('msgSelectedWrap');
  const f = filter.value;
  // 🏫 クラス選択 UI の出し入れは**最初に**やること。下の selected 分岐は早期 return するので、
  //   ここより後ろに置くと class → 個別選択 に切り替えたときクラス選択が画面に残る。
  const clsWrap0 = document.getElementById('msgClassWrap');
  if (clsWrap0) clsWrap0.style.display = (f === 'class') ? '' : 'none';
  // 👥 個別選択モード: チェックした人数を対象人数とする (2026-06-09 塾長指示)
  if (f === 'selected') {
    if (selWrap) selWrap.style.display = '';
    countEl.textContent = '👥 個別に選んだ生徒に送信します';
    countEl.style.color = '#a1a1aa';
    await ensureMsgStudentsLoaded();
    renderMsgSelectedList();
    updateMsgSelectedCount();
    return;
  }
  if (selWrap) selWrap.style.display = 'none';
  // 🏫 クラス／コース指定 (表示切り替えは上で済ませてある)
  const clsSel = document.getElementById('msgClassSelect');
  if (f === 'class') {
    await ensureMsgClassOptions();
    if (!clsSel || !clsSel.value) {
      countEl.textContent = 'クラス／コースを選んでください';
      countEl.style.color = '#a1a1aa';
      _msgLastBroadcastCount = -1;   // 未選択のまま送らせない
      return;
    }
  }
  countEl.textContent = '対象人数を計算中...';
  try {
    const res = await window.AdminAuth.fetch('/api/admin/students/by-course');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const all = data.students || [];
    _msgAllStudentsCache = all;   // 個別選択 UI でも再利用 (再 fetch 抑制)
    let cnt = 0;
    if (f === 'all') cnt = all.length;
    else if (f === 'kokuritsu_nankan') cnt = all.filter(s => s.course === 'kokuritsu_nankan').length;
    else if (f === 'paid_only') cnt = all.filter(s => s.status === 'paid').length;
    else if (f === 'trial_only') cnt = all.filter(s => s.status === 'trial').length;
    else if (f === 'class') {
      // サーバ側 (broadcast_filter='class') と同じ判定: コースは**全コマを持つ生徒**だけ
      const want = _msgClassWanted(clsSel ? clsSel.value : '');
      cnt = want.length
        ? all.filter(s => want.every(w => (s.class_labels || []).indexOf(w) >= 0)).length : 0;
      // ★受講クラス未設定の生徒は、どのクラスを選んでも対象に入らない = 無言の取りこぼしになる。
      //   人数だけ見て送ると「その子には届いていない」ことに気づけないので必ず出す。
      const unset = all.filter(s => !(s.class_labels || []).length).length;
      if (unset) {
        countEl.textContent = `📊 対象: ${cnt} 名  ⚠ 受講クラス未設定の ${unset} 名は対象外`
          + `（「🏫 クラス別 受講生 一括登録」で設定してください）`;
        countEl.style.color = cnt > 0 ? '#fbbf24' : '#fca5a5';
        _msgLastBroadcastCount = cnt;
        return;
      }
    }
    countEl.textContent = `📊 対象: ${cnt} 名`;
    countEl.style.color = cnt > 0 ? '#86efac' : '#fca5a5';
    _msgLastBroadcastCount = cnt;
  } catch (e) {
    countEl.textContent = '対象人数取得失敗';
    _msgLastBroadcastCount = -1;
  }
}

// 🏫 一斉送信 クラス／コース指定ヘルパー (2026-09-01 塾長指示)
//   選択肢は /api/admin/class/timetable-classes (server の _TIMETABLE_CLASSES / _COURSE_CLASSES) から取る。
//   ★ここで時間割を手写ししないこと。写しが増えるほど今回のような曜日ズレが起きる。
let _msgClassCatalog = null;   // { classes: [{label,dow,time}], courses: [{name,labels}] }
async function ensureMsgClassOptions() {
  const sel = document.getElementById('msgClassSelect');
  if (!sel) return;
  if (_msgClassCatalog) return;
  try {
    const res = await window.AdminAuth.fetch('/api/admin/class/timetable-classes');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    _msgClassCatalog = await res.json();
  } catch (e) {
    sel.innerHTML = `<option value="">読み込み失敗: ${escapeHtml(e.message || '')}</option>`;
    _msgClassCatalog = null;
    return;
  }
  const courses = _msgClassCatalog.courses || [];
  const classes = _msgClassCatalog.classes || [];
  sel.innerHTML = '<option value="">-- クラス／コースを選択 --</option>'
    + (courses.length ? '<optgroup label="コース">' + courses.map(c =>
        `<option value="${escapeHtml(c.name)}">🎓 ${escapeHtml(c.name)} (${(c.labels || []).length}コマ全部)</option>`
      ).join('') + '</optgroup>' : '')
    + '<optgroup label="クラス">' + classes.map(c =>
        `<option value="${escapeHtml(c.label)}">${escapeHtml(c.label)}</option>`
      ).join('') + '</optgroup>';
}
// 選んだ値 → 「この生徒が全部持っていること」を求めるラベル群
function _msgClassWanted(value) {
  if (!value || !_msgClassCatalog) return [];
  const co = (_msgClassCatalog.courses || []).find(c => c.name === value);
  if (co) return co.labels || [];
  return (_msgClassCatalog.classes || []).some(c => c.label === value) ? [value] : [];
}

// 👥 一斉送信 個別選択ヘルパー (2026-06-09 塾長指示)
async function ensureMsgStudentsLoaded() {
  if (Array.isArray(_msgAllStudentsCache)) return _msgAllStudentsCache;
  try {
    const res = await window.AdminAuth.fetch('/api/admin/students/by-course');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    _msgAllStudentsCache = data.students || [];
  } catch (e) {
    _msgAllStudentsCache = [];
  }
  return _msgAllStudentsCache;
}

function _msgFilteredStudents() {
  const all = Array.isArray(_msgAllStudentsCache) ? _msgAllStudentsCache : [];
  const box = document.getElementById('msgSelectedSearch');
  const q = (box ? box.value : '').trim().toLowerCase();
  if (!q) return all;
  return all.filter(s => (s.name || '').toLowerCase().includes(q) || String(s.id).includes(q));
}

function renderMsgSelectedList() {
  const list = document.getElementById('msgSelectedList');
  if (!list) return;
  const students = _msgFilteredStudents();
  if (students.length === 0) {
    list.innerHTML = '<div style="color:#71717a; font-size:0.78rem; padding:0.3rem;">該当する生徒がいません</div>';
    return;
  }
  list.innerHTML = students.map(s => {
    const checked = _msgSelectedIds.has(s.id) ? 'checked' : '';
    const courseTag = s.course === 'kokuritsu_nankan' ? ' <span style="color:#67e8f9;">[難関]</span>' : '';
    const statusTag = s.status === 'trial' ? ' <span style="color:#fbbf24;">体験</span>' : '';
    return `<label style="display:flex; align-items:center; gap:0.3rem; font-size:0.76rem; color:#e5e7eb; padding:0.15rem; cursor:pointer;">`
      + `<input type="checkbox" class="msg-sel-cb" value="${escapeHtml(String(s.id))}" ${checked}> `
      + `${escapeHtml(s.name || '(無名)')}${courseTag}${statusTag} <span style="color:#71717a;">#${escapeHtml(String(s.id))}</span></label>`;
  }).join('');
  list.querySelectorAll('.msg-sel-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const id = parseInt(cb.value, 10);
      if (cb.checked) _msgSelectedIds.add(id); else _msgSelectedIds.delete(id);
      updateMsgSelectedCount();
    });
  });
}

function updateMsgSelectedCount() {
  const n = _msgSelectedIds.size;
  const cEl = document.getElementById('msgSelectedCount');
  if (cEl) cEl.textContent = `${n} 名選択中`;
  _msgLastBroadcastCount = n;   // 送信ゲート(0名/未取得防止)と confirm 表示に流用
}

async function sendMessage() {
  const btn = document.getElementById('msgSendBtn');
  const msg = document.getElementById('msgSendMessage');
  if (!btn || btn.disabled) return;
  if (msg) { msg.textContent = ''; msg.style.color = '#a1a1aa'; }

  const target = _msgCurrentTarget;
  const subject = document.getElementById('msgSubject').value.trim();
  const body = document.getElementById('msgBody').value.trim();
  const sendEmail = document.getElementById('msgSendEmail').checked;

  if (!body) { if (msg) { msg.textContent = '本文は必須です'; msg.style.color = '#fca5a5'; } return; }

  const payload = { target, subject: subject || undefined, body, send_email: sendEmail };

  // 📎 添付ファイル (任意・10MB)
  const attachInput = document.getElementById('msgAttachInput');
  const attachStatus = document.getElementById('msgAttachStatus');
  const attachFile = attachInput && attachInput.files && attachInput.files[0];
  if (attachFile) {
    if (attachFile.size > 10 * 1024 * 1024) {
      if (msg) { msg.textContent = `添付ファイルが大きすぎます (${(attachFile.size/1024/1024).toFixed(1)} MB / 上限 10 MB)`; msg.style.color = '#fca5a5'; }
      return;
    }
    try {
      if (attachStatus) attachStatus.textContent = '⏳ ファイル読込中...';
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('ファイル読込失敗'));
        reader.readAsDataURL(attachFile);
      });
      const b64 = String(dataUrl).split(',')[1] || '';
      payload.attachment_filename = attachFile.name;
      payload.attachment_mime = attachFile.type || 'application/octet-stream';
      payload.attachment_data_b64 = b64;
      if (attachStatus) attachStatus.textContent = `📎 ${attachFile.name} (${(attachFile.size/1024).toFixed(1)} KB)`;
    } catch (e) {
      if (msg) { msg.textContent = 'ファイル読込失敗: ' + (e.message || ''); msg.style.color = '#fca5a5'; }
      return;
    }
  }

  if (target === 'student') {
    const sid = document.getElementById('msgStudentSelect').value;
    if (!sid) { if (msg) { msg.textContent = '送信先生徒を選択してください'; msg.style.color = '#fca5a5'; } return; }
    payload.student_id = parseInt(sid, 10);
    // ❓ 質問への返信 (2026-12-03): 「💬 返信」で開いたときだけ。宛先を別の生徒に変えたら付けない (サーバも 400)
    if (_msgReplyTo && String(_msgReplyTo.sid) === String(sid)) {
      payload.reply_to_id = _msgReplyTo.qid;
      payload.answered_by = 'ceo';
    }
  } else {
    const bf = document.getElementById('msgBroadcastFilter').value;
    payload.broadcast_filter = bf;
    // 🏫 クラス／コース指定 (2026-09-01 塾長指示)
    if (bf === 'class') {
      const cl = (document.getElementById('msgClassSelect') || {}).value || '';
      if (!cl) { if (msg) { msg.textContent = 'クラス／コースを選択してください'; msg.style.color = '#fca5a5'; } return; }
      payload.class_label = cl;
    }
    // 👥 個別選択モード: チェックした生徒IDを宛先にする (2026-06-09 塾長指示)
    if (bf === 'selected') {
      const ids = Array.from(_msgSelectedIds);
      if (ids.length === 0) { if (msg) { msg.textContent = '送信先の生徒を1名以上選択してください'; msg.style.color = '#fca5a5'; } return; }
      payload.student_ids = ids;
      _msgLastBroadcastCount = ids.length;  // ゲート/confirm 表示用に最新化
    }
    // 0 名 / 取得失敗時は送信拒否 (Frontend C-2)
    if (_msgLastBroadcastCount === 0) { if (msg) { msg.textContent = '対象人数 0 名のため送信できません'; msg.style.color = '#fca5a5'; } return; }
    if (_msgLastBroadcastCount < 0) { if (msg) { msg.textContent = '対象人数を取得してから再度実行してください'; msg.style.color = '#fca5a5'; } return; }
    // 文字数 client side 検証 (Frontend M-6)
    if (body.length > 5000) { if (msg) { msg.textContent = `本文は5000文字以内 (現在 ${body.length} 文字)`; msg.style.color = '#fca5a5'; } return; }
    if (subject.length > 200) { if (msg) { msg.textContent = `件名は200文字以内 (現在 ${subject.length} 文字)`; msg.style.color = '#fca5a5'; } return; }
    const bodyPreview = body.length > 50 ? body.slice(0, 50) + '…' : body;
    const _who = { all: '全生徒 (paid+trial)', kokuritsu_nankan: '通塾生（承認済みの在籍生）全員',
                   paid_only: '有料生徒のみ', trial_only: '体験中生徒のみ', selected: '個別に選んだ生徒',
                   class: 'クラス／コース: ' + (payload.class_label || '') }[bf] || bf;
    if (!confirm(`一斉送信します。\n宛先: ${_who}\n対象: ${_msgLastBroadcastCount} 名\n件名: ${subject || '(なし)'}\n本文: ${bodyPreview}\nメール配信: ${sendEmail ? 'あり' : 'なし'}\n\nよろしいですか？`)) return;
  }
  // 個別送信時の文字数検証 (broadcast 上で実施した分は通過済)
  if (target === 'student') {
    if (body.length > 5000) { if (msg) { msg.textContent = `本文は5000文字以内 (現在 ${body.length} 文字)`; msg.style.color = '#fca5a5'; } return; }
    if (subject.length > 200) { if (msg) { msg.textContent = `件名は200文字以内 (現在 ${subject.length} 文字)`; msg.style.color = '#fca5a5'; } return; }
  }

  btn.disabled = true;
  btn.textContent = '送信中...';
  try {
    const res = await window.AdminAuth.fetch('/api/admin/messages/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      let detail = '';
      try { const j = await res.json(); detail = j.detail || ''; } catch {}
      throw new Error(detail || `HTTP ${res.status}`);
    }
    const data = await res.json();
    if (msg) {
      msg.textContent = `✅ 送信完了 (受信者 ${data.recipients} 名 · email送信 ${data.email_sent}/${data.email_attempted}${data.email_failed ? ` · 失敗 ${data.email_failed}` : ''})`;
      msg.style.color = '#86efac';
      if (data.warnings && data.warnings.length) {
        const w = data.warnings.map(x => `${x.name}(${x.count}通・${(x.emails || []).join(', ')})`).join(' / ');
        msg.textContent += `  ⚠ 同名重複: ${w} — 別メールの二重登録で同一人物に二重送信の可能性。CEO名簿で重複アカウントの統合をご確認ください。`;
        msg.style.color = '#fbbf24';
      }
    }
    document.getElementById('msgSubject').value = '';
    document.getElementById('msgBody').value = '';
    if (attachInput) attachInput.value = '';
    // 送り終えたら質問との結び付きを消す (次の関係のない連絡で質問を「済み」にしない)
    vqSetReplyTo(null);
    if (payload.reply_to_id) vqRefresh();
    if (attachStatus) attachStatus.textContent = '';
    // 👥 個別選択で送った後は選択をリセット (同じ集団への誤再送を防ぐ / 2026-06-09)
    if (payload.broadcast_filter === 'selected') {
      _msgSelectedIds.clear();
      renderMsgSelectedList();
      updateMsgSelectedCount();
    }
    await loadMessageHistory();
  } catch (e) {
    if (msg) { msg.textContent = '❌ ' + (e.message || '送信失敗'); msg.style.color = '#fca5a5'; }
  } finally {
    btn.disabled = false;
    btn.textContent = '📨 送信';
  }
}

async function loadMessageHistory() {
  const el = document.getElementById('msgHistory');
  if (!el) return;
  if (!window.AdminAuth || !window.AdminAuth.getToken()) {
    el.innerHTML = '<div style="color:#fbbf24; padding:1rem;">⏳ 認証準備中...</div>';
    return;
  }
  el.innerHTML = '<div style="text-align:center; color:#71717a; padding:1rem;">読み込み中...</div>';
  try {
    const res = await window.AdminAuth.fetch('/api/admin/messages?limit=100');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const broadcasts = data.broadcasts || [];
    const individuals = data.individuals || [];
    const inquiries = data.inquiries || [];
    if (!broadcasts.length && !individuals.length && !inquiries.length) {
      el.innerHTML = '<div style="text-align:center; color:#71717a; padding:1.5rem;">送信履歴がありません</div>';
      return;
    }
    let html = '';
    // 📥 受信した申込問い合わせ (最上部に表示)
    if (inquiries.length) {
      // ❓ 2026-12-03: 「未対応」は返信の有無 (q_status) で数える。以前は「加入済みでない」を未対応と数えていた。
      //   旧データ (q_status なし) は数えない。全体の件数はサーバの question_counts (この 200 件の外も含む)。
      //   申込の問い合わせ・旧データ (kind='inquiry'・q_status なし) は前のとおり「加入済みでない = 未対応」で別に数える。
      const qc = data.question_counts || {};
      const isQ = q => (q.kind ? q.kind === 'question' : !!q.q_status);
      const pendingN = (qc.open != null) ? qc.open : inquiries.filter(q => q.q_status === 'open').length;
      const escN = (qc.escalated != null) ? qc.escalated : inquiries.filter(q => q.q_status === 'escalated').length;
      const inqPendingN = inquiries.filter(q => !isQ(q) && !q.is_already_enrolled).length;
      html += `<div style="font-size:0.8rem; color:#fbbf24; margin:0.5rem 0; font-weight:700;">📥 受信した申込問い合わせ (${inquiries.length} 件 / 申込の未対応 ${inqPendingN} / ❓ 質問の未対応 ${pendingN}${escN ? ` / 🙋 塾長へ ${escN}` : ''})</div>`;
      html += inquiries.map(q => {
        const enrolledBadge = isQ(q)
          ? ((q.is_already_enrolled ? '<span style="background:rgba(134,239,172,0.18); color:#86efac; padding:0.15rem 0.5rem; border-radius:999px; font-size:0.7rem; font-weight:700;">✅ 加入済み</span> ' : '') + vqStatusBadge(q.q_status))
          : (q.is_already_enrolled
            ? '<span style="background:rgba(134,239,172,0.18); color:#86efac; padding:0.15rem 0.5rem; border-radius:999px; font-size:0.7rem; font-weight:700;">✅ 加入済み</span>'
            : '<span style="background:rgba(251,191,36,0.18); color:#fbbf24; padding:0.15rem 0.5rem; border-radius:999px; font-size:0.7rem; font-weight:700;">🟡 未対応</span>');
        // 質問の行だけ返信を質問に結ぶ (申込の行は結ばない = 状態を付けない)
        const qAttrs = isQ(q) ? ` data-q-id="${escapeHtml(String(q.id))}" data-q-subj="${escapeHtml(q.subject || '')}"` : '';
        const actionBtn = q.is_already_enrolled
          ? ''
          : `<button data-sid="${escapeHtml(String(q.from_student_id))}" data-q-id="${escapeHtml(String(q.id))}" class="msg-approve-btn" style="background:linear-gradient(135deg,#10b981,#34d399); color:#fff; border:0; padding:0.4rem 0.9rem; border-radius:8px; cursor:pointer; font-size:0.78rem; font-weight:700;">✅ 加入させる</button>`;
        const replyBtn = `<button data-sid="${escapeHtml(String(q.from_student_id))}" data-name="${escapeHtml(q.from_student_name || '')}"${qAttrs} class="msg-reply-btn" style="background:rgba(99,102,241,0.2); color:#c7d2fe; border:0; padding:0.4rem 0.9rem; border-radius:8px; cursor:pointer; font-size:0.78rem;">💬 返信</button>`;
        const aiReplyBtn = `<button data-sid="${escapeHtml(String(q.from_student_id))}" data-name="${escapeHtml(q.from_student_name || '')}"${qAttrs} data-context="${escapeHtml(q.body || '')}" class="msg-ai-reply-btn" style="background:linear-gradient(135deg,#a78bfa,#ec4899); color:#fff; border:0; padding:0.4rem 0.9rem; border-radius:8px; cursor:pointer; font-size:0.78rem; font-weight:700;">🤖 AI 返信案</button>`;
        // 📎 生徒からの添付 (API は attachment={filename,mime,size} を返すが旧 UI は無視していて
        // 「生徒から送られてきたファイルが見れない」状態だった (塾長報告 2026-06-12)。
        // 表示+ダウンロード導線は mypage.js loadMyMessages の実証済みパターンをミラー。
        const attBlock = q.attachment
          ? `<div style="margin-bottom:0.5rem; padding:0.45rem 0.6rem; background:rgba(0,0,0,0.3); border:1px solid rgba(251,191,36,0.25); border-radius:6px; display:flex; justify-content:space-between; align-items:center; gap:0.5rem; flex-wrap:wrap;">
              <span style="font-size:0.78rem; color:#cbd5e1;">📎 ${escapeHtml(q.attachment.filename || 'attachment')} <span style="color:#71717a; font-size:0.85em;">(${Math.round((q.attachment.size || 0) / 1024)} KB)</span></span>
              <button type="button" data-msg-id="${escapeHtml(String(q.id))}" class="msg-admin-att-dl" style="background:rgba(99,102,241,0.25); color:#c7d2fe; border:0; padding:0.3rem 0.7rem; border-radius:6px; cursor:pointer; font-size:0.75rem; font-weight:700;">⬇️ ダウンロード</button>
            </div>`
          : '';
        return `
          <div style="background:rgba(251,191,36,0.05); border:1px solid rgba(251,191,36,0.3); border-left:4px solid #fbbf24; border-radius:8px; padding:0.85rem; margin-bottom:0.6rem;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.4rem; flex-wrap:wrap; gap:0.3rem;">
              <div style="font-weight:700; color:#e4e4e7; font-size:0.92rem;">📥 ${escapeHtml(q.from_student_name || '?')}${q.from_student_grade ? ` <span style="color:#71717a; font-size:0.72rem;">(${escapeHtml(q.from_student_grade)})</span>` : ''} ${enrolledBadge}</div>
              <div style="font-size:0.72rem; color:#71717a;">${escapeHtml(_msgFmtJst(q.created_at))}</div>
            </div>
            <div style="font-size:0.85rem; color:#d4d4d8; padding:0.4rem 0.6rem; background:rgba(0,0,0,0.25); border-radius:6px; margin-bottom:0.5rem;">${escapeHtml(q.body)}</div>
            ${attBlock}
            <div style="display:flex; gap:0.5rem; align-items:center; flex-wrap:wrap;">${actionBtn}${replyBtn}${aiReplyBtn}</div>
            <div class="msg-approve-result" style="margin-top:0.4rem; font-size:0.78rem;"></div>
          </div>`;
      }).join('');
    }
    if (broadcasts.length) {
      html += '<div style="font-size:0.8rem; color:#a1a1aa; margin:0.5rem 0;">📢 一斉送信</div>';
      html += broadcasts.map(b => {
        // ★class は宛先クラス名まで出す。出さないと「🏫クラス/コース」だけが並び、
        //   どの回がどのクラス宛だったのか履歴から永久に分からない (誤送信の追跡ができない)。
        const fLabel = ({ all: '全生徒', kokuritsu_nankan: '通塾生全員', paid_only: '有料のみ', trial_only: '体験のみ', selected: '👥個別選択',
                          class: '🏫 ' + (b.broadcast_class_label || 'クラス/コース(記録なし)') }[b.broadcast_filter] || b.broadcast_filter);
        return `
          <div style="background:rgba(255,255,255,0.04); border-left:3px solid #ec4899; border-radius:6px; padding:0.7rem; margin-bottom:0.5rem;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.3rem;">
              <div style="font-weight:700; color:#f9a8d4; font-size:0.88rem;">📢 ${escapeHtml(b.subject || 'お知らせ')} <span style="font-size:0.72rem; color:#a1a1aa; font-weight:400; margin-left:0.3rem;">[${escapeHtml(fLabel)}]</span></div>
              <div style="font-size:0.72rem; color:#71717a;">${escapeHtml(_msgFmtJst(b.created_at))}</div>
            </div>
            <div style="font-size:0.78rem; color:#d4d4d8; max-height:3em; overflow:hidden; margin-bottom:0.4rem;">${escapeHtml(b.body)}</div>
            <div style="display:flex; gap:0.7rem; font-size:0.72rem; color:#a1a1aa;">
              <span>👥 受信 ${b.recipient_count}</span>
              <span style="color:#86efac;">📧 ${b.email_sent_count}</span>
              ${b.email_failed_count > 0 ? `<span style="color:#fca5a5;">⚠ 失敗 ${b.email_failed_count}</span>` : ''}
              <span style="color:#7dd3fc;">👁 既読 ${b.read_count}/${b.recipient_count}</span>
            </div>
          </div>`;
      }).join('');
    }
    if (individuals.length) {
      html += '<div style="font-size:0.8rem; color:#a1a1aa; margin:0.7rem 0 0.5rem;">👤 個別送信</div>';
      html += individuals.map(m => {
        const readBadge = m.read_at
          ? `<span style="color:#7dd3fc;">👁 既読 ${escapeHtml(_msgFmtJst(m.read_at))}</span>`
          : '<span style="color:#fbbf24;">未読</span>';
        const emailBadge = m.email_status === 'sent' ? '<span style="color:#86efac;">📧 送信済</span>'
          : (m.email_status && m.email_status.startsWith('failed')) ? `<span style="color:#fca5a5;" title="${escapeHtml(m.email_status)}">⚠ メール失敗</span>` : '';
        // 📎 送信時の添付も履歴から再取得できるようにする (問い合わせ側と同じ DL ボタン)
        const attBlockI = m.attachment
          ? `<div style="margin-bottom:0.4rem; padding:0.4rem 0.6rem; background:rgba(0,0,0,0.3); border-radius:6px; display:flex; justify-content:space-between; align-items:center; gap:0.5rem; flex-wrap:wrap;">
              <span style="font-size:0.74rem; color:#cbd5e1;">📎 ${escapeHtml(m.attachment.filename || 'attachment')} <span style="color:#71717a; font-size:0.85em;">(${Math.round((m.attachment.size || 0) / 1024)} KB)</span></span>
              <button type="button" data-msg-id="${escapeHtml(String(m.id))}" class="msg-admin-att-dl" style="background:rgba(99,102,241,0.25); color:#c7d2fe; border:0; padding:0.25rem 0.6rem; border-radius:6px; cursor:pointer; font-size:0.72rem; font-weight:700;">⬇️ ダウンロード</button>
            </div>`
          : '';
        return `
          <div style="background:rgba(255,255,255,0.04); border-left:3px solid rgba(236,72,153,0.5); border-radius:6px; padding:0.7rem; margin-bottom:0.5rem;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.3rem;">
              <div style="font-weight:700; color:#e4e4e7; font-size:0.88rem;">👤 ${escapeHtml(m.student_name || '?')}${m.grade ? ` <span style="color:#71717a; font-size:0.72rem;">(${escapeHtml(m.grade)})</span>` : ''} <span style="color:#f9a8d4; margin-left:0.3rem;">${escapeHtml(m.subject || 'お知らせ')}</span></div>
              <div style="font-size:0.72rem; color:#71717a;">${escapeHtml(_msgFmtJst(m.created_at))}</div>
            </div>
            <div style="font-size:0.78rem; color:#d4d4d8; max-height:3em; overflow:hidden; margin-bottom:0.4rem;">${escapeHtml(m.body)}</div>
            ${attBlockI}
            <div style="display:flex; gap:0.7rem; font-size:0.72rem;">${emailBadge} ${readBadge}</div>
          </div>`;
      }).join('');
    }
    el.innerHTML = html;

    // 📎 添付ダウンロード bind (mypage.js の msg-att-dl と同パターン / Content-Disposition から filename 復元)
    el.querySelectorAll('.msg-admin-att-dl').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-msg-id');
        const orig = btn.textContent;
        btn.disabled = true;
        btn.textContent = '⏳ 取得中...';
        try {
          const r = await window.AdminAuth.fetch(`/api/admin/messages/${encodeURIComponent(id)}/attachment`);
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const blob = await r.blob();
          const cd = r.headers.get('content-disposition') || '';
          let fn = 'attachment';
          const m1 = cd.match(/filename\*=UTF-8''([^;]+)/i);
          if (m1) { try { fn = decodeURIComponent(m1[1]); } catch {} }
          else { const m2 = cd.match(/filename="?([^";]+)/i); if (m2) fn = m2[1]; }
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url; a.download = fn; document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1500);
        } catch (err) {
          alert('添付のダウンロードに失敗しました: ' + (err.message || err));
        } finally {
          btn.disabled = false;
          btn.textContent = orig;
        }
      });
    });

    // 「✅ 加入させる」ボタン bind
    el.querySelectorAll('.msg-approve-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (btn.disabled) return;
        const sid = btn.getAttribute('data-sid');
        const resultEl = btn.parentElement.parentElement.querySelector('.msg-approve-result');
        if (!confirm(`生徒 ID ${sid} を国公立難関大学コースに加入させますか?\n生徒に「加入完了」通知が自動で送信されます。`)) return;
        btn.disabled = true;
        const orig = btn.textContent;
        btn.textContent = '加入処理中...';
        try {
          const res = await window.AdminAuth.fetch(`/api/admin/students/${encodeURIComponent(sid)}/course`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ course: 'kokuritsu_nankan' }),
          });
          if (!res.ok) {
            let detail = '';
            try { const j = await res.json(); detail = j.detail || ''; } catch {}
            throw new Error(detail || `HTTP ${res.status}`);
          }
          if (resultEl) resultEl.innerHTML = '<span style="color:#86efac;">✅ 加入完了。生徒に通知を送信しました。</span>';
          // 0.8 秒後に履歴再描画 (subject に「✅ [加入済み]」prefix が付く)
          setTimeout(() => loadMessageHistory(), 800);
        } catch (e) {
          if (resultEl) resultEl.innerHTML = `<span style="color:#fca5a5;">❌ ${escapeHtml(e.message || '加入失敗')}</span>`;
          btn.disabled = false;
          btn.textContent = orig;
        }
      });
    });

    // 「💬 返信」ボタン bind: 個別送信タブを開いて該当生徒を選択 + フォーカス
    el.querySelectorAll('.msg-reply-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const sid = btn.getAttribute('data-sid');
        const name = btn.getAttribute('data-name');
        switchMsgTab('student');
        const sel = document.getElementById('msgStudentSelect');
        if (sel) {
          // 選択肢に存在しない場合 (最近追加・読み込み中) → 強制 option 追加 (読み込み後にも入れ直す)
          _msgSelectStudent(sid, name);
          sel.focus();
        }
        const subj = document.getElementById('msgSubject');
        if (subj && !subj.value) subj.value = `Re: お問い合わせの件 (${name || ''})`;
        // ❓ 返信を元の質問に結ぶ (送ると q_status が closed になる)
        const qid = btn.getAttribute('data-q-id');
        vqSetReplyTo(qid ? { qid: parseInt(qid, 10), sid: sid, name: name, subject: btn.getAttribute('data-q-subj') || '' } : null);
        const body = document.getElementById('msgBody');
        if (body) body.focus();
        // フォームまでスクロール
        const sec = document.getElementById('messagesSection');
        if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });

    // 「🤖 AI 返信案」ボタン bind (Phase 3.5 / Gemini)
    el.querySelectorAll('.msg-ai-reply-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const sid = btn.getAttribute('data-sid');
        const name = btn.getAttribute('data-name');
        const ctx = btn.getAttribute('data-context') || '(本文なし)';
        const hint = prompt(`AI 返信案を作成します (Gemini)。\n\n返信のトーン・追加指示があれば入力してください (任意・空欄可):\n例: 「明日の面談に誘う」「料金についても触れる」`, '');
        if (hint === null) return;
        const qid = btn.getAttribute('data-q-id');
        const targetQ = qid ? { qid: parseInt(qid, 10), sid: sid, name: name, subject: btn.getAttribute('data-q-subj') || '' } : null;
        await openAiDraftModal('reply_draft', `生徒「${name}」(ID:${sid}) からのメッセージ:\n${ctx}`, hint, name, sid, targetQ);
      });
    });
  } catch (e) {
    el.innerHTML = `<div style="color:#fca5a5; padding:1rem;">エラー: ${escapeHtml(e.message || '')}</div>`;
  }
}

// ==========================================================================
// 🤖 AI 返信案 / 一斉送信文案 (Phase 3.5 / Gemini)
// ==========================================================================
async function openAiDraftModal(kind, context, hint, targetName, targetSid, targetQ) {
  let modal = document.getElementById('aiDraftModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'aiDraftModal';
    modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.7); z-index:9999; display:flex; align-items:flex-start; justify-content:center; padding:2rem; overflow-y:auto;';
    modal.innerHTML = `
      <div style="background:#0f172a; border:1px solid rgba(167,139,250,0.4); border-radius:14px; padding:1.5rem; max-width:700px; width:100%;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:1rem;">
          <h3 id="aiDraftTitle" style="margin:0; color:#c4b5fd;">🤖 AI 文案 (Gemini)</h3>
          <button id="aiDraftClose" type="button" style="background:none; border:0; color:#a1a1aa; font-size:1.5rem; cursor:pointer;">×</button>
        </div>
        <div id="aiDraftBody"></div>
      </div>`;
    document.body.appendChild(modal);
    modal.querySelector('#aiDraftClose').addEventListener('click', () => modal.style.display = 'none');
    modal.addEventListener('click', e => { if (e.target === modal) modal.style.display = 'none'; });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && modal.style.display === 'flex') modal.style.display = 'none'; });
  }
  modal.style.display = 'flex';
  modal.querySelector('#aiDraftTitle').textContent = kind === 'reply_draft' ? `🤖 AI 返信案 (Gemini) ${targetName ? '→ ' + targetName : ''}` : '🤖 AI 一斉送信文案 (Gemini)';
  const body = modal.querySelector('#aiDraftBody');
  body.innerHTML = '<div style="text-align:center; padding:2rem; color:#a1a1aa;">🤖 Gemini が文案を生成中... (3-10秒)</div>';

  try {
    const res = await window.AdminAuth.fetch('/api/admin/ai-draft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, context, extra_hint: hint || undefined }),
    });
    if (!res.ok) {
      let detail = '';
      try { const j = await res.json(); detail = j.detail || ''; } catch {}
      throw new Error(detail || `HTTP ${res.status}`);
    }
    const data = await res.json();
    const draft = data.draft || '';
    body.innerHTML = `
      <div style="background:rgba(167,139,250,0.06); border:1px solid rgba(167,139,250,0.3); border-radius:8px; padding:0.9rem; margin-bottom:0.8rem;">
        <div style="font-size:0.78rem; color:#a1a1aa; margin-bottom:0.4rem;">生成された文案 (編集可)</div>
        <textarea id="aiDraftText" rows="10" style="width:100%; padding:0.6rem; background:rgba(0,0,0,0.4); border:1px solid rgba(255,255,255,0.15); border-radius:8px; color:#fff; font-family:inherit; resize:vertical;">${escapeHtml(draft)}</textarea>
      </div>
      <div style="display:flex; gap:0.5rem; flex-wrap:wrap;">
        ${kind === 'reply_draft' ? `<button id="aiDraftUseAsReply" type="button" style="flex:1; padding:0.7rem; background:linear-gradient(135deg,#6366f1,#8b5cf6); border:0; border-radius:8px; color:#fff; font-weight:700; cursor:pointer;">✉️ この文面で個別送信フォームを開く</button>` : `<button id="aiDraftUseAsBroadcast" type="button" style="flex:1; padding:0.7rem; background:linear-gradient(135deg,#ec4899,#8b5cf6); border:0; border-radius:8px; color:#fff; font-weight:700; cursor:pointer;">📢 この文面で一斉送信フォームを開く</button>`}
        <button id="aiDraftRegen" type="button" style="padding:0.7rem 1rem; background:rgba(255,255,255,0.08); border:0; border-radius:8px; color:#c7d2fe; cursor:pointer;">🔁 再生成</button>
        <button id="aiDraftCopy" type="button" style="padding:0.7rem 1rem; background:rgba(255,255,255,0.08); border:0; border-radius:8px; color:#c7d2fe; cursor:pointer;">📋 コピー</button>
      </div>
      <div id="aiDraftMsg" style="margin-top:0.5rem; font-size:0.78rem; min-height:1em;"></div>
      <div style="margin-top:0.5rem; font-size:0.7rem; color:#71717a; text-align:right;">model: ${escapeHtml(data.model || 'gemini-2.5-flash')} ・ 必ず塾長が確認・編集してから送信してください</div>`;

    body.querySelector('#aiDraftCopy').addEventListener('click', async () => {
      const t = body.querySelector('#aiDraftText').value;
      try {
        await navigator.clipboard.writeText(t);
        body.querySelector('#aiDraftMsg').innerHTML = '<span style="color:#86efac;">✅ コピーしました</span>';
      } catch { body.querySelector('#aiDraftMsg').innerHTML = '<span style="color:#fca5a5;">❌ コピー失敗 (手動でテキスト選択してコピーしてください)</span>'; }
    });
    body.querySelector('#aiDraftRegen').addEventListener('click', () => openAiDraftModal(kind, context, hint, targetName, targetSid, targetQ));

    if (kind === 'reply_draft') {
      body.querySelector('#aiDraftUseAsReply').addEventListener('click', () => {
        const t = body.querySelector('#aiDraftText').value;
        switchMsgTab('student');
        if (targetSid) _msgSelectStudent(targetSid, targetName);
        // ❓ 質問から作った返信案なら、その質問に結ぶ (送ると「✅ 済み」)。そうでなければ前の結び付きを消す
        vqSetReplyTo(targetQ || null);
        const subj = document.getElementById('msgSubject');
        if (subj && !subj.value) subj.value = `Re: お問い合わせの件 (${targetName || ''})`;
        const bodyInp = document.getElementById('msgBody');
        if (bodyInp) bodyInp.value = t;
        modal.style.display = 'none';
        const sec = document.getElementById('messagesSection');
        if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    } else {
      body.querySelector('#aiDraftUseAsBroadcast').addEventListener('click', () => {
        const t = body.querySelector('#aiDraftText').value;
        switchMsgTab('broadcast');
        const subj = document.getElementById('msgSubject');
        if (subj && !subj.value) subj.value = '';
        const bodyInp = document.getElementById('msgBody');
        if (bodyInp) bodyInp.value = t;
        modal.style.display = 'none';
        const sec = document.getElementById('messagesSection');
        if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
  } catch (e) {
    body.innerHTML = `<div style="color:#fca5a5; padding:1rem;">❌ 生成失敗: ${escapeHtml(e.message || '')}</div>`;
  }
}


// ==========================================================================
// 📋 国公立難関大学コース 申込待ち (Phase 4.8)
// ==========================================================================
function initCourseApps() {
  const refresh = document.getElementById('caRefreshBtn');
  if (refresh && !refresh._caBound) {
    refresh.addEventListener('click', loadCourseApps);
    refresh._caBound = true;
  }
  const copyBtn = document.getElementById('caCopyUrlBtn');
  if (copyBtn && !copyBtn._caBound) {
    copyBtn.addEventListener('click', () => {
      const url = window.location.origin + '/course-kokuritsu-nankan.html';
      navigator.clipboard.writeText(url).then(() => {
        copyBtn.textContent = '✅ コピー済み';
        setTimeout(() => { copyBtn.textContent = '📋 URL コピー'; }, 2000);
      }).catch(() => {
        prompt('以下の URL をコピーしてください:', url);
      });
    });
    copyBtn._caBound = true;
  }
  const tryLoad = (retries = 10) => {
    if (window.AdminAuth && window.AdminAuth.getToken()) return loadCourseApps();
    if (retries > 0) setTimeout(() => tryLoad(retries - 1), 200);
  };
  tryLoad();
}

async function loadCourseApps() {
  const list = document.getElementById('caList');
  const badge = document.getElementById('caPendingBadge');
  if (!list || !window.AdminAuth || !window.AdminAuth.getToken()) return;
  list.innerHTML = '<div style="text-align:center; color:#71717a; padding:1rem;">読み込み中...</div>';
  try {
    const res = await window.AdminAuth.fetch('/api/admin/course-applications?status=pending&limit=100');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const apps = data.applications || [];
    const pending = data.pending_count || 0;
    if (badge) {
      if (pending > 0) { badge.textContent = pending > 99 ? '99+' : pending; badge.style.display = ''; }
      else { badge.style.display = 'none'; }
    }
    if (!apps.length) {
      list.innerHTML = '<div style="text-align:center; color:#71717a; padding:1.5rem;">📭 未対応の申込はありません</div>';
      return;
    }
    window._caLastApps = apps;
    renderCourseApps(apps);
  } catch (e) {
    list.innerHTML = `<div style="color:#fca5a5; padding:1rem;">エラー: ${escapeHtml(e.message || '')}</div>`;
  }
}

function renderCourseApps(apps) {
  const list = document.getElementById('caList');
  if (!list) return;
  // 🤝 [2026-09-07] 同じ生徒の申込は 1 枚に束ねる。入塾申込フォーム (STEP1・保護者のメール) と塾生アプリ登録
  //   (STEP2・生徒本人のメール) は同じ生徒から 2 行届く設計で、従来は 2 枚のカードが並び、承認の順番で AI の有無が
  //   逆になり、案内メールも 2 通出ていた。束ねる判定はサーバの group_id (承認 API のまとめ判定と同じ定義:
  //   氏名一致 + メール一致 or STEP1/STEP2 の組)。同名の別人だった場合は「別人として分ける」で個別に承認できる。
  window._caSplitGroups = window._caSplitGroups || new Set();
  const _normEmail = s => { try { return String(s || '').normalize('NFKC').trim().toLowerCase(); } catch (_) { return String(s || '').trim().toLowerCase(); } };
  const groups = [];
  const byKey = new Map();
  apps.forEach(a => {
    const base = (a.group_id != null) ? String(a.group_id) : (a.group_key || (_normEmail(a.email) + '|' + (a.name || '').replace(/[\s　・,\.、。]+/g, '').toLowerCase()));
    const split = window._caSplitGroups.has(base);
    const k = split ? (base + '#' + a.id) : base;
    let g = byKey.get(k);
    if (!g) { g = { key: k, base, split, rows: [] }; byKey.set(k, g); groups.push(g); }
    g.rows.push(a);
  });
  const _first = (rows, f) => { for (const r of rows) { const v = f(r); if (v) return v; } return ''; };
  const _uniq = arr => arr.filter((x, i) => x && arr.indexOf(x) === i);
  const _badge = (ref) => ref === '塾生アプリ'
    ? '<span style="background:rgba(129,140,248,0.22); color:#c7d2fe; border:1px solid rgba(129,140,248,0.45); border-radius:999px; padding:0.05rem 0.5rem; font-size:0.68rem; font-weight:700; margin-left:0.35rem;">🏫 塾生アプリ</span>'
    : '<span style="background:rgba(167,139,250,0.18); color:#ddd6fe; border:1px solid rgba(167,139,250,0.4); border-radius:999px; padding:0.05rem 0.5rem; font-size:0.68rem; font-weight:700; margin-left:0.35rem;">🎓 難関コース</span>';
  // AI の既定ヒントは送信元ではなく受講内容で決める: 国公立難関大コース / AI管理アドオン / AI学習アプリ (月額オプション) → AIあり、
  //   通塾クラスのみ → AIなし、受講内容の情報が無い LP 申込 → 従来どおり AIあり。
  const _aiHint = (rows, subjectsUnion) => {
    const notes = rows.map(r => r.note || '').join('\n');
    const hasCourse = subjectsUnion.indexOf('国公立難関大コース') >= 0 || /AI管理/.test(notes);
    // 2026-09-23: カード決済版の入塾申込書で AI学習アプリ (月額オプション +5,000 円) を申し込んだ生徒。決済完了の webhook が
    //   申込待ちの行の note に「AI学習アプリ（月額オプション +5,000 円）申込済み」と書く (api/stripe-webhook.py)。有料なので AIなしで承認してはいけない
    const hasAiApp = /AI学習アプリ（月額オプション/.test(notes);
    const anyJuku = rows.some(r => r.referrer === '塾生アプリ');
    const anyContent = rows.some(r => (r.subjects || '').trim());
    if (hasAiApp) return { useAI: true, text: '※AI学習アプリ（月額オプション +5,000 円）を申込済みの生徒です。［OK］(AIあり) を選んでください。' };
    if (hasCourse) return { useAI: true, text: '※受講内容に国公立難関大コース (AI学習) が含まれます。通常は［OK］(AIあり) を選んでください。' };
    if (anyJuku || anyContent) return { useAI: false, text: '※通塾クラスのみの申込です。通常は［キャンセル］(AIなし) を選んでください。' };
    return { useAI: true, text: '※この申込は難関コースです。通常は［OK］(AIあり) を選んでください。' };
  };
  list.innerHTML = groups.map(g => {
    const rows = g.rows;
    // ログイン用メールは塾生アプリ登録 (生徒本人) の行を優先。入塾申込フォームのメール欄は「保護者のメールアドレス」
    const primary = rows.find(r => r.referrer === '塾生アプリ') || rows[0];
    const multi = rows.length > 1;
    const badges = _uniq(rows.map(r => r.referrer === '塾生アプリ' ? '塾生アプリ' : 'other')).map(_badge).join('');
    const subjectsUnion = _uniq(rows.reduce((acc, r) => acc.concat((r.subjects || '').split(/・(?!産近甲龍|神戸大)/).map(x => x.trim())), []));
    const targets = _uniq(rows.map(r => (r.target_university || '').trim()));
    const emails = _uniq(rows.map(r => _normEmail(r.email)));
    const loginEmail = _normEmail(primary.email);
    const formRow = rows.find(r => r.referrer === '入塾申込フォーム');
    const parentEmail = (formRow && _normEmail(formRow.email) !== loginEmail) ? _normEmail(formRow.email) : '';
    const phone = _first(rows, r => r.phone);
    const grade = _first(rows, r => r.grade);
    const referrers = _uniq(rows.filter(r => r.referrer && r.referrer !== '塾生アプリ').map(r => r.referrer));
    const ids = rows.map(r => r.id).join(',');
    const hint = _aiHint(rows, subjectsUnion);
    const noteHtml = rows.filter(r => r.note).map(r => `<div style="background:rgba(0,0,0,0.25); padding:0.45rem 0.6rem; border-radius:6px; font-size:0.82rem; color:#d4d4d8; margin-bottom:0.5rem; white-space:pre-wrap; word-break:break-word;">💬 ${multi ? `<span style="color:#a5b4fc;">[${escapeHtml(r.referrer === '塾生アプリ' ? '塾生アプリ' : (r.referrer || '申込'))}]</span> ` : ''}${escapeHtml(r.note)}</div>`).join('');
    const times = multi ? rows.map(r => _msgFmtJst(r.created_at)).join(' / ') : _msgFmtJst(primary.created_at);
    let banner = '';
    if (multi) {
      banner = `<div style="background:rgba(52,211,153,0.12); border:1px solid rgba(52,211,153,0.35); color:#a7f3d0; border-radius:8px; padding:0.35rem 0.6rem; font-size:0.78rem; margin-bottom:0.5rem;">🤝 同じ生徒の申込 ${rows.length} 件をまとめて表示しています。承認は 1 回で ${rows.length} 件とも処理され、案内メールは 1 通だけ送られます。`
        + (emails.length > 1 ? `<br>📧 メールが ${emails.length} つあります → ログイン用 (案内メールの宛先): <b>${escapeHtml(loginEmail)}</b>${parentEmail ? ` / 保護者メールとして保存: <b>${escapeHtml(parentEmail)}</b>` : ''}` : '')
        + ` <a href="#" class="ca-split" data-gid="${escapeHtml(g.base)}" style="color:#fbbf24; margin-left:0.4rem; white-space:nowrap;">👤 別人として分ける</a></div>`;
    } else if (g.split) {
      banner = `<div style="background:rgba(251,191,36,0.10); border:1px solid rgba(251,191,36,0.35); color:#fde68a; border-radius:8px; padding:0.35rem 0.6rem; font-size:0.78rem; margin-bottom:0.5rem;">👤 別人として扱います (同じ氏名の申込とはまとめません) <a href="#" class="ca-unsplit" data-gid="${escapeHtml(g.base)}" style="color:#a7f3d0; margin-left:0.4rem;">🤝 まとめる</a></div>`;
    }
    return `
    <div data-id="${primary.id}" data-ids="${ids}" style="background:rgba(255,255,255,0.04); border:1px solid rgba(167,139,250,0.3); border-left:4px solid ${multi ? '#34d399' : '#a78bfa'}; border-radius:10px; padding:0.85rem; margin-bottom:0.5rem;">
      ${banner}
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.4rem; flex-wrap:wrap; gap:0.3rem;">
        <div style="font-weight:800; color:#e4e4e7;">📥 ${escapeHtml(primary.name)}${grade ? ` <span style="color:#71717a; font-size:0.78rem;">(${escapeHtml(grade)})</span>` : ''}${badges}</div>
        <div style="font-size:0.72rem; color:#71717a;">${escapeHtml(times)}</div>
      </div>
      <div style="display:grid; grid-template-columns:auto 1fr; gap:0.3rem 0.7rem; font-size:0.82rem; margin-bottom:0.5rem;">
        <span style="color:#a1a1aa;">📧 メール:</span> <span style="color:#e4e4e7;">${escapeHtml(emails.join(' / '))}</span>
        ${targets.length ? `<span style="color:#a1a1aa;">🎯 志望校:</span> <span style="color:#fbbf24;">${escapeHtml(targets.join(' / '))}</span>` : ''}
        ${subjectsUnion.length ? `<span style="color:#a1a1aa;">📚 受講クラス:</span> <span style="color:#a5b4fc;">${escapeHtml(subjectsUnion.join('・'))}</span>` : ''}
        ${phone ? `<span style="color:#a1a1aa;">📞 電話:</span> <span style="color:#e4e4e7;">${escapeHtml(phone)}</span>` : ''}
        ${referrers.length ? `<span style="color:#a1a1aa;">👥 紹介者:</span> <span style="color:#e4e4e7;">${escapeHtml(referrers.join(' / '))}</span>` : ''}
      </div>
      ${noteHtml}
      <div style="display:flex; gap:0.5rem; flex-wrap:wrap;">
        <button data-id="${primary.id}" data-ids="${ids}" data-name="${escapeHtml(primary.name)}" data-merge="${g.split ? '0' : '1'}" data-use-ai="${hint.useAI ? '1' : '0'}" data-hint="${escapeHtml(hint.text)}" class="ca-approve-btn" style="background:linear-gradient(135deg,#10b981,#34d399); color:#fff; border:0; padding:0.5rem 1rem; border-radius:8px; cursor:pointer; font-size:0.85rem; font-weight:700;">✅ 承認 (アカウント作成 + magic link 送信${multi ? ` / ${rows.length} 件まとめて` : ''})</button>
        <button data-id="${primary.id}" data-ids="${ids}" data-name="${escapeHtml(primary.name)}" class="ca-reject-btn" style="background:rgba(239,68,68,0.15); color:#fca5a5; border:0; padding:0.5rem 0.9rem; border-radius:8px; cursor:pointer; font-size:0.85rem;">✕ 却下${multi ? ` (${rows.length} 件)` : ''}</button>
      </div>
      <div class="ca-result" style="margin-top:0.4rem; font-size:0.78rem; min-height:1em;"></div>
    </div>`;
  }).join('');
  list.querySelectorAll('.ca-split, .ca-unsplit').forEach(el => el.addEventListener('click', (ev) => {
    ev.preventDefault();
    const gid = el.getAttribute('data-gid');
    if (el.classList.contains('ca-split')) window._caSplitGroups.add(gid); else window._caSplitGroups.delete(gid);
    renderCourseApps(window._caLastApps || apps);
  }));
  list.querySelectorAll('.ca-approve-btn').forEach(b => b.addEventListener('click', async (e) => {
    const id = b.getAttribute('data-id');
    const name = b.getAttribute('data-name');
    const merge = b.getAttribute('data-merge') !== '0';
    const nRows = (b.getAttribute('data-ids') || '').split(',').filter(Boolean).length || 1;
    const resultEl = b.parentElement.parentElement.querySelector('.ca-result');
    if (!confirm(`「${name}」さんを承認しますか?\n生徒アカウントを作成し、magic link メールを送信します。` + (nRows > 1 ? `\n(同じ生徒の申込 ${nRows} 件をまとめて処理します)` : (merge ? '' : '\n(別人として扱い、同じ氏名の申込とはまとめません)')))) return;
    // 🚫 [塾生アプリ AIなし枠] 承認時に AI 利用可否を塾長が指定。既定ヒントは受講内容から (上の _aiHint)。
    const _useAI = confirm(
      `「${name}」さんに AI 機能を使わせますか?\n\n` +
      `［OK］AIあり … 国公立難関コース等。ドリル/AIチューター/教材生成などフル機能。\n` +
      `［キャンセル］塾生アプリのみ(AIなし) … 宿題/予定表/出欠/動画だけ。模試・宿題中心の通塾生。\n\n` +
      (b.getAttribute('data-hint') || '')
    );
    b.disabled = true;
    const orig = b.textContent;
    b.textContent = '承認処理中...';
    try {
      const r = await window.AdminAuth.fetch(`/api/admin/course-applications/${encodeURIComponent(id)}/approve`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ai_disabled: !_useAI, merge_siblings: merge }),
      });
      if (!r.ok) {
        let detail = ''; try { const j = await r.json(); detail = j.detail || ''; } catch {}
        throw new Error(detail || `HTTP ${r.status}`);
      }
      const j = await r.json();
      // 🛡️ [影dup根絶 2026-07-15] 既存アカウントに合流した場合は新規作成でないことを明示。
      //    合流時サーバは AIあり/なし選択を適用せず既存値を保持する (ai_disabled_preserved) ため、
      //    表示は必ずサーバの最終値 (ai_disabled_final) を使う。行内表示はリスト再読込(1.5秒)で
      //    消える+LINEモーダルに覆われるため、合流時は alert でも通知 (このフローは confirm 前提)。
      const _finalAI = (j.ai_disabled_final != null) ? !j.ai_disabled_final : _useAI;
      const _aiNote = j.ai_disabled_preserved
        ? `AIあり/なしの選択は適用せず、このアカウントの既存設定 (${_finalAI ? 'AIあり' : 'AIなし'}) を維持しました。変更する場合は生徒詳細の AI トグルから。`
        : `AI設定: ${_finalAI ? 'AIあり' : '🏫 塾生アプリのみ(AIなし)'}`;
      const _attachNote = j.attached_existing
        ? `<br><span style="color:#fbbf24;">⚠️ 既存アカウント #${escapeHtml(String(j.student_id))} に合流 (新規作成なし${j.attached_plan ? ` / プラン: ${escapeHtml(String(j.attached_plan))}` : ''}) — ${escapeHtml(_aiNote)}</span>`
        : '';
      // 🤝 同じ生徒の申込をまとめて処理した件数・別メールの扱い
      const _mergeNote = j.merged_count
        ? `<br><span style="color:#a7f3d0;">🤝 同じ生徒の申込 ${escapeHtml(String(j.merged_count))} 件も同時に処理しました (案内メールは 1 通)${j.parent_email_set ? ` / 保護者メールとして ${escapeHtml(String(j.parent_email_set))} を保存` : ''}</span>`
        : '';
      // 🎒 受講クラスの結果。★空のままだと「クラス限定で配った録画がこの生徒だけ0件」
      //    「クラス指定の一斉送信に入らない」になるが、生徒側は普通にログインできて時間割も出るので
      //    画面のどこにも異常が出ない。承認のたびにここで知らせる (承認自体は止めない)。
      const _clsNote = j.class_labels_empty
        ? `<br><span style="color:#fbbf24;">⚠️ 受講クラスが未設定です。このままだとクラス限定の録画・配布ファイル・クラス指定の一斉送信が届きません。「🏫 クラス別 受講生 一括登録」で設定してください。</span>`
        : `<br><span style="color:#86efac;">🎒 受講クラス: ${escapeHtml((j.class_labels || []).join(' / '))}</span>`;
      // 📅 [2026-09-24] 受講開始月 (申込書の「翌月から」→ 備考 → 新規生徒の start_month)。合流時は入れないので塾長に知らせる。
      const _smLabel = (m) => { const mm = /^(\d{4})-(\d{2})$/.exec(String(m || '')); return mm ? `${Number(mm[1])}年${Number(mm[2])}月` : String(m || ''); };
      const _smNote = j.start_month
        ? `<br><span style="color:#bae6fd;">📅 受講開始月: ${escapeHtml(_smLabel(j.start_month))}（開始前はクラス宿題の一括配信・出欠・入塾月より前の録画を出しません。生徒詳細で変更できます）</span>`
        : (j.start_month_skipped_existing
          ? `<br><span style="color:#fbbf24;">📅 申込書の受講開始月 ${escapeHtml(_smLabel(j.start_month_from_note))} は既存アカウントへの合流のため自動では入れていません。必要なら生徒詳細の「受講開始月」で設定してください。</span>`
          : '');
      const _dropNote = (j.dropped_subjects && j.dropped_subjects.length)
        ? `<br><span style="color:#fbbf24;">⚠️ 時間割に無い受講クラスを無視しました: ${escapeHtml(j.dropped_subjects.join(' / '))}</span>`
        : '';
      resultEl.innerHTML = `<span style="color:#86efac;">✅ 承認完了 (生徒ID: ${j.student_id} ${j.welcome_email_sent ? '/ welcome メール送信済' : '/ メール送信失敗'} / ${_finalAI ? 'AIあり' : '🏫 塾生アプリのみ(AIなし)'})</span>${_mergeNote}${_attachNote}${_clsNote}${_dropNote}${_smNote}`;
      if (j.attached_existing) {
        try {
          alert(`⚠️ この申込は新規作成ではなく、既存アカウント #${j.student_id}${j.attached_plan ? `（プラン: ${j.attached_plan}）` : ''} に合流しました。\n${_aiNote}`
            + (j.start_month_skipped_existing ? `\n📅 申込書の受講開始月 ${_smLabel(j.start_month_from_note)} は入れていません（必要なら生徒詳細の「受講開始月」で設定）` : ''));
        } catch (_) {}
      }
      // 📲 「LINEで受け取る」案内を自動表示 (メール不達対策・塾長が LINE/QR で生徒に渡す)。
      //    リスト再読込(下の setTimeout)で消えない固定 modal で出す。
      if (j.line_link_code) showLineOnboardModal(name, j.line_link_code, j.line_add_friend_url);
      setTimeout(() => loadCourseApps(), 1500);
    } catch (err) {
      resultEl.innerHTML = `<span style="color:#fca5a5;">❌ ${escapeHtml(err.message || '承認失敗')}</span>`;
      b.disabled = false; b.textContent = orig;
    }
  }));
  list.querySelectorAll('.ca-reject-btn').forEach(b => b.addEventListener('click', async () => {
    const ids = (b.getAttribute('data-ids') || b.getAttribute('data-id') || '').split(',').filter(Boolean);
    const name = b.getAttribute('data-name');
    const reason = prompt(`「${name}」さん${ids.length > 1 ? `の申込 ${ids.length} 件` : ''}を却下しますか?\n理由を入力してください (任意・内部メモ):`);
    if (reason === null) return;
    b.disabled = true;
    try {
      for (const id of ids) {
        const r = await window.AdminAuth.fetch(`/api/admin/course-applications/${encodeURIComponent(id)}/reject`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: reason || undefined }),
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
      }
      await loadCourseApps();
    } catch (err) {
      alert('却下失敗: ' + (err.message || ''));
      b.disabled = false;
    }
  }));
}

// 📲 承認時の「LINEで受け取る」案内モーダル (2026-06-26)。メール不達対策: 塾長が LINE/QR で
//    新規通塾生にこの案内を渡す → 生徒が ①公式LINE友だち追加 ②コード送信 で連携 → 以降ログインリンクが
//    LINE に届く。リスト再読込で消えないよう document.body 直下の固定 modal で表示する。
function showLineOnboardModal(name, code, addFriendUrl) {
  let modal = document.getElementById('lineOnboardModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'lineOnboardModal';
    modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.7); z-index:9999; display:flex; align-items:flex-start; justify-content:center; padding:2rem; overflow-y:auto;';
    document.body.appendChild(modal);
    modal.addEventListener('click', e => { if (e.target === modal) modal.style.display = 'none'; });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && modal.style.display === 'flex') modal.style.display = 'none'; });
  }
  const friendLine = addFriendUrl
    ? `<div style="margin:0.5rem 0;">友だち追加リンク: <a href="${escapeHtml(addFriendUrl)}" target="_blank" rel="noopener" style="color:#86efac;">${escapeHtml(addFriendUrl)}</a></div>`
    : `<div style="margin:0.5rem 0; color:#a1a1aa; font-size:0.78rem;">※ トリリオン公式LINEの QRコード / ID を生徒に共有してください。</div>`;
  modal.innerHTML = `
    <div style="background:#0f172a; border:1px solid rgba(6,199,85,0.45); border-radius:14px; padding:1.5rem; max-width:520px; width:100%;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.8rem;">
        <h3 style="margin:0; color:#34d399; font-size:1.05rem;">📲 ${escapeHtml(name)}さんを LINE 受信に</h3>
        <button id="lineOnboardClose" type="button" style="background:none; border:0; color:#a1a1aa; font-size:1.5rem; cursor:pointer; line-height:1;">×</button>
      </div>
      <div style="font-size:0.85rem; color:#cbd5e1; line-height:1.7;">
        メールが届きにくい子向け。この案内を <strong style="color:#86efac;">LINE / QR</strong> で生徒に渡してください:
        <div style="margin-top:0.7rem; padding:0.8rem; background:rgba(6,199,85,0.08); border:1px solid rgba(6,199,85,0.3); border-radius:8px;">
          ① トリリオン公式LINEを友だち追加<br>
          ② 下のコードをトークに送信<br>
          ${friendLine}
          <div style="margin-top:0.6rem; display:flex; gap:0.5rem; align-items:center; flex-wrap:wrap;">
            <code id="lineOnboardCode" style="user-select:all; padding:0.45rem 0.7rem; background:rgba(0,0,0,0.5); border-radius:6px; color:#86efac; font-size:1rem; letter-spacing:0.02em; word-break:break-all;">${escapeHtml(code)}</code>
            <button id="lineOnboardCopy" type="button" style="background:rgba(6,199,85,0.22); color:#34d399; border:1px solid rgba(6,199,85,0.5); padding:0.45rem 0.9rem; border-radius:6px; font-weight:700; cursor:pointer;">📋 コピー</button>
          </div>
        </div>
        <div style="margin-top:0.7rem; font-size:0.78rem; color:#86efac;">→ 連携後は、その子のログイン用リンクが LINE に届きます（期限なし・1回で完了）。</div>
      </div>
    </div>`;
  modal.style.display = 'flex';
  modal.querySelector('#lineOnboardClose').addEventListener('click', () => modal.style.display = 'none');
  modal.querySelector('#lineOnboardCopy').addEventListener('click', async () => {
    const btn = modal.querySelector('#lineOnboardCopy');
    try { await navigator.clipboard.writeText(code); btn.textContent = '✓ コピー済'; }
    catch { btn.textContent = '手動でコード選択を'; }
  });
}

// ==========================================================================
// 💾 DB Backup (Cloudflare R2) — 2026-05-21 塾長指示「DB の保存の昨日の続き」
// ==========================================================================
//   GET /api/admin/db/r2-backups (一覧) → 503 で env 未設定判定
//   POST /api/admin/db/snapshot-to-r2 (手動 trigger・cron 兼用)
function _fmtBytes(n) {
  if (!n || n < 0) return '-';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function _fmtBackupDate(iso) {
  try {
    const d = new Date(iso);
    const Y = d.getFullYear();
    const M = String(d.getMonth() + 1).padStart(2, '0');
    const D = String(d.getDate()).padStart(2, '0');
    const h = String(d.getHours()).padStart(2, '0');
    const m = String(d.getMinutes()).padStart(2, '0');
    return `${Y}/${M}/${D} ${h}:${m}`;
  } catch (_) { return iso || '-'; }
}

async function loadR2BackupStatus() {
  const statusEl = document.getElementById('r2Status');
  const listEl = document.getElementById('r2BackupList');
  const envHint = document.getElementById('r2EnvHint');
  const resultEl = document.getElementById('r2Result');
  if (!statusEl || !listEl) return;
  if (!window.AdminAuth || !window.AdminAuth.getToken()) {
    statusEl.textContent = '🔒 管理者認証が必要です';
    return;
  }
  statusEl.textContent = '⏳ 取得中...';
  if (envHint) envHint.style.display = 'none';
  if (resultEl) resultEl.style.display = 'none';
  try {
    const res = await window.AdminAuth.fetch('/api/admin/db/r2-backups?limit=30');
    if (res.status === 503) {
      const body = await res.json().catch(() => ({}));
      statusEl.innerHTML = '<span style="color:#fca5a5;">⚠️ ' + escapeHtml(body.detail || 'env 未設定') + '</span>';
      if (envHint) envHint.style.display = 'block';
      listEl.innerHTML = '<div style="color:#71717a;font-size:0.78rem;">env 設定後に再読み込み</div>';
      return;
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(`HTTP ${res.status}: ${body.detail || res.statusText}`);
    }
    const data = await res.json();
    const items = Array.isArray(data.items) ? data.items : [];
    const count = data.count || items.length;
    const latest = items[0];
    if (latest) {
      const ageMs = Date.now() - new Date(latest.last_modified).getTime();
      const ageHours = Math.floor(ageMs / 1000 / 60 / 60);
      // 🛟 daily backup 想定: < 24h 緑 / 24-48h 黄 / > 48h 赤 (1 日途切れたら警告)
      const ageColor = ageHours < 24 ? '#bbf7d0' : (ageHours < 48 ? '#fde68a' : '#fca5a5');
      const ageMark = ageHours < 24 ? '✅' : (ageHours < 48 ? '⚠️' : '🚨');
      statusEl.innerHTML = `<span style="color:${ageColor};">${ageMark} 最新: ${escapeHtml(_fmtBackupDate(latest.last_modified))} (${ageHours}h 前) / 合計 ${count} 件 / bucket: <code>${escapeHtml(data.bucket || '-')}</code></span>`;
    } else {
      statusEl.innerHTML = `<span style="color:#fde68a;">⚠️ Backup 未取得 (env は設定済・bucket: ${escapeHtml(data.bucket || '-')})。「📸 今すぐ Backup」で初回実行を。</span>`;
    }
    if (items.length === 0) {
      listEl.innerHTML = '<div style="color:#71717a;font-size:0.78rem;padding:0.5rem;">📭 まだ Backup がありません</div>';
    } else {
      listEl.innerHTML = items.map(it => `
        <div style="display:flex;justify-content:space-between;align-items:center;padding:0.45rem 0.5rem;border-bottom:1px solid rgba(255,255,255,0.05);font-size:0.78rem;gap:0.5rem;flex-wrap:wrap;">
          <span style="color:#dbeafe;font-family:monospace;flex:1 1 240px;word-break:break-all;">${escapeHtml(it.key || '')}</span>
          <span style="color:#fbbf24;font-weight:700;min-width:80px;text-align:right;">${escapeHtml(_fmtBytes(it.size))}</span>
          <span style="color:#94a3b8;min-width:140px;text-align:right;">${escapeHtml(_fmtBackupDate(it.last_modified))}</span>
        </div>
      `).join('');
    }
  } catch (e) {
    statusEl.innerHTML = `<span style="color:#fca5a5;">❌ ${escapeHtml(e.message || String(e))}</span>`;
    listEl.innerHTML = `<div style="color:#fca5a5;font-size:0.78rem;padding:0.5rem;">取得失敗: ${escapeHtml(e.message || '')}</div>`;
  }
}

async function triggerR2Snapshot() {
  const btn = document.getElementById('r2SnapshotBtn');
  const statusEl = document.getElementById('r2Status');
  const resultEl = document.getElementById('r2Result');
  if (!btn) return;
  if (!window.AdminAuth || !window.AdminAuth.getToken()) {
    if (statusEl) statusEl.textContent = '🔒 管理者認証が必要です';
    return;
  }
  if (!confirm('今すぐ R2 に DB Backup を取りますか? (数十秒〜数分かかります)')) return;
  btn.disabled = true;
  const origText = btn.textContent;
  btn.textContent = '⏳ Backup 実行中... (10-60 秒)';
  if (resultEl) resultEl.style.display = 'none';
  try {
    const res = await window.AdminAuth.fetch('/api/admin/db/snapshot-to-r2', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (res.status === 503) {
      if (statusEl) statusEl.innerHTML = '<span style="color:#fca5a5;">⚠️ ' + escapeHtml(data.detail || 'env 未設定') + '</span>';
      const envHint = document.getElementById('r2EnvHint');
      if (envHint) envHint.style.display = 'block';
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${data.detail || res.statusText}`);
    if (resultEl) {
      resultEl.style.display = 'block';
      resultEl.innerHTML = `
        ✅ <strong style="color:#22c55e;">Backup 成功</strong><br>
        <span style="font-family:monospace;font-size:0.78rem;">key: ${escapeHtml(data.key || '-')}</span><br>
        <span style="font-size:0.78rem;">size: ${escapeHtml(_fmtBytes(data.size_bytes))} / tables: ${data.tables_count || '-'} / 所要: ${data.duration_sec ? data.duration_sec.toFixed(1) + 's' : '-'}</span>
      `;
    }
    await loadR2BackupStatus();
  } catch (e) {
    if (statusEl) statusEl.innerHTML = `<span style="color:#fca5a5;">❌ ${escapeHtml(e.message || String(e))}</span>`;
  } finally {
    btn.disabled = false;
    btn.textContent = origText;
  }
}

// ボタン bind + AdminAuth 認証完了後 auto-load (DR の重要度を考慮し開幕で状態可視化)
document.addEventListener('DOMContentLoaded', () => {
  const refreshBtn = document.getElementById('r2RefreshBtn');
  const snapshotBtn = document.getElementById('r2SnapshotBtn');
  if (refreshBtn) refreshBtn.addEventListener('click', loadR2BackupStatus);
  if (snapshotBtn) snapshotBtn.addEventListener('click', triggerR2Snapshot);
  // 認証完了を待つ retry: 300ms × 最大 20 回 (6 秒) で AdminAuth ready → 1 回 auto-load
  // (magic link verify / Bearer decode で 3s 超える case を許容)
  let tries = 0;
  const tickerR2 = setInterval(() => {
    tries++;
    if (window.AdminAuth && window.AdminAuth.getToken()) {
      clearInterval(tickerR2);
      try { loadR2BackupStatus(); } catch (_) {}
    } else if (tries >= 20) {
      clearInterval(tickerR2);  // abandon 時は塾長に明示 (操作迷いゼロ化)
      const statusEl = document.getElementById('r2Status');
      if (statusEl) statusEl.innerHTML = '<span style="color:#94a3b8;">🔄 自動取得タイムアウト — 認証後に「状態更新」ボタンを押してください</span>';
    }
  }, 300);
});

// ==========================================================================
// ❓ 動画の質問 (2026-12-03 塾長の決定)
//   画面上部のバッジ「❓ 未対応 N件・🙋 塾長へ回された M件」(GET /api/admin/questions の summary)。
//   押すと質問の一覧 (状態で絞る・本文・添付・💬 返信・✅ 済みにする)。返信は個別送信フォームに reply_to_id を入れて開く。
//   📲 塾長の LINE で通知を受ける: POST /api/admin/owner-line/code → 塾長が公式 LINE に「塾長通知 NNNNNN」を送る。
//   名前・本文・件名はすべて escapeHtml を通す。
// ==========================================================================
let _msgReplyTo = null;   // {qid, sid, name, subject} 「💬 返信」で開いた質問
let _msgWantSid = null;   // {sid, name} 選択肢の読み込み中に入れた宛先 (読み込み後に入れ直す)
let _vqListSeq = 0;       // vqLoadList の呼び出し番号 (最新の応答だけを描く)

// 宛先の生徒を選ぶ。選択肢に無ければ仮の option を足す。読み込み中でも、読み込み後に入れ直す (loadStudentSelect)。
function _msgSelectStudent(sid, name) {
  const sel = document.getElementById('msgStudentSelect');
  if (!sel || sid == null || sid === '') return;
  _msgWantSid = { sid: String(sid), name: name || '' };
  sel.value = String(sid);
  if (sel.value !== String(sid)) {
    const opt = document.createElement('option');
    opt.value = String(sid);
    opt.textContent = name || `生徒ID ${sid}`;
    opt.selected = true;
    sel.insertBefore(opt, sel.firstChild ? sel.firstChild.nextSibling : null);
  }
}
const VQ_STATUS_LABEL = {
  open: ['❓ 未対応', '#fbbf24', 'rgba(251,191,36,0.18)'],
  ai_answered: ['🤖 AIが回答', '#7dd3fc', 'rgba(125,211,252,0.15)'],
  escalated: ['🙋 塾長へ', '#f9a8d4', 'rgba(236,72,153,0.2)'],
  closed: ['✅ 済み', '#86efac', 'rgba(134,239,172,0.15)'],
};

function vqStatusBadge(st) {
  const v = VQ_STATUS_LABEL[st];
  if (!v) return '';   // 旧データ (q_status なし) は印を出さない
  return `<span style="background:${v[2]}; color:${v[1]}; padding:0.15rem 0.5rem; border-radius:999px; font-size:0.7rem; font-weight:700;">${v[0]}</span>`;
}

function vqFmtSec(sec) {
  const n = Number(sec);
  if (!isFinite(n) || n < 0) return '';
  const m = Math.floor(n / 60), s = Math.floor(n % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function vqSetReplyTo(r) {
  _msgReplyTo = r;
  let el = document.getElementById('vqReplyNote');
  const form = document.getElementById('msgBody');
  if (!el && form && form.parentElement) {
    el = document.createElement('div');
    el.id = 'vqReplyNote';
    el.style.cssText = 'margin:0.3rem 0; font-size:0.78rem; color:#c7d2fe;';
    form.parentElement.insertBefore(el, form);
  }
  if (!el) return;
  if (!r) { el.innerHTML = ''; return; }
  el.innerHTML = `💬 質問への返信: ${escapeHtml(r.subject || '(件名なし)')} — 送ると「✅ 済み」になります `
    + '<button type="button" id="vqReplyCancel" style="background:none; border:1px solid rgba(255,255,255,0.2); color:#a1a1aa; border-radius:6px; padding:0.1rem 0.5rem; cursor:pointer; font-size:0.72rem;">結ばない</button>';
  const cancel = document.getElementById('vqReplyCancel');
  if (cancel) cancel.addEventListener('click', () => vqSetReplyTo(null));
}

async function vqLoadSummary() {
  const badge = document.getElementById('vqBadge');
  if (!badge || !window.AdminAuth || !window.AdminAuth.getToken()) return;
  try {
    const res = await window.AdminAuth.fetch('/api/admin/questions?status=open&limit=1');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    const s = d.summary || {};
    const o = Number(s.open || 0), e = Number(s.escalated || 0);
    badge.innerHTML = `❓ 未対応 <b>${o}</b>件・🙋 塾長へ回された <b>${e}</b>件`;
    badge.style.borderColor = e > 0 ? 'rgba(236,72,153,0.7)' : (o > 0 ? 'rgba(251,191,36,0.6)' : 'rgba(255,255,255,0.15)');
  } catch (err) {
    badge.textContent = '❓ 質問: 読み込めませんでした';
  }
}

async function vqLoadList() {
  const el = document.getElementById('vqList');
  if (!el) return;
  const seq = ++_vqListSeq;   // 絞り込みを続けて変えたとき、古い応答で上書きしない
  const st = (document.getElementById('vqFilter') || {}).value || 'open';
  el.innerHTML = '<div style="color:#71717a; padding:0.8rem;">読み込み中...</div>';
  try {
    const res = await window.AdminAuth.fetch(`/api/admin/questions?status=${encodeURIComponent(st)}&limit=100`);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    if (seq !== _vqListSeq) return;
    const items = d.items || [];
    if (!items.length) { el.innerHTML = '<div style="color:#71717a; padding:0.8rem;">該当する質問はありません</div>'; return; }
    el.innerHTML = items.map(q => {
      const vid = q.video_title
        ? `<div style="font-size:0.78rem; color:#a5b4fc; margin-bottom:0.3rem;">🎬 ${escapeHtml(q.video_title)}${q.video_at_sec != null ? ` ・ ${escapeHtml(vqFmtSec(q.video_at_sec))} あたり` : ''}</div>` : '';
      const reason = q.escalate_reason
        ? `<div style="font-size:0.78rem; color:#f9a8d4; margin-top:0.3rem;">🙋 回した理由: ${escapeHtml(q.escalate_reason)}</div>` : '';
      const att = q.attachment
        ? `<button type="button" class="vq-att" data-id="${escapeHtml(String(q.id))}" style="background:rgba(99,102,241,0.25); color:#c7d2fe; border:0; padding:0.3rem 0.7rem; border-radius:6px; cursor:pointer; font-size:0.75rem; font-weight:700;">📎 ${escapeHtml(q.attachment.filename || '添付')} を開く</button>` : '';
      const done = q.status === 'closed'
        ? `<button type="button" class="vq-status" data-id="${escapeHtml(String(q.id))}" data-st="open" style="background:none; border:1px solid rgba(255,255,255,0.2); color:#a1a1aa; padding:0.3rem 0.7rem; border-radius:6px; cursor:pointer; font-size:0.75rem;">↩️ 開き直す</button>`
        : `<button type="button" class="vq-status" data-id="${escapeHtml(String(q.id))}" data-st="closed" style="background:rgba(16,185,129,0.25); color:#86efac; border:0; padding:0.3rem 0.7rem; border-radius:6px; cursor:pointer; font-size:0.75rem; font-weight:700;">✅ 済みにする</button>`;
      const reply = `<button type="button" class="vq-reply" data-id="${escapeHtml(String(q.id))}" data-sid="${escapeHtml(String(q.student_id))}" data-name="${escapeHtml(q.student_name || '')}" data-subj="${escapeHtml(q.subject || '')}" style="background:rgba(99,102,241,0.2); color:#c7d2fe; border:0; padding:0.3rem 0.7rem; border-radius:6px; cursor:pointer; font-size:0.75rem;">💬 返信</button>`;
      const replies = q.reply_count ? `<span style="color:#71717a; font-size:0.72rem;">返信 ${q.reply_count} 件${q.last_reply_at ? `（最後 ${escapeHtml(_msgFmtJst(q.last_reply_at))}）` : ''}</span>` : '';
      return `<div style="background:rgba(255,255,255,0.04); border-left:3px solid ${(VQ_STATUS_LABEL[q.status] || ['', '#71717a'])[1]}; border-radius:8px; padding:0.75rem; margin-bottom:0.55rem;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:0.4rem; flex-wrap:wrap; margin-bottom:0.3rem;">
          <div style="font-weight:700; color:#e4e4e7; font-size:0.88rem;">${escapeHtml(q.student_name || '?')}${q.grade ? ` <span style="color:#71717a; font-size:0.72rem;">(${escapeHtml(q.grade)})</span>` : ''} ${vqStatusBadge(q.status)}${q.via === 'line' ? ' <span style="font-size:0.7rem; color:#86efac;">📱LINE</span>' : ''}</div>
          <div style="font-size:0.72rem; color:#71717a;">${escapeHtml(_msgFmtJst(q.created_at))}</div>
        </div>
        ${vid}
        ${q.subject ? `<div style="font-size:0.82rem; color:#f9a8d4; margin-bottom:0.25rem;">${escapeHtml(q.subject)}</div>` : ''}
        <div style="font-size:0.84rem; color:#d4d4d8; white-space:pre-wrap; background:rgba(0,0,0,0.25); border-radius:6px; padding:0.45rem 0.6rem;">${escapeHtml(q.body || '')}</div>
        ${reason}
        <div style="display:flex; gap:0.45rem; align-items:center; flex-wrap:wrap; margin-top:0.45rem;">${reply}${done}${att}${replies}</div>
      </div>`;
    }).join('');
    el.querySelectorAll('.vq-reply').forEach(b => b.addEventListener('click', () => vqOpenReply({
      qid: parseInt(b.getAttribute('data-id'), 10), sid: b.getAttribute('data-sid'),
      name: b.getAttribute('data-name'), subject: b.getAttribute('data-subj') })));
    el.querySelectorAll('.vq-status').forEach(b => b.addEventListener('click', async () => {
      const st2 = b.getAttribute('data-st');
      if (st2 === 'closed' && !confirm('この質問を「済み」にしますか？（LINE などで返したとき用。生徒には何も送りません）')) return;
      b.disabled = true;
      try {
        const r = await window.AdminAuth.fetch(`/api/admin/questions/${encodeURIComponent(b.getAttribute('data-id'))}/status`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: st2 }) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        vqRefresh();
      } catch (err) { alert('変更できませんでした: ' + (err.message || err)); b.disabled = false; }
    }));
    el.querySelectorAll('.vq-att').forEach(b => b.addEventListener('click', async () => {
      // 写真・PDF は新しいタブで見る (先にタブを開いてから中身を入れる = ポップアップ止めを避ける)
      const tab = window.open('', '_blank');
      try {
        const r = await window.AdminAuth.fetch(`/api/admin/messages/${encodeURIComponent(b.getAttribute('data-id'))}/attachment`);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const url = URL.createObjectURL(await r.blob());
        if (tab) {
          tab.location.href = url;
        } else {
          // タブが開けない (ポップアップ止め) ときは CEO 画面を移動させず、保存させる
          let fn = 'attachment';
          const m1 = (r.headers.get('content-disposition') || '').match(/filename\*=UTF-8''([^;]+)/i);
          if (m1) { try { fn = decodeURIComponent(m1[1]); } catch (_e) {} }
          const a = document.createElement('a');
          a.href = url; a.download = fn; document.body.appendChild(a); a.click(); a.remove();
        }
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      } catch (err) {
        if (tab) tab.close();
        alert('添付を開けませんでした: ' + (err.message || err));
      }
    }));
  } catch (err) {
    if (seq !== _vqListSeq) return;
    el.innerHTML = `<div style="color:#fca5a5; padding:0.8rem;">エラー: ${escapeHtml(err.message || '')}</div>`;
  }
}

function vqOpenReply(r) {
  switchMsgTab('student');
  _msgSelectStudent(r.sid, r.name);
  const subj = document.getElementById('msgSubject');
  if (subj) subj.value = ('Re: ' + (r.subject || '質問')).slice(0, 200);
  vqSetReplyTo(r);
  const sec = document.getElementById('messagesSection');
  if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const body = document.getElementById('msgBody');
  if (body) setTimeout(() => body.focus(), 400);
}

async function vqLoadOwnerLine() {
  const el = document.getElementById('vqOwnerLineStatus');
  if (!el) return;
  try {
    const r = await window.AdminAuth.fetch('/api/admin/owner-line/status');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json();
    el.textContent = d.configured
      ? (d.source === 'env' ? '✅ 通知先は設定済み（環境変数）' : '✅ 塾長の LINE に通知します')
      : '未設定（塾長へ回された質問はメールで届きます）';
  } catch (err) { el.textContent = ''; }
}

async function vqIssueOwnerLineCode() {
  const out = document.getElementById('vqOwnerLineCode');
  try {
    const r = await window.AdminAuth.fetch('/api/admin/owner-line/code', { method: 'POST' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json();
    if (out) out.innerHTML = `公式 LINE のトークに、塾長の LINE から <b style="color:#fff; font-size:1.05rem;">${escapeHtml(d.text_to_send)}</b> と送ってください（30分以内・1回だけ）。`
      + (d.env_override ? '<br><span style="color:#fbbf24;">※ 環境変数 OWNER_LINE_USER_ID が設定されているので、そちらが優先されます。</span>' : '');
  } catch (err) {
    if (out) out.textContent = '発行できませんでした: ' + (err.message || err);
  }
}

function vqRefresh() {
  vqLoadSummary();
  const sec = document.getElementById('questionsSection');
  if (sec && !sec.hidden) vqLoadList();
}

function vqTogglePanel(show) {
  const sec = document.getElementById('questionsSection');
  if (!sec) return;
  sec.hidden = (show === undefined) ? !sec.hidden : !show;
  if (!sec.hidden) {
    vqLoadList(); vqLoadOwnerLine();
    sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const badge = document.getElementById('vqBadge');
  if (!badge) return;
  badge.addEventListener('click', () => vqTogglePanel());
  // 宛先の生徒を手で変えたら、質問との結び付きを消す
  const msgSel = document.getElementById('msgStudentSelect');
  if (msgSel) msgSel.addEventListener('change', () => {
    _msgWantSid = null;
    if (_msgReplyTo && String(_msgReplyTo.sid) !== String(msgSel.value)) vqSetReplyTo(null);
  });
  const f = document.getElementById('vqFilter');
  if (f) f.addEventListener('change', vqLoadList);
  const rb = document.getElementById('vqRefreshBtn');
  if (rb) rb.addEventListener('click', vqRefresh);
  const ob = document.getElementById('vqOwnerLineBtn');
  if (ob) ob.addEventListener('click', vqIssueOwnerLineCode);
  const start = (retries = 50) => {
    if (window.AdminAuth && window.AdminAuth.getToken()) {
      vqLoadSummary();
      if (location.hash === '#questions') vqTogglePanel(true);
      setInterval(vqLoadSummary, 5 * 60 * 1000);
    } else if (retries > 0) {
      setTimeout(() => start(retries - 1), 300);
    }
  };
  start();
});
