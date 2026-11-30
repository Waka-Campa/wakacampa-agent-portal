/*
 * Authorize API Request: verify a partner's signed request, then route it exactly as a
 * portal session would be routed.
 *
 * Input is the agency's GHL business record (Get API Agency). The request details come
 * from Route Request, which identified the call as key-authenticated but verified nothing.
 *
 * Every failure answers with the same wording and the same AUTH code, so the endpoint
 * cannot be used to work out whether a key exists, whether an agency is enabled, or which
 * part of the credentials was wrong. The two exceptions are the clock and the replay cache,
 * where a partner genuinely needs to know what to fix and neither leaks anything.
 */
const ctx = $('Route Request').first().json;
const recRes = ($input.first() || {}).json || {};
const record = recRes.record || {};
const props = Object.assign({}, record.properties || {});

const pick = (k) => { const v = props[k] !== undefined ? props[k] : props['business.' + k]; return v === null ? undefined : v; };
const truthy = (v, dflt) => (v === undefined || v === '') ? dflt : ['true', 'yes', '1', true, 1].includes(typeof v === 'string' ? v.toLowerCase() : v);
const deny = (msg) => respond(null, msg || 'Invalid API key or signature.', 'AUTH', 401);

/* The key names an agency. If GHL did not return that exact record, nothing else matters. */
if (!record.id || String(record.id) !== String(ctx.agencyId)) return deny();

if (!truthy(pick('api_enabled'), false) || !truthy(pick('portal_enabled'), true)) return deny('API access is not enabled for this agency.');
const agentCode = pick('agent_code');
if (!agentCode) return deny('API access is not enabled for this agency.');

/* Raising api_key_version changes the derived secret, which cancels the old key instantly. */
const version = Number(pick('api_key_version') || 0);
if (!version) return deny('API access is not enabled for this agency.');
const secret = 'wcas_' + AUTH.hmacHex(CONFIG.tokenSecret, `agent-api-key:${record.id}:${version}`);

const nowS = Math.floor(Date.now() / 1000);
const ts = Number(ctx.timestamp);
if (!ts || Math.abs(nowS - ts) > 300) return deny('Request timestamp is missing or more than 5 minutes out. Check your server clock.');

/* Signed over the bytes the partner actually sent, never over a re-serialised body. */
const expected = AUTH.hmacHex(secret, `${ctx.timestamp}.${ctx.rawBody}`);
if (!AUTH.safeEqual(expected, String(ctx.signature || ''))) return deny();

/* One use per signature. The window matches the clock tolerance either side, plus a margin. */
store.apiSeen = store.apiSeen || {};
for (const k of Object.keys(store.apiSeen)) if (store.apiSeen[k] < nowS) delete store.apiSeen[k];
if (store.apiSeen[expected]) return deny('This request was already received. Send a new timestamp and signature for each request.');
store.apiSeen[expected] = nowS + 600;

/* Parsed from the signed bytes, so what is verified is what is acted on. */
let body;
try { body = JSON.parse(ctx.rawBody); } catch (e) { return respond(null, 'Request body must be JSON.'); }
if (!body || typeof body !== 'object') return respond(null, 'Request body must be JSON.');

const method = String(body.method || '').trim().toLowerCase();
const params = Object.assign({}, body);
delete params.method;
if (!method) return respond(null, 'method is required');
if (method.startsWith('login.')) return respond(null, 'Sign-in is not used with an API key.');

const agency = {
  id: record.id,
  name: pick('name') || 'Agency',
  agentCode: String(agentCode),
  commissionPct: Number(pick('commission_pct') || 0),
  commissionOnFees: truthy(pick('commission_on_fees'), false),
  canCancel: truthy(pick('can_cancel'), true),
  allowCollected: truthy(pick('allow_agent_collected'), false),
  viaApi: true
};

/* The partner names the human who booked. It is recorded, never trusted for authorisation. */
const agentName = String(params.agentname || '').trim().slice(0, 60);
const agentEmail = String(params.agentemail || '').trim().slice(0, 80);
const user = { id: 'api:' + record.id, email: agentEmail, name: agentName || (agency.name + ' (API)') };

if (method === 'me') {
  return respond([{ agency: agency.name, agentcode: agency.agentCode, commissionpct: agency.commissionPct, cancancel: agency.canCancel, keyversion: version }]);
}

return routeAgentMethod(method, params, agency, user);
