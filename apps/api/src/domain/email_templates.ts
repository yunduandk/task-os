/**
 * Email templates for various notification types
 */

export interface VerificationCodeEmailData {
  code: string;
  expiresInMinutes: number;
}

/**
 * Generate HTML email for verification code
 */
export function verificationCodeEmailHtml(data: VerificationCodeEmailData): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>验证码 - Task OS</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      line-height: 1.6;
      color: #333;
      max-width: 600px;
      margin: 0 auto;
      padding: 20px;
      background-color: #f9f9f9;
    }
    .container {
      background-color: #ffffff;
      border-radius: 8px;
      padding: 40px;
      box-shadow: 0 2px 4px rgba(0, 0, 0, 0.1);
    }
    .logo {
      text-align: center;
      margin-bottom: 30px;
    }
    .logo h1 {
      color: #4F46E5;
      margin: 0;
      font-size: 24px;
    }
    .code-container {
      text-align: center;
      margin: 30px 0;
    }
    .code {
      display: inline-block;
      font-size: 32px;
      font-weight: bold;
      letter-spacing: 8px;
      color: #4F46E5;
      background-color: #EEF2FF;
      padding: 20px 40px;
      border-radius: 8px;
    }
    .info {
      color: #666;
      font-size: 14px;
      margin-top: 20px;
    }
    .warning {
      color: #DC2626;
      font-size: 13px;
      margin-top: 30px;
      padding-top: 20px;
      border-top: 1px solid #eee;
    }
    .footer {
      text-align: center;
      margin-top: 30px;
      color: #999;
      font-size: 12px;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="logo">
      <h1>Task OS</h1>
    </div>

    <p>您好！</p>
    <p>您正在进行登录验证，请使用以下验证码完成操作：</p>

    <div class="code-container">
      <span class="code">${data.code}</span>
    </div>

    <p class="info">验证码有效期为 ${data.expiresInMinutes} 分钟，请尽快使用。</p>

    <p class="warning">
      如果您没有请求此验证码，请忽略此邮件。请勿将验证码告知他人。
    </p>

    <div class="footer">
      <p>此邮件由系统自动发送，请勿回复。</p>
      <p>&copy; ${new Date().getFullYear()} Task OS. All rights reserved.</p>
    </div>
  </div>
</body>
</html>`;
}

/**
 * Generate plain text email for verification code
 */
export function verificationCodeEmailText(data: VerificationCodeEmailData): string {
  return `Task OS 验证码

您好！

您正在进行登录验证，请使用以下验证码完成操作：

验证码：${data.code}

验证码有效期为 ${data.expiresInMinutes} 分钟，请尽快使用。

如果您没有请求此验证码，请忽略此邮件。请勿将验证码告知他人。

此邮件由系统自动发送，请勿回复。
© ${new Date().getFullYear()} Task OS. All rights reserved.`;
}

export interface NotificationEmailData {
  type: string;
  title: string;
  body: string;
  actionUrl?: string;
  actionText?: string;
}

/**
 * Generate HTML email for notifications
 */
export function notificationEmailHtml(data: NotificationEmailData): string {
  const actionButton = data.actionUrl && data.actionText
    ? `<a href="${data.actionUrl}" style="display: inline-block; background-color: #4F46E5; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; margin-top: 20px;">${data.actionText}</a>`
    : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${data.title} - Task OS</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      line-height: 1.6;
      color: #333;
      max-width: 600px;
      margin: 0 auto;
      padding: 20px;
      background-color: #f9f9f9;
    }
    .container {
      background-color: #ffffff;
      border-radius: 8px;
      padding: 40px;
      box-shadow: 0 2px 4px rgba(0, 0, 0, 0.1);
    }
    .logo {
      text-align: center;
      margin-bottom: 30px;
    }
    .logo h1 {
      color: #4F46E5;
      margin: 0;
      font-size: 24px;
    }
    .title {
      font-size: 20px;
      font-weight: 600;
      margin-bottom: 20px;
      color: #111;
    }
    .body {
      color: #333;
      white-space: pre-wrap;
    }
    .footer {
      text-align: center;
      margin-top: 30px;
      color: #999;
      font-size: 12px;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="logo">
      <h1>Task OS</h1>
    </div>

    <h2 class="title">${data.title}</h2>

    <div class="body">${data.body}</div>

    ${actionButton}

    <div class="footer">
      <p>此邮件由系统自动发送，请勿回复。</p>
      <p>&copy; ${new Date().getFullYear()} Task OS. All rights reserved.</p>
    </div>
  </div>
</body>
</html>`;
}

/**
 * Generate plain text email for notifications
 */
export function notificationEmailText(data: NotificationEmailData): string {
  let text = `Task OS - ${data.title}

${data.body}
`;

  if (data.actionUrl && data.actionText) {
    text += `\n${data.actionText}: ${data.actionUrl}\n`;
  }

  text += `
此邮件由系统自动发送，请勿回复。
© ${new Date().getFullYear()} Task OS. All rights reserved.`;

  return text;
}
