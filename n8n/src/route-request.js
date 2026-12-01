/* Route Request: parse the call, handle login codes, verify the session, decide the path. */
const req = $input.first().json || {};
let body = req.body;
if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
if (body && typeof body.request === 'string') { try { body = JSON.parse(body.request); } catch (e) { /* RCM form style */ } }
if (!body || typeof body !== 'object') body = {};

const method = String(body.method || '').trim().toLowerCase();
const params = Object.assign({}, body);
delete params.method;
if (!method) return respond(null, 'method is required');

const nowS = Math.floor(Date.now() / 1000);
for (const k of Object.keys(store.logins)) if (!store.logins[k] || store.logins[k].exp < nowS) delete store.logins[k];

/* ---------- API key (partner systems) ----------
 * A partner signs each request instead of holding a portal session. This branch only
 * IDENTIFIES the request as key-authenticated and hands it to Authorize API Request,
 * which does the verifying. Nothing here is trusted.
 *
 * The signature covers the exact bytes the partner sent, so the parsed body is no use:
 * re-serialising it would change key order and spacing. With rawBody enabled on the
 * webhook, n8n puts those bytes in the node's BINARY data property, base64 encoded,
 * even when the content type is application/json. Verified against this n8n instance
 * on 30 Nov 2026. $json.rawBody does not exist here, whatever the n8n docs suggest.
 */
const apiKeyHeader = String((req.headers || {})['x-api-key'] || '').trim();
if (apiKeyHeader) {
  let rawBody = '';
  try {
    const bin = ($input.first() || {}).binary || {};
    const d = (bin.data || {}).data;
    if (d) rawBody = Buffer.from(d, 'base64').toString('utf8');
  } catch (e) { rawBody = ''; }
  if (!rawBody) return respond(null, 'Could not read the request body to check the signature.', 'AUTH', 401);
  if (!/^wcak_/.test(apiKeyHeader)) return respond(null, 'Invalid API key or signature.', 'AUTH', 401);
  return [{ json: {
    route: 'api_auth',
    agencyId: apiKeyHeader.slice(5),
    timestamp: String((req.headers || {})['x-timestamp'] || ''),
    signature: String((req.headers || {})['x-signature'] || ''),
    rawBody
  } }];
}

/* ---------- login ---------- */
if (method === 'login.request') {
  const email = String(params.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return respond(null, 'Enter a valid email address');
  const prev = store.logins[email];
  if (prev && (prev.requests || 0) >= 5) return respond([{ sent: true }]);
  return [{ json: { route: 'login_request', email } }];
}

if (method === 'login.verify') {
  const email = String(params.email || '').trim().toLowerCase();
  const code = String(params.code || '').trim();
  const rec = store.logins[email];
  if (!rec || !rec.hash) return respond(null, 'That code has expired. Please request a new one.', 'AUTH_CODE');
  rec.attempts = (rec.attempts || 0) + 1;
  if (rec.attempts > CONFIG.loginMaxAttempts) { delete store.logins[email]; return respond(null, 'Too many attempts. Please request a new code.', 'AUTH_CODE'); }
  if (!AUTH.safeEqual(rec.hash, AUTH.hashLoginCode(code, email, CONFIG.tokenSecret))) return respond(null, 'That code is not right. Check the latest email and try again.', 'AUTH_CODE');
  delete store.logins[email];
  store.agencies[rec.agency.id] = Object.assign({}, rec.agency, { refreshedAt: nowS });
  const token = AUTH.signToken({ cid: rec.user.id, co: rec.agency.id, em: email, nm: rec.user.name }, CONFIG.tokenSecret, CONFIG.tokenTtlSeconds);
  return respond([{ token, user: { name: rec.user.name, email }, agency: { name: rec.agency.name, agentcode: rec.agency.agentCode } }]);
}

/* ---------- session ----------
 * The token proves who is calling. What they are allowed to do comes from the agency's GHL
 * record, kept here as a copy taken at sign-in. A copy older than the TTL is not trusted:
 * the request goes to Refresh Agency Record and Resume Session, which re-read the record
 * and route from that. Otherwise a permission taken away in GoHighLevel would keep working
 * until the token expired, up to 12 hours later.
 */
const claims = AUTH.verifyToken(AUTH.bearer(req.headers || {}), CONFIG.tokenSecret);
if (!claims) return respond(null, 'Please sign in again.', 'AUTH', 401);
const user = { id: claims.cid, email: claims.em, name: claims.nm || '' };
const agency = store.agencies[claims.co];
const ttl = Number(CONFIG.agencyCacheTtlSeconds || 120);
const fresh = !!agency && (nowS - Number(agency.refreshedAt || 0)) < ttl;

/* Stale, or lost to a restart. Re-read the record before acting on it. A disabled agency is
   re-read too, so switching one back on takes effect without the agent signing in again. */
if (!fresh) return [{ json: { route: 'session_refresh', agencyId: claims.co, method, params, user } }];
if (agency.disabled) return respond(null, 'Your agency is not active on the portal. Please sign in again.', 'AUTH', 401);


/* Everything past identity is shared with the API key path. See route-agent-method.js. */
return routeAgentMethod(method, params, agency, user);
