// Sign-up dialog and account panel, shared by the overview (index.html) and
// the input panel (input.html) - styles in css/account.css. The Firebase side
// (creating the account and its courts, passwords, adding/removing courts)
// lives in js/auth.js; this file is only the UI.
//
//   initAccountUi({ onLogin, onLogout })  once per page
//   openSignUp()                          "Create account" dialog
//   openAccountPanel()                    account info, courts, password, log out
//   setAccountUser(user)                  from the page's watchAccount() callback

import {
    signUp, sendPasswordLink, changePassword, addCourt, removeCourt, courtsOf, canManageCourts,
    accountDeletionPlan, deleteAccount,
    INITIAL_COURTS, MAX_COURTS, MIN_PASSWORD_LENGTH,
} from "./auth.js?v=4";
import { showToast } from "./toast.js?v=4";

let currentUser = null;
/** Org whose courts the panel shows - admins pick any org, everybody else sees their own. */
let courtsOrgId = null;
let options = { onLogin: null, onLogout: null };
let signUpDialog, accountDialog, backdrop;

// ========================================= Helpers ===================================== //

/** Small element builder - text is always set as text, never as HTML. */
function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
        if (value == null || value === false) continue;
        if (key === 'text') node.textContent = value;
        else if (key === 'class') node.className = value;
        else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value === true ? '' : value);
    }
    node.append(...children.flat().filter((c) => c != null && c !== false));
    return node;
}

const icon = (name) => el('i', { class: 'material-symbols-rounded', 'aria-hidden': 'true', text: name });

function setError(node, message) {
    node.textContent = message || '';
    node.classList.toggle('acc_hidden', !message);
}

/** Disables a button with a busy label while `task` runs. */
async function busy(button, label, task) {
    const original = button.textContent;
    button.disabled = true;
    button.textContent = label;
    try {
        return await task();
    } finally {
        button.disabled = false;
        button.textContent = original;
    }
}

// Opened non-modal with a backdrop of their own, like the overview's login:
// a modal <dialog> makes the rest of the page inert, and password managers'
// fill menus sit there
function open(dialog) {
    [signUpDialog, accountDialog].forEach((d) => { if (d !== dialog && d.open) d.close(); });
    if (!dialog.open) dialog.show();
    document.documentElement.classList.add('acc_open');
}

function closeAll() {
    [signUpDialog, accountDialog].forEach((d) => { if (d.open) d.close(); });
}

function onDialogClose() {
    if (!signUpDialog.open && !accountDialog.open) document.documentElement.classList.remove('acc_open');
}

// ========================================= Sign-up ===================================== //

function buildSignUp() {
    const error = el('p', { class: 'acc_error acc_hidden', role: 'alert' });
    const submit = el('button', { type: 'submit', class: 'acc_primary', text: 'Create account' });
    const form = el('form', { method: 'post', action: '#' },
        el('div', { class: 'acc_head' },
            el('h2', { id: 'signup_title', text: 'Create account' }),
            el('button', { type: 'button', class: 'acc_close', 'aria-label': 'Close', title: 'Close', onclick: () => signUpDialog.close() }, icon('close'))),
        el('p', { class: 'acc_intro', text: `Creating an account sets up a new team or organisation with ${INITIAL_COURTS} courts - add or remove courts later in your account.` }),
        el('label', { for: 'signup_org', text: 'Name of your new team or organisation' }),
        el('input', { type: 'text', id: 'signup_org', name: 'organization', autocomplete: 'organization', required: true, maxlength: 60, placeholder: 'e.g. Roundnet Hamburg', 'aria-describedby': 'signup_org_hint' }),
        el('p', { class: 'acc_note acc_field_hint', id: 'signup_org_hint', text: 'Shown on the overview next to your courts. Want to join an existing organisation instead? Ask its admin for an account.' }),
        el('label', { for: 'signup_email', text: 'Email' }),
        el('input', { type: 'email', id: 'signup_email', name: 'email', autocomplete: 'username', required: true }),
        el('label', { for: 'signup_password', text: `Password (min. ${MIN_PASSWORD_LENGTH} characters)` }),
        el('input', { type: 'password', id: 'signup_password', name: 'new-password', autocomplete: 'new-password', required: true, minlength: MIN_PASSWORD_LENGTH }),
        el('label', { for: 'signup_password2', text: 'Repeat password' }),
        el('input', { type: 'password', id: 'signup_password2', autocomplete: 'new-password', required: true, minlength: MIN_PASSWORD_LENGTH }),
        error,
        el('div', { class: 'acc_actions' },
            el('button', { type: 'button', class: 'acc_link', text: 'I already have an account', onclick: () => { signUpDialog.close(); options.onLogin?.(); } }),
            submit));

    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        setError(error, '');
        const password = form.querySelector('#signup_password').value;
        if (password !== form.querySelector('#signup_password2').value) {
            setError(error, "The passwords don't match.");
            return;
        }
        const message = await busy(submit, 'Creating…', () => signUp({
            orgName: form.querySelector('#signup_org').value,
            email: form.querySelector('#signup_email').value,
            password,
        }));
        if (message) {
            setError(error, message);
            return;
        }
        form.reset();
        signUpDialog.close();
        showToast('✅', 'Account created - welcome!', 4000);
    });

    return el('dialog', { class: 'acc_dialog', 'aria-labelledby': 'signup_title' }, form);
}

export function openSignUp() {
    setError(signUpDialog.querySelector('.acc_error'), '');
    open(signUpDialog);
    signUpDialog.querySelector('#signup_org').focus();
}

// ========================================= Account panel ===================================== //

/** Orgs the account sees courts of, as [{ id, name }] - own org first (see loadAccount()). */
function orgsOf(user) {
    const orgs = new Map();
    user.courts.forEach((c) => { if (!orgs.has(c.org)) orgs.set(c.org, c.orgName); });
    return [...orgs].map(([id, name]) => ({ id, name }));
}

function renderCourts(user) {
    const orgs = orgsOf(user);
    if (!user.isAdmin || !orgs.some((o) => o.id === courtsOrgId)) courtsOrgId = user.orgId || orgs[0]?.id || null;
    const orgId = courtsOrgId;
    const courts = courtsOf(user, orgId);
    const canManage = canManageCourts(user, orgId);
    const error = el('p', { class: 'acc_error acc_hidden', role: 'alert' });

    const rows = courts.map((court) => el('li', { class: 'acc_court' },
        el('span', { class: 'acc_court_name', text: `Court ${court.court}` }),
        el('span', { class: 'acc_court_channel', text: `Channel ${court.channel}`, title: `match-${court.channel}` }),
        canManage ? el('button', {
            type: 'button', class: 'acc_icon_button',
            title: courts.length <= 1 ? 'An organisation needs at least one court' : `Remove Court ${court.court}`,
            'aria-label': `Remove Court ${court.court}`,
            disabled: courts.length <= 1,
            onclick: async (event) => {
                const ok = window.confirm(`Remove Court ${court.court} of ${court.orgName}?\n\nIts score data is deleted, and stream links to it stop working.`);
                if (!ok) return;
                const button = event.currentTarget;
                button.disabled = true;
                const message = await removeCourt(currentUser, court.channel);
                if (message) {
                    button.disabled = false;
                    setError(error, message);
                } else {
                    showToast('🗑️', `Court ${court.court} removed`, 2500);
                }
            },
        }, icon('delete')) : null));

    const add = canManage ? el('button', {
        type: 'button', class: 'acc_secondary acc_add',
        disabled: courts.length >= MAX_COURTS,
        title: courts.length >= MAX_COURTS ? `Up to ${MAX_COURTS} courts` : null,
        onclick: async (event) => {
            setError(error, '');
            const message = await busy(event.currentTarget, 'Adding…', () => addCourt(currentUser, orgId));
            if (message) setError(error, message);
            else showToast('✅', 'Court added', 2500);
        },
    }, icon('add'), 'Add court') : null;

    // Admins manage the courts of every org - pick which one
    const picker = user.isAdmin && orgs.length > 1 ? el('select', {
        class: 'acc_select', 'aria-label': 'Organisation',
        onchange: (event) => {
            courtsOrgId = event.currentTarget.value;
            const section = accountDialog.querySelector('.acc_courts_section');
            if (section) section.replaceWith(renderCourts(currentUser));
        },
    }, orgs.map((o) => el('option', { value: o.id, selected: o.id === orgId, text: o.name }))) : null;

    return el('section', { class: 'acc_section acc_courts_section' },
        el('h3', { text: 'Courts' }),
        picker,
        courts.length
            ? el('ul', { class: 'acc_courts' }, rows)
            : el('p', { class: 'acc_note', text: 'No courts assigned to your organisation.' }),
        canManage ? null : el('p', { class: 'acc_note', text: `The courts of ${user.orgName} are managed by an admin.` }),
        error,
        add);
}

function renderPassword(user) {
    const error = el('p', { class: 'acc_error acc_hidden', role: 'alert' });
    const save = el('button', { type: 'submit', class: 'acc_primary', text: 'Save password' });
    const form = el('form', { class: 'acc_password_form acc_hidden', method: 'post', action: '#' },
        // Hidden username, so password managers store the new password for the right account
        el('input', { type: 'email', name: 'email', autocomplete: 'username', value: user.email, hidden: true, readonly: true }),
        el('label', { for: 'acc_current_password', text: 'Current password' }),
        el('input', { type: 'password', id: 'acc_current_password', autocomplete: 'current-password', required: true }),
        el('label', { for: 'acc_new_password', text: 'New password' }),
        el('input', { type: 'password', id: 'acc_new_password', autocomplete: 'new-password', required: true, minlength: MIN_PASSWORD_LENGTH }),
        el('label', { for: 'acc_new_password2', text: 'Repeat new password' }),
        el('input', { type: 'password', id: 'acc_new_password2', autocomplete: 'new-password', required: true, minlength: MIN_PASSWORD_LENGTH }),
        el('div', { class: 'acc_actions' },
            el('button', { type: 'button', class: 'acc_secondary', text: 'Cancel', onclick: () => toggleForm(false) }),
            save));

    const toggle = el('button', { type: 'button', class: 'acc_secondary', onclick: () => toggleForm(true) }, icon('password'), 'Change password');
    const reset = el('button', {
        type: 'button', class: 'acc_secondary',
        onclick: async (event) => {
            setError(error, '');
            const message = await busy(event.currentTarget, 'Sending…', () => sendPasswordLink(currentUser.email));
            if (message) setError(error, message);
            else showToast('📧', `Reset link sent to ${currentUser.email}`, 5000);
        },
    }, icon('mail'), 'Email me a reset link');
    const buttons = el('div', { class: 'acc_row' }, toggle, reset);

    function toggleForm(show) {
        form.reset();
        setError(error, '');
        form.classList.toggle('acc_hidden', !show);
        buttons.classList.toggle('acc_hidden', show);
        if (show) form.querySelector('#acc_current_password').focus();
    }

    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        setError(error, '');
        const next = form.querySelector('#acc_new_password').value;
        if (next !== form.querySelector('#acc_new_password2').value) {
            setError(error, "The new passwords don't match.");
            return;
        }
        const message = await busy(save, 'Saving…', () => changePassword(form.querySelector('#acc_current_password').value, next));
        if (message) {
            setError(error, message);
            return;
        }
        toggleForm(false);
        showToast('✅', 'Password changed', 2500);
    });

    return el('section', { class: 'acc_section' },
        el('h3', { text: 'Password' }),
        buttons,
        form,
        error);
}

/** Text of the deletion warning - what goes and what stays. */
function deletionWarning(user, plan) {
    const courts = plan.courts.map((c) => c.court).join(', ');
    if (plan.deletesOrg) {
        return `This deletes your login and ${user.orgName} with all its courts (${plan.courts.length === 1 ? 'Court' : 'Courts'} ${courts}): `
            + 'their scores, settings and stream links stop working for good. This can\'t be undone.';
    }
    if (user.isOwner) {
        return `This deletes your login. ${user.orgName} and its courts stay for the ${plan.otherAccounts === 1 ? 'other account' : `${plan.otherAccounts} other accounts`}, `
            + 'one of which takes over managing the courts. This can\'t be undone.';
    }
    if (plan.consoleOrg) {
        return `This deletes your login. ${user.orgName} and its courts are managed by an admin and stay as they are. This can't be undone.`;
    }
    return "This deletes your login. This can't be undone.";
}

function renderDelete(user) {
    const error = el('p', { class: 'acc_error acc_hidden', role: 'alert' });
    const warning = el('p', { class: 'acc_warning', text: 'Checking what would be deleted…' });
    const confirmButton = el('button', { type: 'submit', class: 'acc_danger', text: 'Delete account', disabled: true });
    const form = el('form', { class: 'acc_delete_form acc_hidden', method: 'post', action: '#' },
        warning,
        el('input', { type: 'email', name: 'email', autocomplete: 'username', value: user.email, hidden: true, readonly: true }),
        el('label', { for: 'acc_delete_password', text: 'Confirm with your password' }),
        el('input', { type: 'password', id: 'acc_delete_password', autocomplete: 'current-password', required: true }),
        el('p', { class: 'acc_note', text: 'Forgot your password? Use "Email me a reset link" above.' }),
        el('div', { class: 'acc_actions' },
            el('button', { type: 'button', class: 'acc_secondary', text: 'Cancel', onclick: () => toggleForm(false) }),
            confirmButton));
    const open = el('button', { type: 'button', class: 'acc_secondary acc_danger_text', onclick: () => toggleForm(true) }, icon('delete_forever'), 'Delete account…');

    async function toggleForm(show) {
        form.reset();
        setError(error, '');
        form.classList.toggle('acc_hidden', !show);
        open.classList.toggle('acc_hidden', show);
        if (!show) return;
        form.querySelector('#acc_delete_password').focus();
        confirmButton.disabled = true;
        warning.textContent = 'Checking what would be deleted…';
        try {
            warning.textContent = deletionWarning(currentUser, await accountDeletionPlan(currentUser));
            confirmButton.disabled = false;
        } catch (err) {
            console.warn('[Account] deletion plan failed', err?.code || err?.message);
            warning.textContent = "Couldn't check what would be deleted - please try again later.";
        }
    }

    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        setError(error, '');
        const message = await busy(confirmButton, 'Deleting…', () => deleteAccount(currentUser, form.querySelector('#acc_delete_password').value));
        if (message) {
            setError(error, message);
            return;
        }
        accountDialog.close();
        showToast('🗑️', 'Your account was deleted', 4000);
    });

    return el('section', { class: 'acc_section acc_delete' },
        el('h3', { text: 'Delete account' }),
        open,
        form,
        error);
}

function renderAccountPanel() {
    const user = currentUser;
    if (!user) {
        accountDialog.replaceChildren();
        return;
    }
    accountDialog.replaceChildren(
        el('div', { class: 'acc_head' },
            el('h2', { id: 'account_title', text: 'Account' }),
            el('button', { type: 'button', class: 'acc_close', 'aria-label': 'Close', title: 'Close', onclick: () => accountDialog.close() }, icon('close'))),
        el('div', { class: 'acc_identity' },
            el('span', { class: 'acc_avatar', 'aria-hidden': 'true' }, icon('account_circle')),
            el('div', { class: 'acc_identity_text' },
                el('span', { class: 'acc_email', text: user.email }),
                // "Org | Owner" (manages the org's courts) or "Org | Operator"; admins
                // get "Admin" in addition - without an org only that
                el('span', { class: 'acc_org', text: [
                    user.orgId ? user.orgName : null,
                    user.isOwner ? 'Owner' : (user.isAdmin ? null : 'Operator'),
                    user.isAdmin ? 'Admin' : null,
                ].filter(Boolean).join(' | ') })),
            el('button', {
                type: 'button', class: 'acc_primary acc_logout',
                onclick: () => { accountDialog.close(); options.onLogout?.(); },
            }, icon('logout'), 'Log out')),
        renderCourts(user),
        renderPassword(user),
        renderDelete(user));
}

export function openAccountPanel() {
    if (!currentUser) return;
    renderAccountPanel();
    open(accountDialog);
    accountDialog.querySelector('.acc_close').focus();
}

/** Called with every account change - keeps an open panel up to date. */
export function setAccountUser(user) {
    currentUser = user;
    if (!user) {
        if (accountDialog?.open) accountDialog.close();
        return;
    }
    // Rebuilding an open panel would throw away a half-typed password - only the courts change on a refresh
    if (accountDialog?.open) {
        const courts = accountDialog.querySelector('.acc_courts_section');
        if (courts) courts.replaceWith(renderCourts(user));
    }
}

// ========================================= Init ===================================== //

/**
 * Builds the dialogs once per page.
 * @param {Object} opts
 * @param {Function} [opts.onLogin] - "I already have an account" in the sign-up dialog
 * @param {Function} [opts.onLogout] - "Log out" in the account panel
 */
export function initAccountUi(opts = {}) {
    if (signUpDialog) return;
    options = { ...options, ...opts };
    backdrop = el('div', { class: 'acc_backdrop', 'aria-hidden': 'true', onclick: closeAll });
    signUpDialog = buildSignUp();
    accountDialog = el('dialog', { class: 'acc_dialog acc_account', 'aria-labelledby': 'account_title' });
    [signUpDialog, accountDialog].forEach((d) => d.addEventListener('close', onDialogClose));
    document.body.append(backdrop, signUpDialog, accountDialog);
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && (signUpDialog.open || accountDialog.open)) closeAll();
    });
}
