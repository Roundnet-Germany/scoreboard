// Sign-in and account (org, role, courts), shared by every page: the input
// panel, the overview (index.html) and the spectator view (display.html).
// Firebase Auth keeps the session per site, so signing in on one page signs
// in on all of them. No jQuery, no DOM.

import { get, ref, update, query, orderByChild, equalTo } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js";
import {
    db, auth, signInWithEmailAndPassword, signOut, onAuthStateChanged,
    createUserWithEmailAndPassword, sendPasswordResetEmail, updatePassword, reauthenticateWithCredential, EmailAuthProvider,
} from "./firebase_config.js?v=4";
import { User } from "./User.js?v=4";

// Every org (federation/organiser) operates its own courts 1..n. Data is still
// stored under match-<channel>, so LED boards and bridges don't need to know
// about any of this - the mapping lives in orgs/<org>/channels/<channel> = <court>.
// Structure and read access: see database.rules.json.

/**
 * Courts of an org as [{ org, orgName, court, channel }], sorted by court.
 * Firebase sometimes returns objects with numeric keys as a sparse array
 * (index = channel) - Object.entries plus the null filter covers both.
 */
export function courtsOfOrg(orgId, org) {
    return Object.entries(org?.channels || {})
        .filter(([, court]) => court != null)
        .map(([channel, court]) => ({ org: orgId, orgName: org.name || orgId, court: Number(court), channel: Number(channel) }))
        .sort((a, b) => a.court - b.court);
}

/** Internal channel number for a court of an org, or null. */
export async function resolveCourt(orgId, court) {
    if (!/^[\w-]+$/.test(orgId) || !/^\d+$/.test(court)) return null;
    try {
        const snap = await get(ref(db, `orgs/${orgId}`));
        const match = courtsOfOrg(orgId, snap.val()).find((c) => c.court === Number(court));
        return match ? match.channel : null;
    } catch (err) {
        console.warn("[Auth] resolveCourt error", orgId, court, err?.code || err?.message);
        return null;
    }
}

/**
 * Loads org, role and courts of the signed-in Firebase user. Admins get the
 * courts of all orgs (their own first). Returns null if the account has no
 * entry, or neither an org nor the admin role.
 */
export async function loadAccount(firebaseUser) {
    const [accountSnap, orgsSnap] = await Promise.all([
        get(ref(db, `accounts/${firebaseUser.uid}`)),
        get(ref(db, 'orgs')),
    ]);
    const orgId = accountSnap.val()?.org || null;
    const isAdmin = accountSnap.val()?.role === 'admin';
    const orgs = orgsSnap.val() || {};
    if (!orgId && !isAdmin) return null;

    let courts = courtsOfOrg(orgId, orgs[orgId]);
    if (isAdmin) {
        const otherOrgs = Object.keys(orgs).filter((id) => id !== orgId).sort();
        courts = courts.concat(otherOrgs.flatMap((id) => courtsOfOrg(id, orgs[id])));
    }

    return new User({
        email: firebaseUser.email,
        orgId,
        orgName: orgs[orgId]?.name || (isAdmin ? 'Admin' : orgId),
        courts,
        isAdmin,
        isOwner: !!orgId && orgs[orgId]?.owner === firebaseUser.uid,
    });
}

/** Callbacks of watchAccount(), for refreshAccount(). */
const accountListeners = new Set();
/**
 * Set while signUp() runs: Firebase reports the new user as signed in before
 * its account entry exists - watchAccount() waits for it instead of reporting
 * 'no-org' (which makes the pages sign out again).
 */
let pendingSignUp = null;

/**
 * Calls onChange on every sign-in state change: (user) with a User, or
 * (null, reason) - reason 'signed-out', 'no-org' (account not linked to an org)
 * or 'error' (couldn't be loaded). The first call comes once Firebase knows
 * whether a session from an earlier visit is still valid. After a change in
 * the account panel (courts added or removed) it's called again with the
 * reloaded User and reason 'refresh'.
 * @returns {Function} unsubscribe
 */
export function watchAccount(onChange) {
    accountListeners.add(onChange);
    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
        if (!firebaseUser) {
            onChange(null, 'signed-out');
            return;
        }
        if (pendingSignUp) await pendingSignUp.catch(() => {});
        // Signed out again meanwhile (e.g. the sign-up failed and was undone)
        if (auth.currentUser?.uid !== firebaseUser.uid) return;
        let user = null;
        try {
            user = await loadAccount(firebaseUser);
        } catch (err) {
            console.error("[Auth] loadAccount error", err?.code || err?.message, err);
            onChange(null, 'error');
            return;
        }
        onChange(user, user ? null : 'no-org');
    });
    return () => {
        accountListeners.delete(onChange);
        unsubscribe();
    };
}

/** Reloads the signed-in account and hands it to every watchAccount() callback. */
export async function refreshAccount() {
    if (!auth.currentUser) return null;
    const user = await loadAccount(auth.currentUser);
    accountListeners.forEach((onChange) => onChange(user, user ? 'refresh' : 'no-org'));
    return user;
}

/** Max. wait for Firebase Auth (then aborted with a timeout message). */
const AUTH_TIMEOUT_MS = 10_000;

export function withTimeout(promise, ms, timeoutMessage = 'Timeout') {
    return Promise.race([
        promise,
        new Promise((_, reject) =>
            setTimeout(() => reject(Object.assign(new Error(timeoutMessage), { code: 'auth/timeout' })), ms)
        )
    ]);
}

/**
 * Sign in via Firebase Auth (email + password). Resolves to null on success
 * (watchAccount() takes over from there) or to a message to show.
 */
export async function login(email, password) {
    if (!String(email).includes('@')) return "Please sign in with your email address.";
    try {
        await withTimeout(signInWithEmailAndPassword(auth, email, password), AUTH_TIMEOUT_MS, 'Sign-in is taking too long.');
        return null;
    } catch (err) {
        if (err.code === 'auth/timeout') return "Sign-in is taking too long. Please try again.";
        if (['auth/invalid-credential', 'auth/wrong-password', 'auth/user-not-found'].includes(err.code)) {
            return "Wrong email or password. Please try again.";
        }
        return err.message || "Sign-in failed.";
    }
}

export function logout() {
    return signOut(auth);
}

// ===================================== Self-service accounts ===================================== //
// Anyone can create an account on the site: a Firebase Auth user, its own org
// (owner = uid) and three courts on fresh channels, written in one update so
// database.rules.json can check them together. The owner then adds and removes
// courts in the account panel (js/accountPanel.js) - at least one stays.

/** Courts a new account starts with. */
export const INITIAL_COURTS = 3;
/** Most courts a self-service org can add in the account panel. */
export const MAX_COURTS = 20;
export const MIN_PASSWORD_LENGTH = 8;

/** Readable message for a Firebase Auth error code. */
function authMessage(err, fallback) {
    const messages = {
        'auth/email-already-in-use': "There's already an account with this email - log in instead, or reset its password.",
        'auth/invalid-email': "That doesn't look like a valid email address.",
        'auth/weak-password': `Please choose a password with at least ${MIN_PASSWORD_LENGTH} characters.`,
        'auth/invalid-credential': "The current password is wrong.",
        'auth/wrong-password': "The current password is wrong.",
        'auth/too-many-requests': "Too many attempts - please wait a moment and try again.",
        'auth/network-request-failed': "No connection - please check your internet and try again.",
        'auth/requires-recent-login': "Please log out and in again, then try once more.",
        'auth/timeout': "This is taking too long. Please try again.",
    };
    return messages[err?.code] || err?.message || fallback;
}

/** Org ID from a name: "Roundnet Köln e.V." -> "roundnet-koln-e-v" (rules: [a-z0-9-], 2-40). */
function slugify(name) {
    const slug = String(name).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '');
    return slug.length >= 2 ? slug : `org-${slug}`.replace(/-+$/, '');
}

/** An org ID nobody has yet, based on the name. */
async function freeOrgId(name) {
    const orgs = (await get(ref(db, 'orgs'))).val() || {};
    const base = slugify(name);
    if (!orgs[base]) return base;
    for (let n = 2; ; n++) if (!orgs[`${base}-${n}`]) return `${base}-${n}`;
}

/**
 * `count` channel numbers no org has, that aren't claimed and whose
 * match-<channel> was never written - above every channel in use, so a new
 * court never shows an old match. The rules check the same; a race with a
 * second sign-up just fails the update, and the caller tries again.
 */
async function freeChannels(count) {
    const [orgsSnap, registrySnap] = await Promise.all([get(ref(db, 'orgs')), get(ref(db, 'channel_registry'))]);
    const used = new Set(Object.keys(registrySnap.val() || {}).map(Number));
    for (const org of Object.values(orgsSnap.val() || {})) {
        Object.entries(org?.channels || {}).forEach(([channel, court]) => { if (court != null) used.add(Number(channel)); });
    }
    const channels = [];
    let candidate = Math.max(0, ...used) + 1;
    while (channels.length < count && candidate < 1_000_000) {
        if (!used.has(candidate) && !(await get(ref(db, `match-${candidate}`))).exists()) channels.push(candidate);
        candidate++;
    }
    return channels;
}

/**
 * Creates an account: Firebase Auth user + own org with INITIAL_COURTS courts.
 * The user is signed in afterwards.
 * Resolves to null on success or to a message to show.
 */
export async function signUp({ orgName, email, password }) {
    orgName = String(orgName || '').trim();
    email = String(email || '').trim();
    if (orgName.length < 2 || orgName.length > 60) return "Please enter a name for your team or organisation (2-60 characters).";
    if (!email.includes('@')) return "Please enter your email address.";
    if (String(password || '').length < MIN_PASSWORD_LENGTH) return `Please choose a password with at least ${MIN_PASSWORD_LENGTH} characters.`;

    let finish;
    pendingSignUp = new Promise((resolve, reject) => { finish = { resolve, reject }; });
    pendingSignUp.catch(() => {}); // only awaited by watchAccount(), never unhandled
    let credential;
    try {
        credential = await withTimeout(createUserWithEmailAndPassword(auth, email, password), AUTH_TIMEOUT_MS);
    } catch (err) {
        finish.reject(err);
        pendingSignUp = null;
        return authMessage(err, "Couldn't create the account.");
    }

    const uid = credential.user.uid;
    let lastError = null;
    try {
        // A second sign-up at the same moment may take the same org ID or channels - then pick again
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                const [orgId, channels] = await Promise.all([freeOrgId(orgName), freeChannels(INITIAL_COURTS)]);
                if (channels.length < INITIAL_COURTS) throw new Error('No free channels found.');
                const updates = {
                    [`accounts/${uid}`]: { org: orgId, role: 'operator', email },
                    [`orgs/${orgId}`]: { name: orgName, owner: uid, channels: Object.fromEntries(channels.map((c, i) => [c, i + 1])) },
                };
                channels.forEach((c) => { updates[`channel_registry/${c}`] = orgId; });
                await update(ref(db), updates);
                lastError = null;
                break;
            } catch (err) {
                lastError = err;
                console.warn("[Auth] sign-up attempt failed", attempt + 1, err?.code || err?.message);
            }
        }
        if (lastError) {
            // Don't leave a login without an org behind - it could never be used
            await credential.user.delete().catch(() => signOut(auth));
            finish.reject(lastError);
            return "Couldn't set up your courts. Please try again.";
        }
        finish.resolve();
        return null;
    } finally {
        pendingSignUp = null;
    }
}

/** Emails a link to set a new password. Resolves to null or a message to show. */
export async function sendPasswordLink(email) {
    email = String(email || '').trim();
    if (!email.includes('@')) return "Please enter your email address first.";
    try {
        await withTimeout(sendPasswordResetEmail(auth, email), AUTH_TIMEOUT_MS);
        return null;
    } catch (err) {
        // Unknown addresses aren't reported (email enumeration protection) - same message for both
        if (err?.code === 'auth/user-not-found') return null;
        return authMessage(err, "Couldn't send the email.");
    }
}

/** Changes the signed-in user's password. Resolves to null or a message to show. */
export async function changePassword(currentPassword, newPassword) {
    const user = auth.currentUser;
    if (!user) return "You're not signed in anymore.";
    if (newPassword.length < MIN_PASSWORD_LENGTH) return `Please choose a password with at least ${MIN_PASSWORD_LENGTH} characters.`;
    try {
        await withTimeout(reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, currentPassword)), AUTH_TIMEOUT_MS);
        await withTimeout(updatePassword(user, newPassword), AUTH_TIMEOUT_MS);
        return null;
    } catch (err) {
        return authMessage(err, "Couldn't change the password.");
    }
}

/** Courts of the account's own org (admins' User.courts hold every org's). */
export function ownCourts(user) {
    return courtsOf(user, user.orgId);
}

/** Courts of an org, as far as the account sees them (admins: every org). */
export function courtsOf(user, orgId) {
    return user.courts.filter((c) => c.org === orgId);
}

/** Whether the account may add and remove an org's courts: its owner, or any admin. */
export function canManageCourts(user, orgId) {
    return !!user && !!orgId && (user.isAdmin || (user.isOwner && orgId === user.orgId));
}

/** Adds a court (next number) on a fresh channel to an org. Resolves to null or a message. */
export async function addCourt(user, orgId = user?.orgId) {
    if (!canManageCourts(user, orgId)) return "Courts of this organisation are managed by an admin.";
    const courts = courtsOf(user, orgId);
    if (courts.length >= MAX_COURTS) return `An organisation can have up to ${MAX_COURTS} courts.`;
    const court = Math.max(0, ...courts.map((c) => c.court)) + 1;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const [channel] = await freeChannels(1);
            await update(ref(db), {
                [`orgs/${orgId}/channels/${channel}`]: court,
                [`channel_registry/${channel}`]: orgId,
            });
            await refreshAccount();
            return null;
        } catch (err) {
            console.warn("[Auth] addCourt attempt failed", attempt + 1, err?.code || err?.message);
        }
    }
    return "Couldn't add the court. Please try again.";
}

/**
 * Removes a court: its mapping, the channel claim and its match data, plus a
 * Playerzone live entry still pointing at it - in one update, while the
 * channel is still the org's. The last court of an org can't be removed.
 */
export async function removeCourt(user, channel) {
    const entry = user?.courtForChannel(channel);
    if (!entry) return "This court isn't one you can manage.";
    if (!canManageCourts(user, entry.org)) return "Courts of this organisation are managed by an admin.";
    if (courtsOf(user, entry.org).length <= 1) return "An organisation needs at least one court.";
    try {
        const updates = {
            [`match-${channel}`]: null,
            [`orgs/${entry.org}/channels/${channel}`]: null,
            [`channel_registry/${channel}`]: null,
        };
        const liveGames = (await get(ref(db, 'live_games'))).val() || {};
        Object.entries(liveGames).forEach(([gameId, game]) => {
            if (Number(game?.channel) === channel) updates[`live_games/${gameId}`] = null;
        });
        await update(ref(db), updates);
        await refreshAccount();
        return null;
    } catch (err) {
        console.warn("[Auth] removeCourt failed", err?.code || err?.message);
        return "Couldn't remove the court. Please try again.";
    }
}

// ======================================== Deleting an account ======================================== //

/** UIDs of the other accounts of the user's org (rules: query on accounts by own org). */
async function otherOrgAccounts(user) {
    if (!user?.orgId) return [];
    const snap = await get(query(ref(db, 'accounts'), orderByChild('org'), equalTo(user.orgId)));
    return Object.keys(snap.val() || {}).filter((uid) => uid !== auth.currentUser?.uid);
}

/**
 * What deleting the account would do, for the warning in the account panel:
 * { deletesOrg, courts, otherAccounts, consoleOrg }. The org with all its
 * courts goes only if it's a self-service org and this is its last account;
 * with further accounts, ownership passes to one of them. Orgs from the
 * console stay as they are (managed by an admin).
 */
export async function accountDeletionPlan(user) {
    const others = await otherOrgAccounts(user);
    return {
        deletesOrg: !!user.isOwner && others.length === 0,
        courts: ownCourts(user),
        otherAccounts: others.length,
        consoleOrg: !!user.orgId && !user.isOwner,
        others,
    };
}

/**
 * Deletes the signed-in account: confirms the password first (Firebase only
 * deletes users who signed in recently), then removes the account entry - with
 * the org, its courts, their match data, channel claims and Playerzone live
 * entries if it's the last account of a self-service org, else handing the
 * org's ownership on - and finally the Firebase Auth user. Signs out.
 * Resolves to null or a message to show.
 */
export async function deleteAccount(user, password) {
    const firebaseUser = auth.currentUser;
    if (!firebaseUser || !user) return "You're not signed in anymore.";
    try {
        await withTimeout(reauthenticateWithCredential(firebaseUser, EmailAuthProvider.credential(firebaseUser.email, password)), AUTH_TIMEOUT_MS);
    } catch (err) {
        return authMessage(err, "Couldn't confirm your password.");
    }
    try {
        const plan = await accountDeletionPlan(user);
        const updates = { [`accounts/${firebaseUser.uid}`]: null };
        if (plan.deletesOrg) {
            updates[`orgs/${user.orgId}`] = null;
            const channels = new Set(plan.courts.map((c) => c.channel));
            channels.forEach((channel) => {
                updates[`match-${channel}`] = null;
                updates[`channel_registry/${channel}`] = null;
            });
            const liveGames = (await get(ref(db, 'live_games'))).val() || {};
            Object.entries(liveGames).forEach(([gameId, game]) => {
                if (channels.has(Number(game?.channel))) updates[`live_games/${gameId}`] = null;
            });
        } else if (user.isOwner) {
            updates[`orgs/${user.orgId}/owner`] = plan.others[0];
        }
        await update(ref(db), updates);
    } catch (err) {
        console.warn("[Auth] deleting account data failed", err?.code || err?.message);
        return "Couldn't delete your account. Please try again.";
    }
    try {
        await withTimeout(firebaseUser.delete(), AUTH_TIMEOUT_MS);
    } catch (err) {
        // The data is gone already - without it the login can't do anything; sign out at least
        console.warn("[Auth] deleting the login failed", err?.code || err?.message);
        await signOut(auth).catch(() => {});
    }
    return null;
}
