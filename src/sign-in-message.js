// Cognito substitutes its one-time code after this trigger returns the message.
export async function handler(event) {
  if (event.triggerSource !== 'CustomMessage_Authentication') return event;
  const email = event.request.userAttributes?.email;
  const code = event.request.codeParameter;
  if (!email || !code) return event;
  const origin = new URL(process.env.MEMORY_PUBLIC_ORIGIN).origin;
  event.response.emailSubject = 'Your memrize.ai sign-in link';
  event.response.emailMessage = `<html lang="en"><body style="margin:0;background:#f7f7f7;color:#171717">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 12px">
<table role="presentation" bgcolor="#ffffff" width="100%" style="max-width:480px;border:1px solid #ddd;border-radius:14px">
<tr><td style="padding:32px;font:16px/1.55 Arial,sans-serif;color:#171717">
<strong>memrize.ai</strong><h1 style="font:normal 32px/1.2 Georgia,serif">Open your workspace</h1>
<p>Your sign-in link is good for 15 minutes.</p>
<p><a ses:no-track="" href="${origin}/email-link#code=${code}&amp;email=${encodeURIComponent(email)}" style="display:inline-block;padding:12px 22px;background:#171717;color:white;border-radius:8px;text-decoration:none">Sign in to memrize.ai</a></p>
<p>You can also enter this code on the sign-in page: <strong>${code}</strong></p>
<p style="font-size:13px;color:#666">If you didn’t request this email, you can ignore it.</p>
</td></tr></table></td></tr></table></body></html>`;
  return event;
}
