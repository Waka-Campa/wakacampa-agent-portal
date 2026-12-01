/*
 * Resume Session: re-read the agency's GHL record mid-session, then route the call.
 *
 * Route Request verifies the session token and then reads the agency's permissions from a
 * copy kept in workflow static data. That copy was taken when the agent signed in, so
 * without this node a permission taken away in GoHighLevel kept working until the token
 * expired, up to 12 hours later. Route Request now sends any request whose copy is older
 * than CONFIG.agencyCacheTtlSeconds here instead, and this node refreshes the copy from
 * the record before anything runs.
 *
 * Input is the agency's GHL business record (Refresh Agency Record). The verified session
 * comes from Route Request, which has already checked the token signature and expiry.
 *
 * If GoHighLevel does not answer, an existing copy is used for this one request and its
 * age is left alone, so the next request tries again rather than the session going dark on
 * a blip. An agent with no copy at all and no record gets signed out.
 */
const ctx = $('Route Request').first().json;
const recRes = ($input.first() || {}).json || {};
const record = recRes.record || {};
const props = Object.assign({}, record.properties || {});

const pick = (k) => { const v = props[k] !== undefined ? props[k] : props['business.' + k]; return v === null ? undefined : v; };
const truthy = (v, dflt) => (v === undefined || v === '') ? dflt : ['true', 'yes', '1', true, 1].includes(typeof v === 'string' ? v.toLowerCase() : v);
const signedOut = () => respond(null, 'Your agency is not active on the portal. Please sign in again.', 'AUTH', 401);

const nowS = Math.floor(Date.now() / 1000);
const cached = store.agencies[ctx.agencyId];

/* GHL did not return the agency we asked for. Carry on with the copy if there is one. */
if (!record.id || String(record.id) !== String(ctx.agencyId)) {
  console.log('Resume Session: no record for agency ' + ctx.agencyId + (cached ? ', using the copy from sign-in' : ', signing the agent out'));
  if (!cached || cached.disabled) return signedOut();
  return routeAgentMethod(ctx.method, ctx.params, cached, ctx.user);
}

/* The same two gates the sign-in path applies, so switching either one off ends the
   session instead of waiting for the token to run out. */
const agentCode = pick('agent_code');
if (!truthy(pick('portal_enabled'), true) || !agentCode) {
  store.agencies[ctx.agencyId] = { id: ctx.agencyId, disabled: true, refreshedAt: nowS };
  return signedOut();
}

const agency = {
  id: record.id,
  name: pick('name') || 'Agency',
  agentCode: String(agentCode),
  commissionPct: Number(pick('commission_pct') || 0),
  commissionOnFees: truthy(pick('commission_on_fees'), false),
  canCancel: truthy(pick('can_cancel'), true),
  allowCollected: truthy(pick('allow_agent_collected'), false)
};

store.agencies[ctx.agencyId] = Object.assign({}, agency, { refreshedAt: nowS });

return routeAgentMethod(ctx.method, ctx.params, agency, ctx.user);
