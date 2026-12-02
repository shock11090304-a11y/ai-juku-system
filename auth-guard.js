/**
 * 認証ガード - index.html / mypage.html / textbook-generator.html など
 * ログイン必須ページの <head> で読み込むと、未ログイン時に login.html へ
 * 自動リダイレクトする。
 *
 * 【設計】
 *  - セッションはマジックリンクで発行された HMAC-SHA256 署名トークン
 *  - localStorage.ai_juku_session_token に保存
 *  - 検証: localStorage の expires_at を先にチェック（通信不要の高速パス）
 *  - 本物の検証は /api/auth/me で backend が署名を確認。ここでの expires_at は
 *    UI 用のヒントにすぎず、サーバー側で常に再検証されるため改ざん耐性あり。
 *  - 各 fetch で Authorization: Bearer <token> を自動付与するヘルパも公開
 *  - 2026-10-18: 在籍中の生徒は使っているあいだ自動で延長される (/api/auth/me の renewed を
 *    storeRenewedSession がログインと同じキーに保存。残りが 15 日を切ったときだけサーバが返す)
 */
(function () {
  const SESSION_TOKEN_KEY = 'ai_juku_session_token';
  const SESSION_EXPIRES_KEY = 'ai_juku_session_expires';
  const SESSION_STUDENT_KEY = 'ai_juku_session_student';

  function getBackendUrl() {
    return (window.location.origin.includes(':8090')) ? 'http://localhost:8000' : window.location.origin;
  }

  // 表示用ポインタのキー (氏名/学習データの「現在の生徒」を指す別系統)
  const CURRENT_STUDENT_KEY = 'ai_juku_current_student';
  const STUDENTS_LIST_KEY = 'ai_juku_students';
  const ALT_CURRENT_KEY = 'aj_current_student_id'; // vocab/mock-exam が読む別キー

  function clearSession() {
    localStorage.removeItem(SESSION_TOKEN_KEY);
    localStorage.removeItem(SESSION_EXPIRES_KEY);
    localStorage.removeItem(SESSION_STUDENT_KEY);
    // 🔑 2026-06-14 [trust-identity] 表示ポインタも必ず消す。残すと、ログアウト後や
    //   別生徒が同端末でログインする前の一瞬に、古いポインタで別生徒の氏名/学習データを
    //   表示してしまう (ある生徒の画面に別の生徒の氏名が出た事故の構造的原因)。再ログイン時は各経路が
    //   session_student から再構築するため削除して実害なし。
    localStorage.removeItem(CURRENT_STUDENT_KEY);
    localStorage.removeItem(STUDENTS_LIST_KEY);
    localStorage.removeItem(ALT_CURRENT_KEY);
    // 🛡️ 2026-06-18 [cross-student-cache-guard] per-student のローカル学習キャッシュも消す。
    //   残すとログアウト→別生徒ログイン時に前生徒のチャット/統計/問題履歴/活動/カリキュラムが
    //   漏れる (cache-purge.js の guardPerStudentCaches と対。こちらは logout/無効セッション
    //   経路を担保する)。キー一覧は cache-purge.js が単一ソース。
    //   ⚠️ fallback リテラルは cache-purge.js を読まないページ (kyoto2025-*.html /
    //   todai2025-*.html) 用。新キー追加時は cache-purge.js の配列とここの両方を更新する。
    var perStudentKeys = (window.AI_JUKU_PER_STUDENT_CACHE_KEYS && window.AI_JUKU_PER_STUDENT_CACHE_KEYS.length)
      ? window.AI_JUKU_PER_STUDENT_CACHE_KEYS
      : ['ai_juku_chat_history', 'ai_juku_stats', 'ai_juku_problem_history', 'ai_juku_activity',
        'ai_juku_last_curriculum', 'ai_juku_students', 'ai_juku_current_student',
        // 2026-07-21 [xstudent-batch2] cache-purge.js 側の配列と対で追加 (両方更新が掟)
        'ai_juku_email_log', 'ai_juku_support_tickets', 'ai_juku_session_stats_v1',
        'ai_juku_problem_stats_v1', 'ai_juku_problem_sessions', 'ai_juku_vocab_progress',
        'ai_juku_question_issues'];
    // ⚠️ 生徒スコープ付きの ee_curriculum_v1__<生徒ID> は **絶対に消さない**。サーバに正が無く、
    //   ログアウトのたびに消すと本人が自分の学習プランと週チェックを復元不能に失う。
    //   別生徒からはキーが違うので読めない = 破棄しなくても漏洩は閉じている。
    // 🔑 2026-07-21 [xstudent-batch2] ai_juku_cache_owner_sid はログアウトで **消さない** (tombstone)。
    //   消すと「A がログアウト → B が初ログイン」の瞬間に持ち主証拠が無くなり、migrateLegacyKey の
    //   単一持ち主ヒューリスティックが旧グローバルキー (exam-prep/referral 等) を B に相続させて
    //   しまう (review 実証: B に A の学校名/紹介コードが出た)。残しておけば owner≠新sid の証拠に
    //   なって隔離へ回る。同一生徒の再ログインは owner一致で今までどおり何も壊れない
    perStudentKeys.forEach(function (k) {
      try { localStorage.removeItem(k); } catch (_) {}
    });
    // ⚠️ 旧グローバルキー (ee_curriculum_v1 / ai_juku_eng_exam_history) はここでは **触らない**。
    //   サーバに正が無いデータで、持ち主の振り分けは次のログイン時に cache-purge.js の
    //   migrateLegacyKey が行う (引き継ぎ or 隔離)。ログアウト時に消すと、cache-purge.js を
    //   読まない9ページ (kyoto2025-*/todai2025-*) 経由で唯一のコピーを失う。
    // 🚪 2026-07-18 [magic-reload-race] auth.html の magic token 退避 (sessionStorage・literal は
    //   auth.html の PENDING_T_KEY と一致必須)。verify 中断で残った退避が、ログアウト後に同タブで
    //   auth.html を開いた際の静かな再ログインになるため、ログアウト/セッション破棄時に必ず消す。
    try { sessionStorage.removeItem('ai_juku_pending_magic_t'); } catch (_e) {}
  }

  // 🔑 2026-06-14 [trust-identity] サーバ検証済みの本人を全表示ポインタに固定する。
  //   auth-guard.js を読む全ページで「画面に出る生徒 = ログイン本人」を保証する中核処理。
  //   /api/auth/me (HMAC トークンの student_id をサーバが検証) の結果のみを権威ソースにする。
  function applyVerifiedStudent(student) {
    if (!student || student.id == null) return;
    try {
      localStorage.setItem(SESSION_STUDENT_KEY, JSON.stringify(student));
      localStorage.setItem(CURRENT_STUDENT_KEY, JSON.stringify(student.id));
      localStorage.setItem(ALT_CURRENT_KEY, String(student.id));
      let list = [];
      try { const raw = localStorage.getItem(STUDENTS_LIST_KEY); list = raw ? JSON.parse(raw) : []; } catch (e) { list = []; }
      if (!Array.isArray(list)) list = [];
      const i = list.findIndex(s => s && s.id === student.id);
      if (i >= 0) list[i] = Object.assign({}, list[i], student); // name まで本人で上書き
      else list.push(student);
      localStorage.setItem(STUDENTS_LIST_KEY, JSON.stringify(list));
    } catch (e) { /* localStorage 不可でも認証は継続 */ }
  }

  function redirectToLogin(reason) {
    const here = window.location.pathname + window.location.search;
    const params = new URLSearchParams();
    if (here && here !== '/login.html') params.set('redirect', here);
    if (reason) params.set('reason', reason);
    window.location.replace('login.html' + (params.toString() ? '?' + params.toString() : ''));
  }

  // 🍪 2026-12-02 Safari の「すべての Cookie をブロック」などで端末に保存できないと、localStorage に
  //   触れただけで SecurityError になり、ページの読み込みが止まっていた (JS エラー通知 10件/5分・
  //   iPhone 1台)。読むだけで確かめる (書き込みで確かめると、保存がいっぱいの端末を誤って締め出す)。
  function storageUsable() {
    try {
      localStorage.getItem(SESSION_TOKEN_KEY);
      return true;
    } catch (e) {
      return false;
    }
  }

  // 保存できない端末では、ログインへ送っても同じところで止まる (login.html も保存を使う) ため、
  // その場で設定の直し方を出し、ページの残りの読み込み (保存を使う各スクリプト) を止める。
  function showStorageBlockedGuide() {
    try { window.stop(); } catch (_e) {}
    var html = '<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
      + '<title>ブラウザの設定をご確認ください | トリリオン英語塾</title></head>'
      + '<body style="margin:0;background:#f6f7fb;font-family:-apple-system,BlinkMacSystemFont,\'Hiragino Sans\',sans-serif;color:#1d2440;">'
      + '<div style="max-width:560px;margin:0 auto;padding:32px 20px;line-height:1.8;">'
      + '<h1 style="font-size:20px;margin:0 0 16px;">ブラウザの設定で、ログインできない状態になっています</h1>'
      + '<p style="margin:0 0 16px;">このブラウザは、ログインの情報を保存しない設定になっています。設定を変えると、ログインできるようになります。</p>'
      + '<div style="background:#fff;border-radius:12px;padding:16px 18px;margin:0 0 16px;">'
      + '<p style="margin:0 0 8px;font-weight:bold;">iPhone・iPad（Safari）の場合</p>'
      + '<ol style="margin:0;padding-left:1.4em;">'
      + '<li>「設定」アプリ →「アプリ」→「Safari」を開く（iOS 17 以前は「設定」→「Safari」）</li>'
      + '<li>画面を下へ進み、「プライバシーとセキュリティ」の中の「すべての Cookie をブロック」をオフにする</li>'
      + '<li>このページを開き直す</li>'
      + '</ol></div>'
      + '<div style="background:#fff;border-radius:12px;padding:16px 18px;margin:0 0 16px;">'
      + '<p style="margin:0 0 8px;font-weight:bold;">LINE から開いた場合</p>'
      + '<p style="margin:0;">右上（または右下）のメニューから「Safari で開く」「ブラウザで開く」を選んでください。</p>'
      + '</div>'
      + '<div style="background:#fff;border-radius:12px;padding:16px 18px;margin:0 0 16px;">'
      + '<p style="margin:0 0 8px;font-weight:bold;">Android・パソコンの場合</p>'
      + '<p style="margin:0;">ブラウザの設定で、このサイトの Cookie とサイトデータを許可してください。</p>'
      + '</div>'
      + '<p style="margin:0;font-size:14px;color:#5e6478;">それでも開けないときは、公式LINE でお知らせください。</p>'
      + '</div></body>';
    var paint = function () {
      try { document.documentElement.innerHTML = html; } catch (_e) {}
    };
    paint();
    // 読み込みの途中で書き換えたときに、あとから body が足されて上書きされないよう、もう一度描く
    try { document.addEventListener('DOMContentLoaded', paint); } catch (_e) {}
  }

  function getSessionToken() {
    try {
      return localStorage.getItem(SESSION_TOKEN_KEY);
    } catch (e) {
      return null;
    }
  }

  function isLocalExpired() {
    let exp = 0;
    try { exp = parseInt(localStorage.getItem(SESSION_EXPIRES_KEY) || '0', 10); } catch (e) { exp = 0; }
    if (!exp) return true;
    return Math.floor(Date.now() / 1000) >= exp;
  }

  // 🔁 2026-10-18 ログインの自動延長: /api/auth/me が renewed = {token, expires_at} を返したら
  //   (在籍中の生徒で、残りが 15 日を切ったときだけサーバが返す)、ログインと同じキー・同じ形
  //   (トークン文字列 / epoch 秒の文字列) で置き換える。置き換えるのは、問い合わせに使ったトークンが
  //   今も保存されていて、新しい期限の方が先のときだけ (応答待ちの間にログアウト・別の生徒でログイン
  //   していたら触らない)。保存できない端末では今のトークンのまま (期限までは使える)。トークンはログに出さない。
  function storeRenewedSession(sentToken, renewed) {
    if (!renewed || typeof renewed.token !== 'string' || !renewed.token) return false;
    const exp = parseInt(renewed.expires_at, 10);
    if (!exp || exp <= Math.floor(Date.now() / 1000)) return false;
    try {
      if (localStorage.getItem(SESSION_TOKEN_KEY) !== sentToken) return false;
      const cur = parseInt(localStorage.getItem(SESSION_EXPIRES_KEY) || '0', 10);
      if (cur && exp <= cur) return false;
      localStorage.setItem(SESSION_TOKEN_KEY, renewed.token);
      localStorage.setItem(SESSION_EXPIRES_KEY, String(exp));
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * 認証済み fetch。通常の fetch と同じシグネチャだが、自動で
   * Authorization ヘッダを付与し、401 応答時に login.html へリダイレクトする。
   */
  async function authFetch(input, init = {}) {
    const token = getSessionToken();
    const headers = new Headers(init.headers || {});
    if (token) headers.set('Authorization', 'Bearer ' + token);
    const res = await fetch(input, { ...init, headers });
    if (res.status === 401) {
      clearSession();
      redirectToLogin('session_expired');
      throw new Error('Session expired');
    }
    return res;
  }

  /**
   * ページロード時の認証ガード。ローカルの token/expires を先に確認し、
   * 有効そうなら非同期で /api/auth/me に裏取りに行く。裏取り失敗時のみ
   * セッションを破棄してログインへ誘導する。
   */
  async function enforceAuth() {
    // 🧒 塾長プレビュー (2026-06-04): ?preview_mode=chugaku|shougaku|kosei が付いていれば認証を要求せず
    //   器のみ描画する (実データは backend が token 無しリクエストを全て 401 で弾くため漏洩ゼロ)。
    //   ※ student-mode.js は未読込の可能性があるため、ここで自前ホワイトリスト判定する。
    try {
      const _pm = new URLSearchParams(window.location.search).get('preview_mode');
      if (_pm === 'chugaku' || _pm === 'shougaku' || _pm === 'kosei') return;
    } catch (_e) { /* URL 解析失敗時は通常の認証フローへ */ }
    if (!storageUsable()) {
      showStorageBlockedGuide();
      return;
    }
    const token = getSessionToken();
    if (!token || isLocalExpired()) {
      redirectToLogin('no_session');
      return;
    }
    try {
      const res = await fetch(getBackendUrl() + '/api/auth/me', {
        headers: { 'Authorization': 'Bearer ' + token }
      });
      // 🚨 2026-05-13 塾長指示「学習管理が絶対に消えない」: 401/403 (= 認証失敗) のみ login redirect
      // 5xx (= サーバ一時障害) や 429 (= rate limit) はローカル session で継続表示 (画面消失防止)
      if (res.status === 401 || res.status === 403) {
        clearSession();
        redirectToLogin('invalid_session');
        return;
      }
      if (!res.ok) {
        // 5xx / 429 / その他: 一時的エラーとしてローカル session で継続 (画面ごと消えない)
        console.warn('auth-guard: /api/auth/me status=' + res.status + ' (transient) - keeping local session');
        return;
      }
      const data = await res.json();
      if (data && data.student) {
        // 🔑 サーバ検証済み本人を全表示ポインタに固定 (session_student だけでなく
        //   current_student / students / aj_current_student_id まで本人へ揃える)
        applyVerifiedStudent(data.student);
        // 🔁 2026-10-18 ログインの自動延長 (サーバが renewed を返したときだけ置き換わる・使える生徒だけ)
        if (data.renewed && data.student.entitled !== false) storeRenewedSession(token, data.renewed);
        // 🚪 2026-06-19 [login-allow-inactive] 方針A: 体験切れ/未契約 (entitled===false) は
        //   ログインへ飛ばさず「継続登録(再開)」画面へ誘導する。upgrade.html / checkout 系は
        //   auth-guard を読まないのでループしない。entitled が未定義(旧backend等)なら従来通り通す
        //   (active を誤って締め出さない安全側)。有料機能のアクセスは各APIの厳格ゲートが担保。
        if (data.student.entitled === false) {
          // 🛡️ [影dup統合 2026-07-15] 重複統合で退役した旧アカウントの残留セッション:
          //   継続登録(課金)画面ではなく再ログインへ流す。本人の正アカウントは別に生きているため、
          //   upgrade.html を出すと退役アカウントへの誤課金事故になり得る (実例あり)。
          //   再ログインすれば email/student_email 照合で正アカウントに入れる。
          if (data.student.account_merged === true) {
            clearSession();
            redirectToLogin('account_merged');
            return;
          }
          var _path = (window.location.pathname || '');
          if (!/\/(upgrade|checkout|checkout-success|checkout-cancel|login)\.html$/.test(_path)) {
            window.location.replace('upgrade.html?reason=resubscribe');
          }
          return;
        }
      }
    } catch (e) {
      // ネットワークエラー時はローカル値を信用して続行（オフライン耐性）。
      // サーバ到達可能になり次第、次の authFetch で再検証される。
      console.warn('auth-guard: /api/auth/me failed, continuing with local session:', e);
    }
  }

  function logout() {
    clearSession();
    window.location.href = 'login.html';
  }

  // グローバル公開（他スクリプトから使えるように）
  window.AuthGuard = {
    getToken: getSessionToken,
    getStudent: () => {
      try {
        const raw = localStorage.getItem(SESSION_STUDENT_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch { return null; }
    },
    authFetch,
    logout,
    clearSession,
  };

  // ページロード時に即時実行（DOMContentLoaded を待たない: 未認証ページをフラッシュ表示しない）
  enforceAuth();
})();
