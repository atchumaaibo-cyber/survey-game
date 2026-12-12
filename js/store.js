/*
 * Firebase Realtime Database 版の状態管理
 * - サーバーなし。全クライアントが /{ROOM} を購読し、同じ view（public / me / admin）を組み立てる
 * - 集計は「回答締切」を押した管理画面が計算して results に書く
 */
window.Store = (function () {
  const LABELS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const POOL = window.QUESTIONS.pool;
  const PER_GAME = Math.min(window.QUESTIONS.perGame || 10, POOL.length);
  const Q = { practice: window.QUESTIONS.practice, pool: POOL };
  const ROOM = window.ROOM || 'game';
  const cfg = window.FIREBASE_CONFIG || {};
  const configured = cfg.apiKey && !/PASTE_/.test(cfg.apiKey) && !/PASTE_/.test(cfg.databaseURL || '');

  let db = null, auth = null, uid = null;
  let data = {};

  function init() {
    if (!configured) throw new Error('js/firebase-config.js に Firebase の設定を貼り付けてください');
    firebase.initializeApp(cfg);
    db = firebase.database();
    auth = firebase.auth();
  }

  function signIn() {
    return new Promise((resolve, reject) => {
      auth.onAuthStateChanged(u => {
        if (u) { uid = u.uid; resolve(uid); }
        else auth.signInAnonymously().catch(reject);
      });
    });
  }

  // ---------------- 状態アクセサ（サーバー版と同じ意味）
  const st = () => Object.assign({ stage: 'practice', phase: 'idle', qIndex: -1, finalReveal: 0 }, data.state || {});
  const players = () => data.players || {};
  const answers = () => data.answers || {};
  const results = () => data.results || {};
  // 今回のゲームで出す問題（state.order に入れた pool の番号の順）。抽選前は空
  const mainQs = () => (st().order || []).map(i => POOL[i]).filter(Boolean);
  const isPractice = () => st().stage === 'practice';
  const qKey = () => isPractice() ? 'p' : String(st().qIndex);
  function currentQuestion() {
    const s = st();
    if (s.stage === 'practice') return Q.practice;
    const m = mainQs();
    if (s.qIndex >= 0 && s.qIndex < m.length) return m[s.qIndex];
    return null;
  }
  const eligible = p => isPractice() ? true : !!p.entered;

  function computeResult() {
    const q = currentQuestion();
    if (!q) return null;
    const ans = answers()[qKey()] || {};
    const n = q.options.length;
    const counts = new Array(n).fill(0), guessCounts = new Array(n).fill(0);
    let total = 0;
    for (const [pid, a] of Object.entries(ans)) {
      const p = players()[pid];
      if (!p || !eligible(p)) continue;
      if (a.own < 0 || a.own >= n || a.guess < 0 || a.guess >= n) continue;
      counts[a.own]++; guessCounts[a.guess]++; total++;
    }
    const chosen = counts.map((c, i) => (c > 0 ? i : -1)).filter(i => i >= 0);
    let majority = [], minority = [];
    if (chosen.length) {
      const max = Math.max(...chosen.map(i => counts[i]));
      const min = Math.min(...chosen.map(i => counts[i]));
      majority = chosen.filter(i => counts[i] === max);
      if (chosen.length > 1 && min < max) minority = chosen.filter(i => counts[i] === min);
    }
    return { counts, guessCounts, total, majority, minority };
  }

  // 本番問題の得点（results と自分の回答から計算）
  function pointsOf(pid, key) {
    const r = results()[key];
    const a = (answers()[key] || {})[pid];
    if (!r || !a) return null;
    return {
      own: a.own, guess: a.guess,
      minorityPt: (r.minority || []).includes(a.own) ? 1 : 0,
      majorityPt: (r.majority || []).includes(a.guess) ? 1 : 0,
    };
  }
  function totalsOf(pid) {
    let mi = 0, ma = 0;
    for (const k of Object.keys(results())) {
      if (k === 'p') continue;
      const pp = pointsOf(pid, k);
      if (pp) { mi += pp.minorityPt; ma += pp.majorityPt; }
    }
    return { minority: mi, majority: ma, total: mi + ma };
  }
  function ranking() {
    const rows = Object.entries(players())
      .filter(([, p]) => p.entered)
      .map(([id, p]) => ({ id, name: p.name, joinedAt: p.joinedAt || 0, ...totalsOf(id) }));
    rows.sort((a, b) => b.total - a.total || a.joinedAt - b.joinedAt);
    let rank = 0, prev = null;
    rows.forEach((r, i) => { if (r.total !== prev) { rank = i + 1; prev = r.total; } r.rank = rank; });
    return rows;
  }
  function topGroups() {
    const groups = [];
    for (const r of ranking()) {
      if (r.rank > 3) break;
      let g = groups.find(x => x.rank === r.rank);
      if (!g) { g = { rank: r.rank, total: r.total, players: [] }; groups.push(g); }
      g.players.push({ name: r.name, minority: r.minority, majority: r.majority });
    }
    return groups;
  }

  // ---------------- ビュー
  function publicView() {
    const s = st(), q = currentQuestion();
    const pl = Object.entries(players()).map(([id, p]) => ({ id, ...p }));
    const elig = pl.filter(eligible);
    const ans = answers()[qKey()] || {};
    const v = {
      stage: s.stage, phase: s.phase, qIndex: s.qIndex, totalQuestions: mainQs().length || PER_GAME,
      question: q ? { text: q.text, options: q.options } : null,
      counts: { players: pl.length, entered: pl.filter(p => p.entered).length, eligible: elig.length, answered: elig.filter(p => ans[p.id]).length },
      result: null, ranking: null, finalReveal: s.finalReveal || 0,
    };
    if (s.phase === 'result') {
      const r = results()[qKey()];
      if (r) v.result = { counts: r.counts || [], guessCounts: r.guessCounts || [], total: r.total || 0, majority: r.majority || [], minority: r.minority || [] };
    }
    if (s.phase === 'final') v.ranking = topGroups();
    return v;
  }
  function meView() {
    const p = players()[uid];
    if (!p) return null;
    const s = st(), key = qKey();
    const a = (answers()[key] || {})[uid] || null;
    return {
      id: uid, name: p.name, entered: !!p.entered, eligible: eligible(p),
      answer: a ? { own: a.own, guess: a.guess } : null,
      result: s.phase === 'result' ? pointsOf(uid, key) : null,
      totals: totalsOf(uid),
      final: s.phase === 'final' && p.entered ? myFinal(uid) : null,
    };
  }
  // 最終順位。3位以内はスクリーンでその順位が発表されるまで伏せる（rank: null）
  function myFinal(pid) {
    const row = ranking().find(r => r.id === pid);
    if (!row) return null;
    const groups = topGroups(), s = st();
    const gi = groups.findIndex(g => g.rank === row.rank);
    const revealed = gi < 0 || (groups.length - 1 - gi) < (s.finalReveal || 0);
    return { rank: revealed ? row.rank : null, players: ranking().length };
  }
  function adminView() {
    const s = st(), ans = answers()[qKey()] || {};
    const pl = Object.entries(players()).sort((a, b) => (a[1].joinedAt || 0) - (b[1].joinedAt || 0))
      .map(([id, p]) => ({ id, name: p.name, entered: !!p.entered, eligible: eligible(p), answered: !!ans[id], ...totalsOf(id) }));
    return {
      players: pl,
      questions: mainQs().map((q, i) => ({ index: i, text: q.text })),
      pool: { size: POOL.length, moshimo: POOL.filter(q => q.moshimo).length, slots: SLOTS.map(n => n + 1), perGame: PER_GAME, used: Object.keys((data.config && data.config.used) || {}).length },
      practice: { text: Q.practice.text },
      ranking: ranking().slice(0, 10),
      adminKeySet: !!(data.config && data.config.adminKey),
      lastQuestionDone: s.stage === 'main' && s.qIndex >= mainQs().length - 1 && s.phase === 'result',
    };
  }

  function subscribe(role, onView, onError) {
    db.ref(ROOM).on('value', snap => {
      data = snap.val() || {};
      const v = { public: publicView() };
      if (role === 'player') v.me = meView();
      if (role === 'admin') v.admin = adminView();
      onView(v);
    }, err => onError && onError(err));
    // 接続状態
    db.ref('.info/connected').on('value', s => onError && onError(s.val() ? null : new Error('offline')));
  }

  // ---------------- 参加者操作
  const ref = p => db.ref(ROOM + '/' + p);
  const P = {
    async join(name) {
      name = String(name || '').trim().slice(0, 20);
      if (!name) throw new Error('名前を入力してください');
      const cur = players()[uid];
      if (cur) await ref('players/' + uid + '/name').set(name);
      else {
        // 本番中に QR から入った人は、その問題からそのまま本番参加（それまでの問題は0点）
        const s = st();
        const entered = s.stage === 'main' && s.phase !== 'final';
        await ref('players/' + uid).set({ name, joinedAt: firebase.database.ServerValue.TIMESTAMP, entered });
      }
    },
    async answer(own, guess) {
      const p = players()[uid];
      if (!p) throw new Error('参加情報が見つかりません。もう一度参加してください');
      if (st().phase !== 'open') throw new Error('回答は締め切られました');
      if (!eligible(p)) throw new Error('本番に参加登録してから回答してください');
      await ref('answers/' + qKey() + '/' + uid).set({ own, guess, at: firebase.database.ServerValue.TIMESTAMP });
    },
    async enter() {
      if (!players()[uid]) throw new Error('参加情報が見つかりません。もう一度参加してください');
      await ref('players/' + uid + '/entered').set(true);
    },
  };

  // ---------------- 管理操作
  function checkKey(key) {
    const k = data.config && data.config.adminKey;
    return !!k && String(key) === String(k);
  }
  // 問題の抽選。前の回までに出た問題（config/used）を避け、足りなければその種類だけ全部から選び直す
  //   moshimoSlots（何問目か、1から数える）には moshimo: true の問題を、それ以外の回には普通の問題を出す
  const isMoshimo = i => !!POOL[i].moshimo;
  const SLOTS = (window.QUESTIONS.moshimoSlots || []).map(n => n - 1).filter(n => n >= 0 && n < PER_GAME);
  const slotIsMoshimo = n => SLOTS.includes(n) && POOL.some(q => q.moshimo);
  function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
  function drawOrder() {
    const used = Object.assign({}, (data.config && data.config.used) || {});
    const need = { m: 0, n: 0 };
    for (let n = 0; n < PER_GAME; n++) need[slotIsMoshimo(n) ? 'm' : 'n']++;
    const take = {};
    for (const k of ['m', 'n']) {
      const all = POOL.map((_, i) => i).filter(i => isMoshimo(i) === (k === 'm'));
      let cand = all.filter(i => !used[i]);
      if (cand.length < need[k]) { all.forEach(i => { delete used[i]; }); cand = all.slice(); }
      take[k] = shuffle(cand).slice(0, need[k]);
    }
    const order = [];
    for (let n = 0; n < PER_GAME; n++) { const i = take[slotIsMoshimo(n) ? 'm' : 'n'].shift(); if (i !== undefined) order.push(i); }
    order.forEach(i => { used[i] = true; });
    return { order, used };
  }
  // 問題チェンジ用：今の問題と同じ種類で、まだ出ていない問題を1つ選ぶ（なければ今回出していない問題から）
  function drawReplacement(current) {
    const used = (data.config && data.config.used) || {};
    const order = st().order || [];
    const same = POOL.map((_, i) => i).filter(i => isMoshimo(i) === isMoshimo(current) && !order.includes(i));
    const fresh = same.filter(i => !used[i]);
    const cand = fresh.length ? fresh : same;
    return cand.length ? cand[Math.floor(Math.random() * cand.length)] : null;
  }
  async function ensureOrder() {
    if ((st().order || []).length) return;
    const d = drawOrder();
    await ref('config/used').set(d.used);
    await ref('state/order').set(d.order);
  }

  const A = {
    async setAdminKey(key) {
      if (data.config && data.config.adminKey) throw new Error('管理キーは設定済みです');
      key = String(key || '').trim();
      if (key.length < 4) throw new Error('4文字以上にしてください');
      await ref('config/adminKey').set(key);
    },
    async run(action, body = {}) {
      const s = st();
      const setState = patch => ref('state').update(patch);
      const needQ = () => { if (!currentQuestion()) throw new Error('表示中の問題がありません'); };
      switch (action) {
        case 'start_practice': await ensureOrder(); return setState({ stage: 'practice', qIndex: -1, phase: 'open', finalReveal: 0 });
        case 'open': needQ(); return setState({ phase: 'open' });
        case 'close': {
          needQ();
          if (s.phase !== 'open') throw new Error('回答受付中ではありません');
          const r = computeResult();
          await ref('results/' + qKey()).set(r);
          return setState({ phase: 'closed' });
        }
        case 'reveal': {
          needQ();
          if (!['closed', 'result'].includes(s.phase)) throw new Error('先に回答を締め切ってください');
          if (!results()[qKey()]) await ref('results/' + qKey()).set(computeResult());
          return setState({ phase: 'result' });
        }
        case 'reopen': needQ(); await ref('results/' + qKey()).remove(); return setState({ phase: 'open' });
        case 'to_main': await ensureOrder(); return setState({ stage: 'main', qIndex: -1, phase: 'idle', finalReveal: 0 });
        case 'next': {
          await ensureOrder();
          const nextIdx = s.stage === 'practice' ? 0 : s.qIndex + 1;
          if (nextIdx >= mainQs().length) throw new Error('最後の問題です');
          return setState({ stage: 'main', qIndex: nextIdx, phase: 'idle' });
        }
        case 'goto': {
          await ensureOrder();
          const idx = Number(body.qIndex);
          if (!Number.isInteger(idx) || idx < -1 || idx >= mainQs().length) throw new Error('問題番号が不正です');
          return setState({ stage: 'main', qIndex: idx, phase: 'idle', finalReveal: 0 });
        }
        case 'change': {
          needQ();
          if (s.stage !== 'main' || s.qIndex < 0) throw new Error('本番の問題を表示中のときだけ変えられます');
          if (!['idle', 'open'].includes(s.phase)) throw new Error('締め切った問題は変えられません');
          const cur = (s.order || [])[s.qIndex];
          const rep = drawReplacement(cur);
          if (rep === null) throw new Error('入れ替えられる問題がありません');
          const upd = {};
          upd['state/order/' + s.qIndex] = rep;
          upd['state/phase'] = 'idle';
          upd['config/used/' + rep] = true;
          upd['answers/' + s.qIndex] = null;
          upd['results/' + s.qIndex] = null;
          return ref('/').update(upd);
        }
        case 'final': return setState({ stage: 'main', phase: 'final', finalReveal: 0 });
        case 'final_next':
          if (s.phase !== 'final') throw new Error('最終ランキング表示中ではありません');
          return setState({ finalReveal: Math.min((s.finalReveal || 0) + 1, topGroups().length) });
        case 'final_back': return setState({ finalReveal: Math.max((s.finalReveal || 0) - 1, 0) });
        case 'kick': {
          const upd = {};
          upd['players/' + body.pid] = null;
          for (const k of Object.keys(answers())) upd['answers/' + k + '/' + body.pid] = null;
          return ref('/').update(upd);
        }
        case 'reset': {
          const key = data.config && data.config.adminKey;
          // 管理キーと「出た問題」の記録は残す。次のゲームは新しく抽選する
          const used = data.config && data.config.used;
          return ref('/').set({ config: key || used ? { adminKey: key || null, used: used || null } : null, state: { stage: 'practice', phase: 'idle', qIndex: -1, finalReveal: 0 } });
        }
        default: throw new Error('unknown action: ' + action);
      }
    },
  };

  return { init, signIn, subscribe, configured, checkKey, player: P, admin: A, esc, LABELS, get uid() { return uid; }, get questions() { return Q; } };
})();
