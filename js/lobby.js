import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import { getAuth, signInAnonymously, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import { getDatabase, ref, get, set, update, remove, onValue, onDisconnect, runTransaction } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js';
import { firebaseConfig } from './firebase-config.js';
import { observeSharedAccount, signInToSharedAccount, observeSharedBalance, recordSharedAward, migrateLegacyBalance, mountEmailAuthControls } from './shared-wallet.js';

const DEFAULT_ROUND_LIMIT = 4;
const MAX_ROUND_LIMIT = 20;
const $ = (id) => document.getElementById(id);
const overlay = $('online-lobby');
const status = $('lobby-status');
const error = $('lobby-error');
const setup = $('lobby-setup');
const roomView = $('lobby-room');
let auth, db, user, roomCode = '', lobbyRef, unsubscribeLobby, gameUnsubs = [];
let activeLobby = null, gameAttached = false;
let gamePublicReady = false, gameHandReady = false;
let launchPending = false;
let hostActionQueue = Promise.resolve();
let unsubscribeCoinLedger = null;
let unsubscribeSharedBalance = null;
let sharedAccount = null;

observeSharedAccount((account) => {
  sharedAccount = account;
  const label = $('shared-wallet-balance');
  $('shared-wallet-login').textContent = account ? `接続中：${account.displayName}` : 'Googleアカウントを接続';
  if (unsubscribeSharedBalance) { unsubscribeSharedBalance(); unsubscribeSharedBalance = null; }
  if (!account) { label.textContent = '未接続'; return; }
  $('shared-wallet-status').textContent = '共通アカウント接続済み。残高を読み込み中…';
  unsubscribeSharedBalance = observeSharedBalance(account.uid, (balance) => {
    label.textContent = balance === null ? 'ウォレット未作成' : `${balance.toLocaleString('ja-JP')}円`;
    $('shared-wallet-status').textContent = balance === null ? '共通ウォレットは未作成です。ポイント移行後に利用できます。' : '共通ウォレット残高（読み取り専用）';
  }, (e) => { label.textContent = '読み取り不可'; $('shared-wallet-status').textContent = firebaseMessage(e); });
});
mountEmailAuthControls($('shared-wallet-login'), $('shared-wallet-status'));
$('shared-wallet-login').addEventListener('click', async () => {
  try {
    await signInToSharedAccount();
  } catch (e) {
    $('shared-wallet-status').textContent = e?.code === 'auth/operation-not-allowed'
      ? 'Firebase ConsoleでGoogleログインを有効にしてください。'
      : e?.code === 'auth/unauthorized-domain'
        ? 'このサイトをFirebase Authenticationの承認済みドメインに追加してください。'
        : e?.message || 'Googleアカウントに接続できませんでした。';
  }
});

function showError(message) { error.textContent = message; }
function normalizedName() { return $('lobby-name').value.trim().slice(0, 12) || 'プレイヤー'; }
function formatYen(amount) { return `${amount.toLocaleString('ja-JP')}円`; }
function enableOfflineSolo() {
  $('lobby-solo').disabled = false;
  $('lobby-solo').textContent = 'オフラインで一人用を遊ぶ（コイン保存なし）';
}

function watchCoinLedger(uid) {
  if (unsubscribeCoinLedger) unsubscribeCoinLedger();
  unsubscribeCoinLedger = onValue(ref(db, `accounts/${uid}/coinLedger`), (snapshot) => {
    let balance = 0;
    snapshot.forEach((roomSnapshot) => {
      roomSnapshot.forEach((matchSnapshot) => {
        matchSnapshot.forEach((roundSnapshot) => {
          balance += Number(roundSnapshot.child('amount').val()) || 0;
        });
      });
    });
    const text = `共通台帳の旧コイン ${formatYen(balance)}`;
    $('account-coin-balance').textContent = text;
    $('human-wallet-coins').textContent = text;
    const sharedUid = localStorage.getItem('sunsunSharedUid');
    if (sharedUid && balance > 0) {
      migrateLegacyBalance(sharedUid, 'migration_daifugo_v1', balance, 'daifugo')
        .catch((e) => showError(`大富豪の既存コインを移行できませんでした: ${e.message}`));
    }
  }, (e) => showError(firebaseMessage(e)));
}

function validConfig() {
  return firebaseConfig.apiKey && firebaseConfig.projectId && firebaseConfig.databaseURL?.startsWith('https://');
}
function firebaseMessage(e) {
  if (e?.code === 'auth/operation-not-allowed') return 'Firebase Consoleで匿名ログインを有効にしてください。';
  if (e?.code === 'PERMISSION_DENIED' || e?.code === 'database/permission-denied') return 'Realtime Databaseのルールを確認してください。';
  return e?.message || '接続に失敗しました。設定と通信環境を確認してください。';
}

async function initialize() {
  if (!validConfig()) {
    status.textContent = 'Firebaseの設定が必要です';
    showError('js/firebase-config.js を確認してください。');
    enableOfflineSolo();
    return;
  }
  try {
    const app = initializeApp(firebaseConfig);
    auth = getAuth(app);
    db = getDatabase(app);
    onAuthStateChanged(auth, (currentUser) => {
      if (!currentUser) return;
      user = currentUser;
      watchCoinLedger(user.uid);
      $('lobby-solo').disabled = false;
      $('lobby-solo').textContent = 'ロビーを閉じて一人用で遊ぶ';
      status.textContent = 'オンライン接続済み。ルームを作成するか、コードで参加できます。';
      $('lobby-create').disabled = false;
      $('lobby-join').disabled = false;
      const inviteCode = new URLSearchParams(location.search).get('room');
      if (inviteCode) {
        $('lobby-code-input').value = inviteCode.toUpperCase();
        status.textContent = '招待ルームです。名前を確認して参加してください。';
      }
    });
    await signInAnonymously(auth);
  } catch (e) {
    status.textContent = 'Firebaseに接続できません';
    showError(firebaseMessage(e));
    enableOfflineSolo();
  }
}

function randomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({ length: 4 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
}

async function createRoom() {
  showError('');
  const player = { name: normalizedName(), seat: 0, ready: false, joinedAt: Date.now() };
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomCode();
    const candidate = ref(db, `rooms/${code}/lobby`);
    const result = await runTransaction(candidate, (current) => current === null ? {
      status: 'waiting', hostId: user.uid, createdAt: Date.now(), roundLimit: DEFAULT_ROUND_LIMIT, players: { [user.uid]: player },
    } : undefined);
    if (result.committed) { await enterRoom(code); return; }
  }
  showError('ルームを作成できませんでした。もう一度お試しください。');
}

async function joinRoom() {
  showError('');
  const code = $('lobby-code-input').value.trim().toUpperCase();
  if (!/^[A-HJ-NP-Z2-9]{4}$/.test(code)) { showError('4文字のルームコードを入力してください。'); return; }
  const candidate = ref(db, `rooms/${code}/lobby`);
  const existing = await get(candidate);
  if (!existing.exists()) { showError('ルームが見つかりません。コードを確認してください。'); return; }
  const knownLobby = existing.val();
  let joinFailure = '';
  const result = await runTransaction(candidate, (room) => {
    const current = room || knownLobby;
    if (!current) { joinFailure = 'ルームが見つかりません。'; return; }
    const next = { ...current, players: { ...(current.players || {}) } };
    if (next.players[user.uid]) return next;
    if (next.status !== 'waiting') { joinFailure = '対局はすでに始まっています。'; return; }
    const players = Object.values(next.players);
    if (players.length >= 4) { joinFailure = 'このルームは満席です。'; return; }
    const seats = new Set(players.map((p) => p.seat));
    let seat = 0; while (seats.has(seat)) seat++;
    next.players[user.uid] = { name: normalizedName(), seat, ready: false, joinedAt: Date.now() };
    return next;
  }, { applyLocally: false });
  if (!result.committed) { showError(joinFailure || '参加できませんでした。コードを確認してください。'); return; }
  await enterRoom(code);
}

async function enterRoom(code) {
  if (unsubscribeLobby) unsubscribeLobby();
  roomCode = code;
  const inviteUrl = new URL(location.href);
  inviteUrl.searchParams.set('room', code);
  history.replaceState(null, '', inviteUrl);
  lobbyRef = ref(db, `rooms/${code}/lobby`);
  setup.classList.add('hidden');
  roomView.classList.remove('hidden');
  $('lobby-code').textContent = code;
  status.textContent = 'ルームに接続中';
  await onDisconnect(ref(db, `rooms/${code}/lobby/players/${user.uid}`)).remove();
  unsubscribeLobby = onValue(lobbyRef, (snapshot) => {
    const lobby = snapshot.val();
    if (!lobby) { resetLobby('ルームが閉じられました。'); return; }
    if (!lobby.players?.[user.uid]) { resetLobby('このルームから退出しました。'); return; }
    const departedPlayers = lobby.status === 'playing' && lobby.hostId === user.uid
      ? Object.keys(activeLobby?.players || {}).filter((uid) => uid !== user.uid && !lobby.players[uid])
      : [];
    activeLobby = lobby;
    renderPlayers(lobby);
    departedPlayers.forEach((uid) => window.DaifugoGame.replacePlayerWithCpu(uid));
    const players = Object.values(lobby.players);
    const readyCount = players.filter((p) => p.ready).length;
    const roundLimit = Number.isInteger(lobby.roundLimit) ? lobby.roundLimit : DEFAULT_ROUND_LIMIT;
    const roundLimitInput = $('lobby-round-limit');
    if (document.activeElement !== roundLimitInput) roundLimitInput.value = String(roundLimit);
    roundLimitInput.disabled = lobby.hostId !== user.uid || lobby.status !== 'waiting';
    status.textContent = `${players.length}/4 人が参加 · ${readyCount} 人が準備完了`;
    $('lobby-ready').textContent = lobby.players[user.uid].ready ? '準備を取り消す' : '準備する';
    const start = $('lobby-start');
    start.classList.toggle('hidden', lobby.hostId !== user.uid || lobby.status !== 'waiting');
    start.disabled = players.length < 2 || readyCount !== players.length;
    $('lobby-ready').disabled = lobby.status !== 'waiting';
    $('lobby-leave').disabled = lobby.status !== 'waiting';
    if (lobby.status === 'playing') attachGame(lobby);
  }, (e) => showError(firebaseMessage(e)));
}

function renderPlayers(lobby) {
  const players = Object.entries(lobby.players || {}).sort((a, b) => a[1].seat - b[1].seat);
  $('lobby-player-list').replaceChildren(...Array.from({ length: 4 }, (_, seat) => {
    const entry = players.find(([, player]) => player.seat === seat);
    const row = document.createElement('div');
    row.className = 'flex items-center justify-between rounded-md border border-[#b49a5c]/25 bg-black/15 px-3 py-2 text-sm';
    if (!entry) { row.textContent = `${seat + 1}席 · 空席`; return row; }
    const [uid, player] = entry;
    const name = document.createElement('span');
    name.textContent = `${seat + 1}席 · ${player.name}${uid === lobby.hostId ? '（親）' : ''}${uid === user.uid ? '（あなた）' : ''}`;
    const ready = document.createElement('span');
    ready.className = player.ready ? 'text-emerald-300' : 'text-[#bdb49f]';
    ready.textContent = player.ready ? '準備完了' : '待機中';
    row.append(name, ready);
    return row;
  }));
}

async function toggleReady() {
  const readyRef = ref(db, `rooms/${roomCode}/lobby/players/${user.uid}/ready`);
  const snapshot = await get(readyRef);
  await set(readyRef, !snapshot.val());
}

async function updateRoundLimit() {
  if (!lobbyRef || activeLobby?.status !== 'waiting' || activeLobby.hostId !== user.uid) return;
  const roundLimit = Number($('lobby-round-limit').value);
  if (!Number.isInteger(roundLimit) || roundLimit < 1 || roundLimit > MAX_ROUND_LIMIT) {
    showError(`対局数は1〜${MAX_ROUND_LIMIT}局の整数で指定してください。`);
    return;
  }
  await update(lobbyRef, { roundLimit });
  showError('');
}

async function leaveRoom() {
  if (!lobbyRef || activeLobby?.status !== 'waiting') return;
  const players = Object.entries(activeLobby.players || {}).filter(([uid]) => uid !== user.uid);
  if (activeLobby.hostId === user.uid) {
    if (players.length) {
      const nextHost = players.sort((a, b) => a[1].seat - b[1].seat)[0][0];
      await update(lobbyRef, { hostId: nextHost });
    } else {
      await remove(lobbyRef);
      resetLobby('ルームを閉じました。');
      return;
    }
  }
  await remove(ref(db, `rooms/${roomCode}/lobby/players/${user.uid}`));
  resetLobby('ルームを退出しました。');
}

function resetLobby(message) {
  if (unsubscribeLobby) unsubscribeLobby();
  gameUnsubs.forEach((unsubscribe) => unsubscribe());
  gameUnsubs = [];
  gameAttached = false;
  gamePublicReady = false;
  gameHandReady = false;
  unsubscribeLobby = null; lobbyRef = null; roomCode = ''; activeLobby = null;
  api.context = null;
  window.DaifugoGame.endOnlineSession();
  const cleanUrl = new URL(location.href); cleanUrl.searchParams.delete('room'); history.replaceState(null, '', cleanUrl);
  setup.classList.remove('hidden'); roomView.classList.add('hidden');
  overlay.classList.remove('hidden');
  status.textContent = message;
}

function makePlayerSlots(lobby) {
  const slots = Array.from({ length: 4 }, (_, seat) => ({
    id: seat, name: ['佐伯', '高梨', '御堂', '文乃'][seat], monogram: ['S', 'T', 'M', 'F'][seat],
    isHuman: false, uid: null, hand: [], rankClass: null, lastAction: '', receivedUids: [],
  }));
  for (const [uid, player] of Object.entries(lobby.players || {})) {
    slots[player.seat] = { ...slots[player.seat], name: player.name, monogram: player.name.slice(0, 1), isHuman: true, uid };
  }
  return slots;
}

async function startOnlineGame() {
  if (!lobbyRef || !activeLobby || activeLobby.hostId !== user.uid || launchPending) return;
  showError('');
  launchPending = true;
  $('lobby-start').disabled = true;
  let result;
  const knownLobby = activeLobby;
  const matchId = String(Date.now());
  try {
    result = await runTransaction(lobbyRef, (lobby) => {
      const current = lobby || knownLobby;
      const people = Object.values(current?.players || {});
      if (!current || current.status !== 'waiting' || current.hostId !== user.uid || people.length < 2 || people.some((p) => !p.ready)) return;
      const roundLimit = Number.isInteger(current.roundLimit) && current.roundLimit >= 1 && current.roundLimit <= MAX_ROUND_LIMIT
        ? current.roundLimit
        : DEFAULT_ROUND_LIMIT;
      return { ...current, status: 'playing', roundLimit, startedAt: Number(matchId), matchId };
    }, { applyLocally: false });
  } catch (e) {
    launchPending = false;
    $('lobby-start').disabled = false;
    throw e;
  }
  if (!result.committed) {
    launchPending = false;
    $('lobby-start').disabled = false;
    showError('開始条件が変わりました。参加者全員の準備を確認してください。');
    return;
  }
  const startedLobby = result.snapshot.val();
  activeLobby = startedLobby;
  const players = makePlayerSlots(startedLobby);
  const myPlayerId = startedLobby.players[user.uid].seat;
  window.DaifugoOnline.configure({ roomCode, userId: user.uid, hostId: user.uid, myPlayerId, roundLimit: startedLobby.roundLimit, matchId: startedLobby.matchId, isHost: true });
  window.DaifugoOnline.startMatch(players);
  attachGame(startedLobby);
  launchPending = false;
}

function attachGame(lobby) {
  if (gameAttached || !user || !lobby.players?.[user.uid]) return;
  gameAttached = true;
  gamePublicReady = false;
  gameHandReady = false;
  const roomPlayers = lobby.players;
  const myPlayerId = roomPlayers[user.uid].seat;
  const isHost = lobby.hostId === user.uid;
  window.DaifugoOnline.configure({ roomCode, userId: user.uid, hostId: lobby.hostId, myPlayerId, roundLimit: lobby.roundLimit || DEFAULT_ROUND_LIMIT, matchId: lobby.matchId, isHost });
  const gamePath = `rooms/${roomCode}/game`;
  gameUnsubs.push(onValue(ref(db, `${gamePath}/public`), (snap) => {
    if (!isHost && snap.exists()) {
      const publicState = snap.val();
      window.DaifugoOnline.applySnapshot(publicState, null);
      gamePublicReady = true;
      if (gameHandReady) overlay.classList.add('hidden');
    }
  }, (e) => showError(firebaseMessage(e))));
  gameUnsubs.push(onValue(ref(db, `${gamePath}/hands/${user.uid}`), (snap) => {
    if (!isHost && snap.exists()) {
      window.DaifugoOnline.applyPrivateHand(snap.val());
      gameHandReady = true;
      if (gamePublicReady) overlay.classList.add('hidden');
    }
  }, (e) => showError(firebaseMessage(e))));
  if (isHost) {
    for (const uid of Object.keys(roomPlayers)) {
      gameUnsubs.push(onValue(ref(db, `rooms/${roomCode}/actions/${uid}`), async (snap) => {
        if (!snap.exists()) return;
        const actionRef = snap.ref;
        hostActionQueue = hostActionQueue.then(async () => {
          const latest = await get(actionRef);
          const request = latest.val();
          if (!request) return;
          const seat = roomPlayers[uid]?.seat;
          if (Number.isInteger(seat)) {
            // 人間の番が切り替わる途中に届いた操作は、ホストの状態が落ち着くまで短く待って再判定する。
            for (let attempt = 0; attempt < 40; attempt++) {
              const result = window.DaifugoOnline.handleAction(seat, request);
              if (result !== 'retry') break;
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
          }
          // 処理中に新しい要求へ置き換わっていた場合は、その要求を消さない。
          const current = await get(actionRef);
          if (current.val()?.sentAt === request.sentAt) await remove(actionRef);
        }).catch((e) => showError(firebaseMessage(e)));
      }, (e) => showError(firebaseMessage(e))));
    }
    overlay.classList.add('hidden');
  }
}

const api = {
  configure(context) { api.context = context; window.DaifugoGame.configureOnline(context); },
  startMatch(players) { window.DaifugoGame.startOnlineMatch(players); },
  configureSoloMatch(accountUid) {
    api.context = {
      mode: 'solo',
      isHost: true,
      userId: accountUid,
      roomCode: 'solo',
      matchId: `${Date.now()}_${Math.random().toString(36).slice(2)}`,
    };
  },
  async returnHome() {
    const context = api.context;
    if (context?.mode === 'solo') {
      resetLobby('ホームに戻りました。');
      return;
    }
    if (context?.roomCode && context.isHost) {
      await remove(ref(db, `rooms/${context.roomCode}/lobby`));
      resetLobby('対局を終了してホームに戻りました。');
      return;
    }
    if (context?.roomCode && user) {
      await remove(ref(db, `rooms/${context.roomCode}/lobby/players/${user.uid}`));
      resetLobby('対局を退出してホームに戻りました。');
      return;
    }
    resetLobby('ホームに戻りました。');
  },
  saveCoinAward(playerUid, round, amount) {
    const context = api.context;
    const accountOwner = user && playerUid === user.uid && context?.userId === user.uid;
    const soloAward = context?.mode === 'solo' && accountOwner;
    const onlineAward = context?.mode !== 'solo' && accountOwner && context?.roomCode && context?.matchId;
    if (!user || (!soloAward && !onlineAward) || !context.roomCode || !context.matchId) {
      return Promise.reject(new Error('コインを保存する対局情報がありません。'));
    }
    if (!Number.isInteger(round) || round < 1 || round > MAX_ROUND_LIMIT || ![1000, 3000, 5000, 10000].includes(amount)) {
      return Promise.reject(new Error('コインの獲得額が不正です。'));
    }
    const awardRef = ref(db, `accounts/${playerUid}/coinLedger/${context.roomCode}/${context.matchId}/${round}`);
    const legacySave = runTransaction(awardRef, (current) => current === null ? {
      amount,
      roomCode: context.roomCode,
      matchId: String(context.matchId),
      round: String(round),
      awardedAt: Date.now(),
    } : undefined, { applyLocally: false });
    const sharedUid = localStorage.getItem('sunsunSharedUid');
    if (!sharedUid) return legacySave;
    const transactionId = `daifugo_${context.roomCode}_${context.matchId}_${round}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 180);
    return Promise.all([legacySave, recordSharedAward(sharedUid, transactionId, amount, 'daifugo', {
      roomCode: context.roomCode, matchId: String(context.matchId), round,
    })]);
  },
  publish(publicState, privateHands) {
    const { roomCode: code } = api.context || {};
    if (!api.context?.isHost || !code) return;
    const patch = { public: publicState };
    Object.entries(privateHands).forEach(([uid, packet]) => { patch[`hands/${uid}`] = packet; });
    update(ref(db, `rooms/${code}/game`), patch).catch((e) => showError(firebaseMessage(e)));
  },
  sendAction(action) {
    const c = api.context;
    if (!c || c.isHost) return Promise.resolve();
    return set(ref(db, `rooms/${c.roomCode}/actions/${c.userId}`), { ...action, sentAt: Date.now() });
  },
  applySnapshot(publicState) { window.DaifugoGame.applyOnlineSnapshot(publicState, null); },
  applyPrivateHand(hand) { window.DaifugoGame.applyOnlineHand(hand); },
  handleAction(seat, action) { return window.DaifugoGame.handleOnlineAction(seat, action); },
};
window.DaifugoOnline = api;

$('lobby-create').addEventListener('click', () => createRoom().catch((e) => showError(firebaseMessage(e))));
$('lobby-join').addEventListener('click', () => joinRoom().catch((e) => showError(firebaseMessage(e))));
$('lobby-code-input').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-HJ-NP-Z2-9]/g, '').slice(0, 4); });
$('lobby-name').value = localStorage.getItem('daifugo-lounge-name') || $('lobby-name').value;
$('lobby-name').addEventListener('input', (e) => localStorage.setItem('daifugo-lounge-name', e.target.value.slice(0, 12)));
$('lobby-ready').addEventListener('click', () => toggleReady().catch((e) => showError(firebaseMessage(e))));
$('lobby-round-limit').addEventListener('change', () => updateRoundLimit().catch((e) => showError(firebaseMessage(e))));
$('lobby-start').addEventListener('click', () => startOnlineGame().catch((e) => showError(firebaseMessage(e))));
$('lobby-leave').addEventListener('click', () => leaveRoom().catch((e) => showError(firebaseMessage(e))));
$('lobby-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(location.href); $('lobby-copy').textContent = '招待URLをコピーしました'; }
  catch { showError('このブラウザではコピーできません。URLとルームコードを共有してください。'); }
});
$('lobby-solo').addEventListener('click', () => {
  if (!user) {
    showError('オフライン対局ではコインを保存できません。');
    window.DaifugoGame.startLocalMatch();
    overlay.classList.add('hidden');
    return;
  }
  window.DaifugoGame.startLocalMatch(user.uid);
  overlay.classList.add('hidden');
});
initialize();
