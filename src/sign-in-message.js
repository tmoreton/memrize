// Cognito substitutes its one-time code after this trigger returns the message.
export async function handler(event) {
  if (event.triggerSource !== 'CustomMessage_Authentication') return event;
  const email = event.request.userAttributes?.email;
  const code = event.request.codeParameter;
  if (!email || !code) return event;
  const origin = new URL(process.env.MEMORY_PUBLIC_ORIGIN).origin;
  event.response.emailSubject = 'Your memrize.ai sign-in code';
  event.response.emailMessage = `<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;background:#f7f7f7;color:#171717">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 12px">
<table role="presentation" bgcolor="#ffffff" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;border:1px solid #ddd;border-radius:14px">
<tr><td align="center" bgcolor="#171717" style="padding:22px 20px;background:#171717;border-radius:13px 13px 0 0;color:#f2f2f2">
<img src="${origin}/email-wordmark.png" width="151" height="31" alt="memrize.ai" style="display:block;border:0;color:#f2f2f2;font:600 22px/31px -apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif">
</td></tr>
<tr><td align="center" style="padding:30px 20px;text-align:center;font:16px/1.5 Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;color:#171717">
<h1 style="margin:0 0 8px;font-size:30px;line-height:1.2;font-weight:650;letter-spacing:-1px">Your sign-in code</h1>
<p style="margin:0 0 16px;color:#505050">Enter this code in the tab where you started.</p>
<p style="margin:0 0 8px"><strong style="display:inline-block;padding:10px 14px;border-radius:8px;background:#f3f3f3;color:#171717;font:bold 32px/1.3 monospace;letter-spacing:3px">${code}</strong></p>
<p style="margin:0 0 24px;color:#666;font-size:14px">Expires in 15 minutes.</p>
<p style="margin:0 0 10px">Or use the link below.</p>
<p style="margin:0"><a ses:no-track="" href="${origin}/email-link#code=${code}&amp;email=${encodeURIComponent(email)}" style="display:inline-block;padding:12px 22px;background:#171717;color:white;border-radius:24px;font-weight:600;text-decoration:none">Sign in to memrize.ai</a></p>
<p style="margin:24px 0 0;font-size:13px;color:#666">If you didn’t request this email, you can ignore it.</p>
</td></tr></table></td></tr></table></body></html>`;
  return event;
}
