// Shared account and wallet reader for all SUNSUN games (Firebase Spark).
// Include this module from each game and call connectSharedWallet(). The
// wallet remains read-only until that game's settlement flow is migrated.
import { initializeApp, getApps } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import { getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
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
