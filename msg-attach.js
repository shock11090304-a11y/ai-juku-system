/* 📎 msg-attach.js — 塾長へのメッセージに付ける写真・ファイルの下ごしらえと送信 (ES5)
 *
 * 2026-12-18 塾長「調べて直す」: 定着度テストの解答用紙を写真で送ろうとした生徒 (iPhone) が、何度送っても失敗した。
 *   本番のログ: POST /api/student/messages/send が 502 / 499 で 4 回失敗し、サーバに届いたのは本文の途中まで (0.1〜1.8MB)。
 *   原因 = 写真を縮めずに base64 にして、Vercel の中継 (/api/:path* の rewrite) を通して送っていた。中継は大きな本文を
 *   ゆっくりしか通さず (実測 35〜390 KB/秒)、1〜1.5MB を超えると ROUTER_EXTERNAL_TARGET_ERROR (502) で切る。
 *   Railway に直接送れば 6MB でも 1 秒かからない。
 * 直し方 (塾生アプリ class.html とマイページ mypage.js の両方がこの 1 か所を使う):
 *   ① 写真は送る前に長辺 1600px・JPEG 品質 0.85 に縮める (答案の字が読める大きさ。ふつう 200〜600KB)。
 *      読めない写真 (古い端末の HEIC など) は、10MB 以下ならそのまま送る。
 *   ② 添付つきは Railway に直接送る (届くかは先に GET /api/health で確かめ、届かなければ今までどおり同じオリジン)。
 *   ③ 失敗したら、生徒に分かる日本語で理由と次の一手を出す (errorText)。
 * PDF・Word などは今までどおりそのまま送る (10MB まで)。サーバの許可一覧は server/main.py の _MSG_ATTACHMENT_ALLOWED_MIMES。
 */
(function (root) {
  'use strict';

  var RAILWAY_BASE = 'https://ai-juku-api-production.up.railway.app';
  var MAX_BYTES = 10 * 1024 * 1024;          // サーバの上限 (_MSG_ATTACHMENT_MAX_BYTES) と同じ
  var RAW_IMAGE_MAX_BYTES = 50 * 1024 * 1024; // 縮める前の写真はここまで受ける (縮めた後で 10MB を見る)
  var IMAGE_MAX_SIDE = 1600;
  var IMAGE_QUALITY = 0.85;
  var IMAGE_TARGET_BYTES = 3 * 1024 * 1024;   // これを超えたら一段小さく縮め直す
  var RELAY_TARGET_BYTES = 350 * 1024;        // Vercel の中継で送るときの上限 (実測で 0.5〜0.9MB は 2〜20 秒・1MB で 502 があった)
  var DECODE_TIMEOUT_MS = 30000;              // 写真の読み込みが返ってこないときの打ち切り
  var PROBE_FAIL_FORGET_MS = 60000;           // 到達確認の失敗は 60 秒で忘れて、次の送信で確かめ直す
  var PROBE_MS = 5000;
  var SEND_TIMEOUT_MS = 120000;

  // サーバの許可一覧 (_MSG_ATTACHMENT_ALLOWED_MIMES) と同じ
  var ALLOWED = {
    'image/jpeg': 1, 'image/png': 1, 'image/heic': 1, 'image/webp': 1, 'image/gif': 1,
    'application/pdf': 1,
    'application/msword': 1,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 1,
    'application/vnd.ms-excel': 1,
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 1,
    'application/vnd.ms-powerpoint': 1,
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 1,
    'text/plain': 1, 'text/csv': 1
  };
  var EXT_MIME = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heic',
    webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf',
    doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    txt: 'text/plain', csv: 'text/csv'
  };

  function fileExt(name) {
    var m = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
    return m ? m[1].toLowerCase() : '';
  }

  // 形式を決める。type が空・別名 (image/jpg・image/heif) でも拡張子で補う。分からなければ ''。
  function guessMime(file) {
    var t = String((file && file.type) || '').toLowerCase().split(';')[0].trim();
    if (t === 'image/jpg' || t === 'image/pjpeg') t = 'image/jpeg';
    if (t === 'image/heif' || t === 'image/heic-sequence' || t === 'image/heif-sequence') t = 'image/heic';
    var byExt = EXT_MIME[fileExt(file && file.name)] || '';
    // .csv / .txt は端末によって type が application/vnd.ms-excel などになる (中身は文字) → 拡張子を優先
    if (byExt === 'text/csv' || byExt === 'text/plain') return byExt;
    if (ALLOWED[t]) return t;
    if (byExt) return byExt;
    // 拡張子も無いが画像だと分かっている (端末が付けた image/xxx) → 縮めて JPEG にできれば送れる
    if (t.indexOf('image/') === 0) return t;
    return '';
  }

  function isImageMime(m) { return String(m || '').indexOf('image/') === 0; }

  function mb(n) { return (n / 1024 / 1024).toFixed(1); }

  function readAsDataURL(file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result || '')); };
      r.onerror = function () { reject(err('ファイルを読み込めませんでした。もう一度選ぶか、スクリーンショットにして送ってください。')); };
      r.readAsDataURL(file);
    });
  }

  function loadImage(file) {
    return new Promise(function (resolve, reject) {
      var url = null;
      try { url = (root.URL && root.URL.createObjectURL) ? root.URL.createObjectURL(file) : null; } catch (e) { url = null; }
      var img = new Image();
      var timer = setTimeout(function () { done(); reject(new Error('decode')); }, DECODE_TIMEOUT_MS);
      var done = function () { clearTimeout(timer); if (url) { try { root.URL.revokeObjectURL(url); } catch (e) {} url = null; } };
      img.onload = function () { done(); resolve(img); };
      img.onerror = function () { done(); reject(new Error('decode')); };
      if (url) { img.src = url; return; }
      readAsDataURL(file).then(function (d) { img.src = d; }, reject);
    });
  }

  function toJpegDataUrl(img, maxSide, quality) {
    var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
    if (!iw || !ih) throw new Error('decode');
    var ratio = Math.min(1, maxSide / Math.max(iw, ih));
    var w = Math.max(1, Math.round(iw * ratio)), h = Math.max(1, Math.round(ih * ratio));
    var canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    var ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('decode');
    ctx.fillStyle = '#fff';            // 透過 PNG の背景を白に (JPEG は透過を持てない)
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    var d = canvas.toDataURL('image/jpeg', quality);
    canvas.width = 0; canvas.height = 0; // iPhone の canvas のメモリをすぐ返す
    if (String(d).indexOf('data:image/jpeg') !== 0) throw new Error('decode');
    return d;
  }

  function b64Bytes(b64) {
    var n = b64.length, pad = 0;
    if (n && b64.charAt(n - 1) === '=') pad++;
    if (n > 1 && b64.charAt(n - 2) === '=') pad++;
    return Math.floor(n * 3 / 4) - pad;
  }

  // ファイル名は本体を 150 字に切ってから拡張子を付ける (サーバは 200 字で切るので、長い名前だと拡張子が消えていた)
  function trimName(name, ext) {
    var n = String(name || '');
    var m = /\.([A-Za-z0-9]+)$/.exec(n);
    var base = m ? n.slice(0, m.index) : n;
    var e = ext || (m ? m[1] : '');
    base = base.slice(0, 150) || 'file';
    return e ? (base + '.' + e) : base;
  }
  function jpegName(name) { return trimName(name || 'photo', 'jpg'); }

  function err(msg) { var e = new Error(msg); e.userFacing = true; return e; }

  /* 添付を送れる形にする。戻り値 {filename, mime, data_b64, size, original_size, compressed}。
   * opts.allowed = 受ける形式 ({mime: 1})。省くとサーバの許可一覧全部。opts.onStatus(text) = 途中の表示 (任意)。 */
  function prepare(file, opts) {
    opts = opts || {};
    var allowed = opts.allowed || ALLOWED;
    if (!file) return Promise.resolve(null);
    if (!file.size) {
      return Promise.reject(err('ファイルの中身が空でした（iCloud などから読み込みきれていない可能性があります）。もう一度選び直してください。'));
    }
    // opts.viaRelay = 同じオリジン (Vercel の中継) で送るとき。中継は本文 1MB 前後で切れるので、もっと小さくする
    var target = opts.viaRelay ? RELAY_TARGET_BYTES : IMAGE_TARGET_BYTES;
    var mime = guessMime(file);
    var image = isImageMime(mime);
    if (!mime || (!image && !allowed[mime])) {
      return Promise.reject(err(opts.unsupportedText || 'この形式のファイルは送れません。写真か PDF にして送ってください。'));
    }
    if (image && mime !== 'image/gif') {
      if (file.size > RAW_IMAGE_MAX_BYTES) {
        return Promise.reject(err('写真が大きすぎます（' + mb(file.size) + 'MB）。撮り直すか、スクリーンショットにして送ってください。'));
      }
      if (opts.onStatus) { try { opts.onStatus('写真を小さくしています…'); } catch (e) {} }
      return loadImage(file).then(function (img) {
        var steps = [[IMAGE_MAX_SIDE, IMAGE_QUALITY], [1280, 0.8], [1024, 0.72]];
        var b64 = '';
        for (var i = 0; i < steps.length; i++) {
          b64 = toJpegDataUrl(img, steps[i][0], steps[i][1]).split(',')[1] || '';
          if (b64 && b64.length <= target * 4 / 3) break;
        }
        if (!b64) throw new Error('decode');
        return { filename: jpegName(file.name), mime: 'image/jpeg', data_b64: b64, size: b64Bytes(b64),
                 original_size: file.size, compressed: true };
      }).catch(function () {
        // 縮められなかった (この端末で開けない形式)。許可されている形式で 10MB 以下なら、そのまま送る
        if (allowed[mime] && file.size <= (opts.viaRelay ? RELAY_TARGET_BYTES : MAX_BYTES)) return raw(file, mime);
        throw err('この写真を読み込めませんでした。写真アプリでスクリーンショットを撮って、その画像を送ってください。');
      });
    }
    if (!allowed[mime]) return Promise.reject(err(opts.unsupportedText || 'この形式のファイルは送れません。'));
    if (file.size > MAX_BYTES) {
      return Promise.reject(err('ファイルが大きすぎます（' + mb(file.size) + 'MB・上限 10MB）。'));
    }
    if (opts.viaRelay && file.size > RELAY_TARGET_BYTES) {
      return Promise.reject(err('いまの通信では大きいファイルを送れません（' + mb(file.size) + 'MB）。写真ならスクリーンショットにして、もう一度送ってください。'));
    }
    return raw(file, mime);
  }

  function raw(file, mime) {
    return readAsDataURL(file).then(function (d) {
      var b64 = d.split(',')[1] || '';
      if (!b64 && file.size > 0) throw err('ファイルを読み込めませんでした。もう一度選び直してください。');
      return { filename: trimName(file.name || 'file'), mime: mime, data_b64: b64, size: file.size,
               original_size: file.size, compressed: false };
    });
  }

  // 🛰 Railway に直接届くか (GET /api/health・ヘッダなし = preflight なし・5 秒)。届かなければ sameOrigin。ページの間覚える。
  var _probe = null, _probeFailedAt = 0;
  function pickBase(sameOrigin) {
    var host = (root.location && root.location.hostname) || '';
    var isProd = /(^|\.)trillion-ai-juku\.com$/.test(host) || /\.vercel\.app$/.test(host);
    if (!isProd) return Promise.resolve(sameOrigin);
    if (_probe && _probeFailedAt && (Date.now() - _probeFailedAt) > PROBE_FAIL_FORGET_MS) { _probe = null; _probeFailedAt = 0; }
    if (!_probe) {
      _probe = new Promise(function (resolve) {
        var c = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        var fail = function () { _probeFailedAt = Date.now(); resolve(sameOrigin); };
        var t = setTimeout(function () { if (c) c.abort(); fail(); }, PROBE_MS);
        fetch(RAILWAY_BASE + '/api/health', c ? { cache: 'no-store', signal: c.signal } : { cache: 'no-store' })
          .then(function (r) { clearTimeout(t); if (r && r.ok) resolve(RAILWAY_BASE); else fail(); },
                function () { clearTimeout(t); fail(); });
      });
    }
    return _probe;
  }

  /* JSON を POST する (添付つきの送信用)。成功なら応答の JSON、失敗なら Error (status・detail・timeout つき)。
   * Railway 直がすぐ (10 秒以内に) 通信エラーになったときだけ、同じオリジンで 1 回やり直す (送る前の失敗なので二重にならない)。 */
  function postJson(path, body, o) {
    o = o || {};
    var sameOrigin = o.sameOrigin || ((root.location && root.location.origin) || '');
    var headers = { 'Content-Type': 'application/json' };
    if (o.token) headers.Authorization = 'Bearer ' + o.token;
    var payload = JSON.stringify(body);
    return pickBase(sameOrigin).then(function (base) {
      var t0 = Date.now();
      function once(b) {
        var c = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        var timer = c ? setTimeout(function () { c.abort(); }, o.timeoutMs || SEND_TIMEOUT_MS) : null;
        return fetch(b + path, { method: 'POST', headers: headers, body: payload, signal: c ? c.signal : undefined })
          .then(function (res) { if (timer) clearTimeout(timer); return res; },
                function (e) {
                  if (timer) clearTimeout(timer);
                  if (c && c.signal.aborted) { var te = new Error('timeout'); te.status = 0; te.timeout = true; throw te; }
                  e.status = 0; throw e;
                });
      }
      return once(base).catch(function (e) {
        // ★送る前の失敗 (DNS・TLS・CORS) を想定。応答だけが途中で切れた場合は二重になりうるが、10 秒以内に限って許す
        if (base !== sameOrigin && !e.timeout && (Date.now() - t0) < 10000 && payload.length <= RELAY_TARGET_BYTES * 4 / 3 + 20000) return once(sameOrigin);
        throw e;
      }).then(function (res) {
        if (res.ok) return res.json();
        return res.json().then(function (j) { return j; }, function () { return null; }).then(function (j) {
          var d = j && j.detail;
          var e = new Error(typeof d === 'string' && d ? d : ('HTTP ' + res.status));
          e.status = res.status; e.detail = d;
          throw e;
        });
      });
    });
  }

  // 失敗を生徒に分かる日本語にする (メッセージ送信用)
  function errorText(e) {
    if (!e) return '送れませんでした。もう一度送ってください。';
    if (e.userFacing) return e.message;
    var s = Number(e.status || 0);
    var d = (typeof e.detail === 'string' && e.detail) ? e.detail : '';
    // 時間切れ・通信の失敗は「サーバには届いたが返事だけ届かなかった」こともある → 二重に送らないよう一覧を見てもらう
    if (e.timeout) return '時間がかかりすぎて、送れたか確かめられませんでした。下のやりとりに📎付きで出ていれば届いています。出ていなければ、電波のよい所でもう一度送ってください。';
    if (s === 401) return 'ログインが切れています。ログインし直してから、もう一度送ってください。';
    if (s === 413) return '写真・ファイルが大きすぎて送れませんでした。スクリーンショットにして送ってください。';
    if (s === 429) return '続けて送ったため、少し止まっています。5 分ほど待ってから、もう一度送ってください。';
    if (s === 400 || s === 403 || s === 422) {
      if (d && /spoofing|base64|filename \/ mime/.test(d)) d = 'ファイルの形式を確かめられませんでした。写真か PDF にして、もう一度送ってください。';
      return d ? ('送れませんでした: ' + d) : '送れませんでした。写真か PDF にして、もう一度送ってください。';
    }
    return '通信がうまくいかず、送れませんでした（下のやりとりに出ていれば届いています）。電波のよい所でもう一度送ってください。何度も失敗するときは、スクリーンショットにして送ってください。';
  }

  // 送信が長引いたら (8 秒) 表示を差し替える。生徒は 7〜14 秒で読み直していた (2026-12-18 のログ)。戻り値 = 止める関数
  function slowNotice(cb) {
    var t0 = Date.now();
    var iv = setInterval(function () {
      var s = Math.round((Date.now() - t0) / 1000);
      if (s >= 8) { try { cb('送信中…（' + s + '秒）電波が弱いと1分ほどかかります。この画面のまま待ってください（ほかのアプリに切り替えると止まります）'); } catch (e) {} }
    }, 1000);
    return function () { clearInterval(iv); };
  }

  root.AJMsgAttach = {
    slowNotice: slowNotice,
    prepare: prepare,
    postJson: postJson,
    pickBase: pickBase,
    errorText: errorText,
    guessMime: guessMime,
    MAX_BYTES: MAX_BYTES,
    RAW_IMAGE_MAX_BYTES: RAW_IMAGE_MAX_BYTES,
    RELAY_TARGET_BYTES: RELAY_TARGET_BYTES
  };
})(window);
