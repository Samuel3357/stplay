import crypto from 'node:crypto';

export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sem 0/O/1/I/L
export const CODE_TTL_SEC = 15 * 60;
export const TRIAL_DAYS = 10;

function secret() {
  const s = process.env.PAIR_SECRET;
  if (!s || s.length < 32) throw new Error('PAIR_SECRET ausente ou curto (mínimo 32 caracteres).');
  return s;
}

/** Hash do ID do dispositivo: o ID bruto nunca é gravado. */
export const hashDevice = (id) => crypto.createHmac('sha256', secret()).update('dev:' + id).digest('hex');

export function newCode() {
  let out = '';
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

const key = () => crypto.createHash('sha256').update('enc:' + secret()).digest();

export function encrypt(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}

export function decrypt(b64) {
  const buf = Buffer.from(b64, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'));
}

export const isDeviceId = (v) => typeof v === 'string' && /^[A-Za-z0-9]{16,64}$/.test(v);

/** Lê JSON já decodificado pelo Vercel ou recebido como texto/buffer.
 * Aceita capitalizações antigas de clientes Roku, mas não muda a identidade
 * utilizada para vinculação ou teste grátis. Nunca persiste ID bruto. */
export function requestDeviceId(req) {
  let body = req.body;
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body === 'string') {
    if (body.length > 4096) return null;
    try { body = JSON.parse(body); } catch { return null; }
  }
  if (!body || Array.isArray(body) || typeof body !== 'object') return null;
  const names = Object.keys(body);
  if (names.length > 20) return null;
  const name = names.find((n) => n.toLowerCase() === 'deviceid' || n.toLowerCase() === 'device_id');
  if (!name) return null;
  const id = body[name];
  return typeof id === 'string' ? id.trim() : null;
}

/** Exibe informações de diagnóstico sem divulgar o identificador do aparelho. */
export function invalidDeviceResponse(req, res) {
  const id = requestDeviceId(req);
  const reason = id === null ? 'missing_device_id' : 'invalid_device_id_format';
  const type = Buffer.isBuffer(req.body) ? 'buffer' : Array.isArray(req.body) ? 'array' : typeof req.body;
  console.warn('[STPLAY] ID rejeitado', { reason, bodyType: type, idLength: id?.length ?? null });
  return send(res, 400, {
    error: reason === 'missing_device_id'
      ? 'Campo deviceId ausente ou JSON invalido.'
      : 'ID de dispositivo invalido (use 16 a 64 letras ou numeros).',
    code: reason,
  });
}

export const isCode = (v) => typeof v === 'string' && /^[A-Z2-9]{6}$/.test(v) && [...v].every((c) => CODE_ALPHABET.includes(c));

export function clientIp(req) {
  const f = req.headers?.['x-forwarded-for'];
  return (typeof f === 'string' ? f.split(',')[0].trim() : '') || req.socket?.remoteAddress || 'unknown';
}

export function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

/** Valida e normaliza a lista enviada pelo usuário. Retorna {ok, value} ou {ok:false, error}. */
export function validatePlaylist(b) {
  const bad = (error) => ({ ok: false, error });
  if (!b || typeof b !== 'object') return bad('Dados inválidos.');
  const name = typeof b.name === 'string' ? b.name.trim().slice(0, 40) : '';
  const httpUrl = (u, label) => {
    if (typeof u !== 'string' || u.length > 1000) return `${label} inválido.`;
    try {
      const p = new URL(u.trim());
      if (p.protocol !== 'http:' && p.protocol !== 'https:') return `${label} deve começar com http:// ou https://`;
    } catch {
      return `${label} inválido.`;
    }
    return null;
  };
  if (b.type === 'm3u') {
    const e = httpUrl(b.url, 'Link da lista');
    if (e) return bad(e);
    return { ok: true, value: { type: 'm3u', name: name || 'Minha lista', url: b.url.trim() } };
  }
  if (b.type === 'xtream') {
    const srv = normalizeServer(b.server);
    if (srv.error) return bad(srv.error);
    if (typeof b.username !== 'string' || !b.username.trim() || b.username.length > 200) return bad('Usuário inválido.');
    if (typeof b.password !== 'string' || !b.password || b.password.length > 200) return bad('Senha inválida.');
    return {
      ok: true,
      value: { type: 'xtream', name: name || 'Minha lista', server: srv.value, username: b.username.trim(), password: b.password },
    };
  }
  return bad('Escolha M3U ou Xtream.');
}

// Servidor Xtream: aceita DNS (ex.: servidor.com:8080), IPv4 (ex.: 192.168.0.10:8080) ou URL completa.
// Sem esquema, assume http://. Retorna { value } normalizado ou { error }.
const HOST_RE = /^(localhost|([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*)$/i;
export function normalizeServer(raw) {
  if (typeof raw !== 'string' || raw.length > 1000 || !raw.trim()) return { error: 'Servidor inválido.' };
  let s = raw.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'http://' + s;
  let p;
  try {
    p = new URL(s);
  } catch {
    return { error: 'Servidor inválido.' };
  }
  if (p.protocol !== 'http:' && p.protocol !== 'https:') return { error: 'Servidor deve usar http:// ou https://' };
  if (!HOST_RE.test(p.hostname)) return { error: 'Endereço do servidor inválido (use um DNS ou IP).' };
  if (p.username || p.password) return { error: 'Não coloque usuário e senha no endereço do servidor.' };
  const path = p.pathname.replace(/\/+$/, '');
  return { value: `${p.protocol}//${p.host}${path}` };
}

// Host (sem porta) para exibir na tela de status.
export function hostOf(u) {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(u) ? u : 'http://' + u).hostname;
  } catch {
    return '';
  }
}
