import type { MailMessage } from './mailer.js';

const SHOP_NAME = 'ZyroCommerce';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function layout(
  heading: string,
  paragraphs: string[],
  action: { label: string; url: string },
): string {
  const body = paragraphs.map((p) => `<p style="margin:0 0 16px">${escapeHtml(p)}</p>`).join('');
  return `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#111;max-width:560px;margin:0 auto;padding:24px">
<h1 style="font-size:20px;margin:0 0 16px">${escapeHtml(heading)}</h1>${body}
<p style="margin:24px 0"><a href="${escapeHtml(action.url)}" style="background:#111;color:#fff;padding:12px 20px;border-radius:6px;text-decoration:none;display:inline-block">${escapeHtml(action.label)}</a></p>
<p style="font-size:13px;color:#555">If the button does not work, copy this link into your browser:<br>${escapeHtml(action.url)}</p>
</body></html>`;
}

export function magicLinkEmail(to: string, url: string, minutes: number): MailMessage {
  const intro = `Use the button below to sign in to ${SHOP_NAME}. The link works once and expires in ${String(minutes)} minutes.`;
  const ignore = 'If you did not ask to sign in, you can ignore this email.';
  return {
    to,
    subject: `Your ${SHOP_NAME} sign-in link`,
    text: `${intro}\n\n${url}\n\n${ignore}\n`,
    html: layout('Sign in', [intro, ignore], { label: 'Sign in', url }),
  };
}

export function passwordResetEmail(to: string, url: string, minutes: number): MailMessage {
  const intro = `Someone asked to reset the password for your ${SHOP_NAME} admin account. The link works once and expires in ${String(minutes)} minutes.`;
  const ignore = 'If this was not you, ignore this email. Your password stays the same.';
  return {
    to,
    subject: `Reset your ${SHOP_NAME} admin password`,
    text: `${intro}\n\n${url}\n\n${ignore}\n`,
    html: layout('Reset your password', [intro, ignore], { label: 'Choose a new password', url }),
  };
}
