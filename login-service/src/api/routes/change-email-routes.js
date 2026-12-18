import { changeEmail, ChangeEmailError } from '../../services/change-email.js';

export function registerChangeEmailRoutes(app, { execute = changeEmail } = {}) {
  for (const step of ['begin', 'verify']) {
    app.post(`/api/v2/accounts/change-email/${step}`, async (req, res) => {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once('close', cancel);
      res.setHeader('Cache-Control', 'no-store');
      try {
        const result = await execute(step, req.body, { signal: controller.signal });
        if (!res.destroyed) res.json({ ok: true, ...result });
      } catch (error) {
        if (res.destroyed) return;
        const known = error instanceof ChangeEmailError;
        res.status(known ? error.status : 500).json({ ok: false, code: known ? error.code : 'CHANGE_EMAIL_FAILED', error: known ? error.message : '换绑邮箱失败' });
      } finally { res.off('close', cancel); }
    });
  }
}
