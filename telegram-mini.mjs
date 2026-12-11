import { createPublicKey, verify } from 'node:crypto';

const telegramKey = createPublicKey({
  key: Buffer.from('302a300506032b6570032100e7bf03a2fa4602af4580703d88dda5bb59f32ed8b02a56c187fe7d34caed242d', 'hex'),
  format: 'der',
  type: 'spki',
});

export const telegramLaunchLifetime = 300_000;

export function telegramUserId(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const id = String(value);
  return /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id)) ? id : null;
}

export function verifyTelegramLaunch(data, botId, now = Date.now(), key = telegramKey) {
  if (typeof data !== 'string' || !data || data.length > 12_000) return null;
  const fields = new URLSearchParams(data);
  if (new Set(fields.keys()).size !== fields.size) return null;
  const signature = fields.get('signature') || '';
  if (!/^[\w-]{86}(?:==)?$/.test(signature)) return null;
  const sent = Number(fields.get('auth_date')) * 1000;
  if (!Number.isSafeInteger(sent) || sent > now + 30_000 || sent <= now - telegramLaunchLifetime) return null;
  const bytes = Buffer.from(signature, 'base64url');
  fields.delete('hash');
  fields.delete('signature');
  fields.sort();
  const message = botId + ':WebAppData\n' + [...fields].map(([key, value]) => key + '=' + value).join('\n');
  if (!verify(null, Buffer.from(message), key, bytes)) return null;
  try {
    const user = JSON.parse(fields.get('user'));
    const id = telegramUserId(user?.id);
    const name = [user?.first_name, user?.last_name].filter(part => typeof part === 'string').join(' ').trim().slice(0, 100);
    return id ? { id, name, username: user?.username, signature: bytes.toString('base64url'), expires: sent + telegramLaunchLifetime } : null;
  } catch {
    return null;
  }
}
