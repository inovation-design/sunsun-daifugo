// Shared account and wallet reader for all SUNSUN games (Firebase Spark).
// Include this module from each game and call connectSharedWallet(). The
// wallet remains read-only until that game's settlement flow is migrated.
import { initializeApp, getApps } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import { getAuth, GoogleAuthProvider, EmailAuthProvider, signInWithPopup, createUserWithEmailAndPassword, signInWithEmailAndPassword, linkWithCredential, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import { getDatabase, ref, get, onValue, runTransaction } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js';

export const sharedFirebaseConfig = Object.freeze({
  apiKey: 'AIzaSyBzfBe_pa-GRb3tjnxO0C7T0VQraPBJt5c',
  authDomain: 'ueno-f54d8.firebaseapp.com',
  databaseURL: 'https://ueno-f54d8-default-rtdb.asia-southeast1.firebasedatabase.app',
  projectId: 'ueno-f54d8',
  appId: '1:613667467705:web:f20d20f06cfd3769f50668',
  messagingSenderId: '613667467705',
});

const app = getApps().find((candidate) => candidate.name === 'sunsun-shared-wallet')
  || initializeApp(sharedFirebaseConfig, 'sunsun-shared-wallet');
const auth = getAuth(app);
const db = getDatabase(app);
const provider = new GoogleAuthProvider();
provider.setCustomParameters({ prompt: 'select_account' });

export function observeSharedAccount(onChange) {
  return onAuthStateChanged(auth, (user) => {
    if (user) localStorage.setItem('sunsunSharedUid', user.uid);
    else localStorage.removeItem('sunsunSharedUid');
    onChange(user ? {
    uid: user.uid,
    displayName: user.displayName || 'プレイヤー',
    email: user.email || '',
    } : null);
  });
}

export async function signInToSharedAccount() {
  const credential = await signInWithPopup(auth, provider);
  return { uid: credential.user.uid, displayName: credential.user.displayName || 'プレイヤー' };
}

export async function createEmailAccount(email, password) {
  const result = await createUserWithEmailAndPassword(auth, email.trim(), password);
  return { uid: result.user.uid, displayName: result.user.displayName || email.trim() };
}

export async function signInWithEmailAccount(email, password) {
  const result = await signInWithEmailAndPassword(auth, email.trim(), password);
  return { uid: result.user.uid, displayName: result.user.displayName || email.trim() };
}

export async function linkEmailPasswordToCurrentAccount(email, password) {
  if (!auth.currentUser) throw new Error('先にGoogleログインしてください。');
  const credential = EmailAuthProvider.credential(email.trim(), password);
  const result = await linkWithCredential(auth.currentUser, credential);
  return { uid: result.user.uid, displayName: result.user.displayName || email.trim() };
}

export function mountEmailAuthControls(googleButton, statusEl) {
  if (!googleButton || googleButton.parentElement.querySelector('[data-email-auth]')) return;
  const box = document.createElement('div');
  box.dataset.emailAuth = 'true';
  box.className = 'mt-2 grid gap-2';
  box.innerHTML = '<input type="email" autocomplete="email" placeholder="メールアドレス" aria-label="メールアドレス"><input type="password" autocomplete="current-password" placeholder="パスワード（6文字以上）" aria-label="パスワード"><div class="flex flex-wrap gap-2"><button type="button" data-action="login">メールでログイン</button><button type="button" data-action="create">新規登録</button><button type="button" data-action="link-email">Googleにパスワードを追加</button><button type="button" data-action="link-google">メールアカウントにGoogleを連携</button></div>';
  box.querySelectorAll('input').forEach((input) => { input.className = 'rounded bg-black/30 px-2 py-1.5 text-xs text-current'; });
  box.querySelectorAll('button').forEach((button) => { button.className = 'rounded border border-white/15 px-2.5 py-1 text-[10px] text-current'; });
  googleButton.insertAdjacentElement('afterend', box);
  const [emailInput, passwordInput] = box.querySelectorAll('input');
  const run = async (action) => {
    const email = emailInput.value.trim(), password = passwordInput.value;
    try {
      if (!email || !password) throw new Error('メールアドレスとパスワードを入力してください。');
      if (action === 'login') await signInWithEmailAccount(email, password);
      else if (action === 'create') await createEmailAccount(email, password);
      else if (action === 'link-email') await linkEmailPasswordToCurrentAccount(email, password);
      else await linkGoogleToCurrentAccount();
      statusEl.textContent = 'アカウントを接続しました。共通残高を更新しています。';
    } catch (error) {
      const messages = { 'auth/operation-not-allowed': 'Firebase Consoleでメール／パスワード認証を有効にしてください。', 'auth/email-already-in-use': 'このメールは登録済みです。ログインするか、既存アカウントへ連携してください。', 'auth/weak-password': 'パスワードは6文字以上にしてください。', 'auth/credential-already-in-use': 'この認証情報は別のアカウントに登録済みです。' };
      statusEl.textContent = messages[error.code] || error.message || '認証できませんでした。';
    }
  };
  box.querySelector('[data-action="login"]').addEventListener('click', () => run('login'));
  box.querySelector('[data-action="create"]').addEventListener('click', () => run('create'));
  box.querySelector('[data-action="link-email"]').addEventListener('click', () => run('link-email'));
  box.querySelector('[data-action="link-google"]').addEventListener('click', () => run('link-google'));
}

export async function linkGoogleToCurrentAccount() {
  if (!auth.currentUser) throw new Error('先にメールでログインしてください。');
  const result = await (await import('https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js')).linkWithPopup(auth.currentUser, provider);
  return { uid: result.user.uid, displayName: result.user.displayName || 'プレイヤー' };
}

export function observeSharedBalance(uid, onChange, onError = () => {}) {
  if (!uid) throw new Error('共通アカウントにログインしてください。');
  let opening = 0, ledger = null;
  const emit = () => {
    if (ledger === null) return;
    const total = Object.values(ledger).reduce((sum, entry) => sum + (Number(entry?.amount) || 0), opening);
    onChange(Number.isSafeInteger(total) ? total : null);
  };
  const stopWallet = onValue(ref(db, `wallets/${uid}`), (snapshot) => { opening = Number(snapshot.val()?.balance) || 0; emit(); }, onError);
  const stopLedger = onValue(ref(db, `walletTransactions/${uid}`), (snapshot) => { ledger = snapshot.val() || {}; emit(); }, onError);
  return () => { stopWallet(); stopLedger(); };
}

export function recordSharedAward(uid, transactionId, amount, game, details = {}) {
  if (!uid || !/^[A-Za-z0-9_-]{1,180}$/.test(transactionId)) throw new Error('ポイント取引情報が不正です。');
  if (!Number.isSafeInteger(amount) || amount === 0) throw new Error('ポイント額が不正です。');
  return runTransaction(ref(db, `walletTransactions/${uid}/${transactionId}`), (current) => current || {
    amount, game, details, currency: 'JPY', createdAt: Date.now(),
  }, undefined, false);
}

export async function migrateLegacyBalance(uid, migrationId, legacyTotal, game) {
  if (!Number.isSafeInteger(legacyTotal) || legacyTotal < 0) throw new Error('旧残高が不正です。');
  const snapshot = await get(ref(db, `walletTransactions/${uid}`));
  let currentGameTotal = 0;
  snapshot.forEach((child) => { if (child.child('game').val() === game) currentGameTotal += Number(child.child('amount').val()) || 0; });
  const delta = legacyTotal - currentGameTotal;
  if (delta === 0) return null;
  return recordSharedAward(uid, migrationId, delta, game, { action: 'legacy_migration', source: 'legacy_balance' });
}
