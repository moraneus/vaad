// First-run screen for the master admin. Shown instead of the app shell while
// the session reports mustSetPassword (signed in with the bootstrap password):
// every admin endpoint refuses until a real one is set, so there is nothing
// else to show. Needs no current password and no Google recovery account.

import { refreshSession, refreshAll } from '../api.js';
import { changeAdminPassword, logout } from '../store.js';
import { esc } from '../utils.js';
import { setHTML, toast } from '../ui.js';
import { t } from '../i18n.js';
import { wireLiveValidator, validatePassword } from '../password.js';

export function renderSetPassword(onDone) {
  const root = document.getElementById('app');
  setHTML(root, `
    <div class="auth-screen">
      <section class="auth-main">
        <form id="sp-form" class="vstack" style="max-width:420px; margin:auto; padding:24px">
          <h2 style="margin:0">${esc(t('login.setInitialAdminPassword'))}</h2>
          <div class="field field--required">
            <label class="field__label" for="sp-next">${esc(t('settings.password.field.next'))}</label>
            <input class="input" id="sp-next" type="password" autocomplete="new-password" />
            <div id="sp-validator"></div>
          </div>
          <div class="field field--required">
            <label class="field__label" for="sp-confirm">${esc(t('settings.password.field.confirm'))}</label>
            <input class="input" id="sp-confirm" type="password" autocomplete="new-password" />
          </div>
          <div class="hstack" style="gap:8px">
            <button class="btn btn--primary" id="sp-save" type="submit" disabled>${esc(t('common.save'))}</button>
            <button class="btn btn--ghost" id="sp-logout" type="button">${esc(t('logout'))}</button>
          </div>
        </form>
      </section>
    </div>
  `);
  const next = root.querySelector('#sp-next');
  const confirm = root.querySelector('#sp-confirm');
  const save = root.querySelector('#sp-save');
  wireLiveValidator(next, root.querySelector('#sp-validator'), t, (v) => { save.disabled = !v.ok; });

  root.querySelector('#sp-logout').addEventListener('click', async () => {
    try { await logout(); } catch { /* ignore */ }
    location.hash = '';
    location.reload();
  });
  root.querySelector('#sp-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (next.value !== confirm.value) { toast(t('login.passwordsDontMatch'), 'warning'); return; }
    if (!validatePassword(next.value).ok) { toast(t('pw.policy.failed'), 'warning'); return; }
    save.disabled = true;
    try {
      await changeAdminPassword('', next.value);
      toast(t('settings.password.changed'), 'success');
      await refreshSession();
      await refreshAll();
      onDone();
    } catch (err) {
      save.disabled = false;
      // The server's text is Hebrew-only; translate on the client.
      toast(err?.data?.passwordPolicy ? t('pw.policy.failed') : t('common.error'), 'danger');
    }
  });
}
