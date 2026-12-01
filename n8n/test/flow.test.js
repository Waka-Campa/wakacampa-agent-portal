/*
 * Runs the n8n Code node sources in a mock n8n runtime to test the Agent API
 * flow end to end without n8n: login code -> session -> routing -> booking
 * register -> agentbookings -> cancel.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const SECRET = 'test-secret';
const config = { env: 'test', locationId: 'loc', timezone: 'Pacific/Auckland', tokenSecret: SECRET, tokenTtlSeconds: 3600, loginCodeTtlSeconds: 600, loginMaxAttempts: 5, agentTag: 'agent_user', bookingsObjectKey: 'custom_objects.bookings', rcmApiKey: 'k', rcmSharedSecret: 'rcm-secret' };
const header = read('n8n/src/header.js').replace('__CONFIG__', JSON.stringify(config)).replace('__AUTH__', read('engine/auth.js'));
const AUTH = require('../../engine/auth');

const staticData = {};
const NEEDS_AGENT_ROUTER = ['route-request.js', 'authorize-api-request.js', 'resume-session.js'];
function run(file, input, nodes) {
  const src = header + '\n' + (NEEDS_AGENT_ROUTER.includes(file) ? read('n8n/src/route-agent-method.js') + '\n' : '') + read('n8n/src/' + file);
  const $input = { first: () => input[0], all: () => input };
  const $ = (name) => ({ first: () => (nodes[name] || [])[0], all: () => nodes[name] || [] });
  const fn = new Function('$input', '$', '$getWorkflowStaticData', 'console', src);
  return fn($input, $, () => staticData, { log: () => {} });
}

const agencyRecord = { record: { id: 'co_9', properties: { name: 'Kiwi Tours', agent_code: 'KIWI1', commission_pct: 15, can_cancel: 'true' } } };
const contactRes = { contacts: [{ id: 'ct_1', email: 'sam@kiwitours.example', tags: ['Agent_User'], firstName: 'Sam', lastName: 'Lee', companyId: 'co_9' }] };

let token;

test('login.request routes to GHL lookup, then issues a hashed code', () => {
  const r = run('route-request.js', [{ json: { body: { method: 'login.request', email: 'Sam@KiwiTours.example ' } } }], {});
  assert.equal(r[0].json.route, 'login_request');
  assert.equal(r[0].json.email, 'sam@kiwitours.example');
  const out = run('issue-login-code.js', [{ json: agencyRecord }], {
    'Route Request': [{ json: { email: 'sam@kiwitours.example' } }],
    'Find Agent Contact': [{ json: contactRes }],
    'Get Agency Record': [{ json: agencyRecord }]
  });
  assert.equal(out[0].json.send, true);
  const code = out[0].json.subject.slice(0, 6);
  assert.match(code, /^\d{6}$/);
  const rec = staticData.logins['sam@kiwitours.example'];
  assert.notEqual(rec.hash, code, 'only the hash is stored');
  assert.equal(rec.agency.agentCode, 'KIWI1');

  const bad = run('route-request.js', [{ json: { body: { method: 'login.verify', email: 'sam@kiwitours.example', code: '000000' === code ? '111111' : '000000' } } }], {});
  assert.equal(bad[0].json.response.status, 'ERR');
  const good = run('route-request.js', [{ json: { body: { method: 'login.verify', email: 'sam@kiwitours.example', code } } }], {});
  assert.equal(good[0].json.response.status, 'OK');
  token = good[0].json.response.results[0].token;
  assert.equal(AUTH.verifyToken(token, SECRET).co, 'co_9');
  assert.equal(staticData.logins['sam@kiwitours.example'], undefined, 'code is single use');
});

test('no code for non-agents or agencies without agent_code', () => {
  const ctx = { 'Route Request': [{ json: { email: 'sam@kiwitours.example' } }] };
  const noTag = run('issue-login-code.js', [], Object.assign({}, ctx, { 'Find Agent Contact': [{ json: { contacts: [{ ...contactRes.contacts[0], tags: [] }] } }], 'Get Agency Record': [{ json: agencyRecord }] }));
  assert.equal(noTag[0].json.send, false);
  const noCode = run('issue-login-code.js', [], Object.assign({}, ctx, { 'Find Agent Contact': [{ json: contactRes }], 'Get Agency Record': [{ json: { record: { id: 'co_9', properties: { name: 'X' } } } }] }));
  assert.equal(noCode[0].json.send, false);
});

test('requests without a valid session get 401', () => {
  const r = run('route-request.js', [{ json: { headers: {}, body: { method: 'step2' } } }], {});
  assert.equal(r[0].json.httpStatus, 401);
  assert.equal(r[0].json.response.code, 'AUTH');
  const forged = run('route-request.js', [{ json: { headers: { authorization: 'Bearer ' + AUTH.signToken({ co: 'co_9' }, 'wrong', 60) }, body: { method: 'step2' } } }], {});
  assert.equal(forged[0].json.httpStatus, 401);
});

const auth = () => ({ authorization: 'Bearer ' + token });

test('reads go to RCM as Waka Campa: no agent code, even if the caller sends one', () => {
  const r = run('route-request.js', [{ json: { headers: auth(), body: { method: 'step2', agentcode: 'HACKER', pickuplocationid: 1 } } }], {});
  assert.equal(r[0].json.route, 'rcm');
  assert.equal(r[0].json.rcmBody.agentcode, undefined);
  const s1 = run('route-request.js', [{ json: { headers: auth(), body: JSON.stringify({ method: 'step1' }) } }], {});
  assert.equal(s1[0].json.rcmBody.method, 'step1');
  assert.equal(s1[0].json.rcmBody.agentcode, undefined);
});

let saved;
test('booking: validated, booked as Waka Campa with the agency in the notes, RCM reply becomes a register record', () => {
  const body = { method: 'booking', bookingtype: 2, vehiclecategoryid: 101, pickuplocationid: 1, dropofflocationid: 1, pickupdate: '09/11/2026', pickuptime: '10:00', dropoffdate: '14/11/2026', dropofftime: '10:00', agentcollectedamount: 500, agentrefno: 'KT-77', customer: { firstname: 'Ana', lastname: 'Test', email: 'ana@wakacampa.com' }, displaypickup: 'Auckland', displaydropoff: 'Auckland', displaycategory: '2 Berth', expectedtotal: 900 };
  const r = run('route-request.js', [{ json: { headers: auth(), body } }], {});
  const ctx = r[0].json;
  assert.equal(ctx.post, 'booking');
  assert.equal(ctx.rcmBody.agentcode, undefined);
  assert.equal(ctx.rcmBody.agentname, undefined);
  assert.equal(ctx.rcmBody.agentrefno, undefined);
  assert.equal(ctx.rcmBody.agentcollectedamount, undefined);
  assert.equal(ctx.rcmBody.remark, 'Agent booking: Kiwi Tours (KIWI1). Agent ref KT-77. Booked by Sam Lee.');
  assert.equal(ctx.agent.refNo, 'KT-77');
  staticData.agencies.co_9.name = 'Kiwi Tours (KIWI1)';
  const named = run('route-request.js', [{ json: { headers: auth(), body } }], {})[0].json;
  assert.equal(named.rcmBody.remark, 'Agent booking: Kiwi Tours (KIWI1). Agent ref KT-77. Booked by Sam Lee.', 'code not repeated when the name already has it');
  staticData.agencies.co_9.name = 'Kiwi Tours';
  const withNotes = run('route-request.js', [{ json: { headers: auth(), body: { ...body, remark: 'Late arrival' } } }], {})[0].json;
  assert.match(withNotes.rcmBody.remark, /Booked by Sam Lee\. Notes: Late arrival$/);
  assert.equal(ctx.rcmBody.displaypickup, undefined);
  const realHirer = run('route-request.js', [{ json: { headers: auth(), body: { ...body, customer: { lastname: 'X', email: 'someone@gmail.com' } } } }], {});
  assert.match(realHirer[0].json.response.error, /@wakacampa.com/);
  const noCust = run('route-request.js', [{ json: { headers: auth(), body: { ...body, customer: { lastname: 'X' } } } }], {});
  assert.equal(noCust[0].json.response.status, 'ERR');

  const shaped = run('shape-rcm-reply.js', [{ json: { status: 'OK', error: '', results: { reservationref: 'REF123', reservationno: 5123, customerid: 77 } } }], { 'Prepare RCM Call': [{ json: ctx }] });
  assert.equal(shaped[0].json.route, 'collect');
  assert.equal(JSON.parse(shaped[0].json.bookinginfoBody).reservationref, 'REF123');
  assert.equal(shaped[0].json.requestedCollected, null, 'agency may not set its own collected amount');
  const p = shaped[0].json.properties;
  assert.equal(p.booking_number, '5123');
  assert.equal(p.pickupdate, '2026-11-09');
  saved = { id: 'rec_1', properties: p };
  const j = JSON.parse(p.booking_json);
  assert.equal(j.agencyId, 'co_9');
  assert.equal(j.total, 900);
  assert.equal(j.rcmMode, 'direct');
  assert.equal(j.agentRefNo, 'KT-77');
  assert.equal(j.commissionPct, 15);

  /* RCM's agent rule: collected = commission % x rental (not fees). WCT in RCM: 5% of $1,395 = $69.75. */
  const rcmTotals = { status: 'OK', results: [{ bookinginfo: [{ totalcost: 2094 }], rateinfo: [{ ratesubtotal: 1395 }] }] };
  const wctAfter = { ...shaped[0].json, booking: { ...shaped[0].json.booking, commissionPct: 5 } };
  const pay = run('prepare-collected-payment.js', [{ json: rcmTotals }], { 'After RCM': [{ json: wctAfter }] })[0].json;
  assert.equal(pay.collected, 69.75);
  assert.equal(pay.pay, true);
  const payBody = JSON.parse(pay.bodyString);
  assert.equal(payBody.method, 'confirmpayment');
  assert.equal(payBody.amount, 69.75);
  assert.equal(payBody.paytype, 'Account/Chq');
  assert.equal(payBody.paysource, 'Agent collected - Kiwi Tours');
  assert.equal(payBody.emailoption, 0);
  assert.equal(pay.signature, require('node:crypto').createHmac('sha256', 'rcm-secret').update(pay.bodyString).digest('hex'));
  const bj = JSON.parse(pay.properties.booking_json);
  assert.equal(bj.commission, 69.75);
  assert.equal(bj.collected, 69.75);
  assert.equal(bj.netDue, 2024.25);
  assert.equal(pay.properties.totalcost.value, 2094);
  const onFees = run('prepare-collected-payment.js', [{ json: rcmTotals }], { 'After RCM': [{ json: { ...wctAfter, booking: { ...wctAfter.booking, commissionOnFees: true } } }] })[0].json;
  assert.equal(onFees.collected, 104.7, 'commission on fees uses the whole total');
  const zero = run('prepare-collected-payment.js', [{ json: rcmTotals }], { 'After RCM': [{ json: { ...wctAfter, booking: { ...wctAfter.booking, commissionPct: 0 } } }] })[0].json;
  assert.equal(zero.pay, false, 'no commission, no payment');
  const quote = run('prepare-collected-payment.js', [{ json: rcmTotals }], { 'After RCM': [{ json: { ...wctAfter, booking: { ...wctAfter.booking, isQuotation: true } } }] })[0].json;
  assert.equal(quote.pay, false, 'no collected payment on a quotation');
  assert.equal(quote.collected, 69.75, 'commission still worked out for the quote');
  const own = run('prepare-collected-payment.js', [{ json: rcmTotals }], { 'After RCM': [{ json: { ...wctAfter, allowCollected: true, requestedCollected: 500 } }] })[0].json;
  assert.equal(own.collected, 500, 'allowed agencies set their own amount');
  const noRcm = run('prepare-collected-payment.js', [{ json: { status: 'ERR' } }], { 'After RCM': [{ json: { ...wctAfter, rentalEstimate: 1395 } }] })[0].json;
  assert.equal(noRcm.collected, 69.75, 'falls back to the step3 rental if RCM cannot be read');

  const failed = run('shape-rcm-reply.js', [{ json: { status: 'ERR', error: 'Vehicle not available' } }], { 'Prepare RCM Call': [{ json: ctx }] });
  assert.equal(failed[0].json.response.error, 'Vehicle not available');
});

test('agentbookings only lists this agency, bookinginfo and cancel check ownership', () => {
  const other = { id: 'rec_2', properties: { booking_json: JSON.stringify({ ...JSON.parse(saved.properties.booking_json), agencyId: 'co_other', reservationRef: 'REF999', reservationNo: 9999 }) } };
  const rcmOwn = { id: 'rec_3', properties: { booking_json: '' } };
  const pages = [{ json: { records: [saved, other] } }, { json: { records: [rcmOwn] } }];
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland' }).format(new Date());
  const ctxFor = (method, params) => run('route-request.js', [{ json: { headers: auth(), body: { method, ...params } } }], {})[0];

  const list = run('use-registry.js', pages, { 'Route Request': [ctxFor('agentbookings', { startdate: '2026-01-01', enddate: today })] });
  assert.equal(list[0].json.response.results.length, 1);
  assert.equal(list[0].json.response.results[0].reservationno, 5123);

  const info = run('use-registry.js', pages, { 'Route Request': [ctxFor('bookinginfo', { reservationref: 'REF123' })] });
  assert.equal(info[0].json.route, 'rcm');
  const infoShaped = run('shape-rcm-reply.js', [{ json: { status: 'OK', results: [{ bookinginfo: [{ totalcost: 1000, agentcommission: 0, agentnetamountdue: 0 }], rateinfo: [{ ratesubtotal: 1000 }], customerinfo: [{}] }] } }], { 'Prepare RCM Call': [info[0]] });
  const bi = infoShaped[0].json.response.results[0].bookinginfo[0];
  assert.equal(bi.agentcommission, 150, 'commission from our agency record');
  assert.equal(bi.agentnetamountdue, 850);
  const infoRental = run('shape-rcm-reply.js', [{ json: { status: 'OK', results: [{ bookinginfo: [{ totalcost: 1000 }], rateinfo: [{ ratesubtotal: 800 }], customerinfo: [{}] }] } }], { 'Prepare RCM Call': [info[0]] });
  assert.equal(infoRental[0].json.response.results[0].bookinginfo[0].agentcommission, 120, 'on the rental only, like RCM');
  assert.equal(bi.agentrefno, 'KT-77');
  const notMine = run('use-registry.js', pages, { 'Route Request': [ctxFor('bookinginfo', { reservationref: 'REF999' })] });
  assert.equal(notMine[0].json.response.error, 'Booking not found');

  const cancel = run('use-registry.js', pages, { 'Route Request': [ctxFor('cancelbooking', { reservationref: 'REF123', reasonid: 2 })] });
  assert.equal(cancel[0].json.rcmBody.method, 'cancelbooking');
  assert.equal(cancel[0].json.api, 'web');
  assert.equal(cancel[0].json.rcmBody.agentcode, undefined, 'direct bookings cancel as Waka Campa');
  const legacy = { id: 'rec_4', properties: { booking_json: JSON.stringify({ ...JSON.parse(saved.properties.booking_json), rcmMode: undefined, reservationRef: 'REF555' }) } };
  const legacyCancel = run('use-registry.js', [{ json: { records: [legacy] } }], { 'Route Request': [ctxFor('cancelbooking', { reservationref: 'REF555', reasonid: 2 })] });
  assert.equal(legacyCancel[0].json.rcmBody.agentcode, 'KIWI1', 'older agent bookings still cancel with the agent code');
  const shaped = run('shape-rcm-reply.js', [{ json: { status: 'OK', results: { success: true, successmsg: 'OK', reservationref: 'REF123' } } }], { 'Prepare RCM Call': [cancel[0]] });
  assert.equal(shaped[0].json.route, 'mark_cancelled');
  assert.equal(shaped[0].json.recordId, 'rec_1');
  assert.equal(JSON.parse(shaped[0].json.properties.booking_json).status, 'cancelled');
});

test('Prepare RCM Call signs the exact body for the Web API only', () => {
  const crypto = require('node:crypto');
  const web = run('prepare-rcm-call.js', [{ json: { api: 'web', rcmBody: { method: 'step2', agentcode: 'KIWI1' } } }], {})[0].json;
  assert.equal(web.bodyString, '{"method":"step2","agentcode":"KIWI1"}');
  assert.equal(web.signature, crypto.createHmac('sha256', 'rcm-secret').update(web.bodyString).digest('hex'));
  const post = run('prepare-rcm-call.js', [{ json: { api: 'post', rcmBody: { method: 'bookinginfo' } } }], {})[0].json;
  assert.equal(post.signature, '');
});


/* ===================== API key path (partner systems) =====================
 * These cover the gap that made a correctly signed partner request answer
 * "Please sign in again." for the whole of November: Route Request never
 * dispatched key-authenticated calls, so Authorize API Request was unreachable.
 */
const API_AGENCY_ID = 'co_api_7';
const API_KEY_VERSION = 3;
const apiSecret = 'wcas_' + AUTH.hmacHex(SECRET, `agent-api-key:${API_AGENCY_ID}:${API_KEY_VERSION}`);
const sign = (ts, raw) => AUTH.hmacHex(apiSecret, `${ts}.${raw}`);
const nowTs = () => String(Math.floor(Date.now() / 1000));

const apiAgencyRecord = (over) => ({ record: { id: API_AGENCY_ID, properties: Object.assign({
  name: 'GoSee Travel', agent_code: 'GOSEE', commission_pct: 12,
  can_cancel: 'true', api_enabled: 'true', api_key_version: API_KEY_VERSION, portal_enabled: 'true'
}, over || {}) } });

/* Route Request only identifies the call. It must read the raw bytes from BINARY data,
   because with rawBody enabled this n8n puts them there and $json.body is already parsed. */
function routeApi(bodyObj, headersOver) {
  const raw = JSON.stringify(bodyObj);
  const ts = nowTs();
  const headers = Object.assign({
    'x-api-key': 'wcak_' + API_AGENCY_ID, 'x-timestamp': ts, 'x-signature': sign(ts, raw)
  }, headersOver || {});
  const item = { json: { headers, body: bodyObj }, binary: { data: { data: Buffer.from(raw, 'utf8').toString('base64') } } };
  return { out: run('route-request.js', [item], {}), raw, ts, headers };
}

const authorize = (ctx, record) => run('authorize-api-request.js', [{ json: record }], { 'Route Request': [{ json: ctx }] });

test('API key: Route Request dispatches to the authorizer with the exact signed bytes', () => {
  const { out, raw, ts } = routeApi({ method: 'me' });
  assert.equal(out[0].json.route, 'api_auth', 'this is the dispatch that was missing');
  assert.equal(out[0].json.agencyId, API_AGENCY_ID);
  assert.equal(out[0].json.rawBody, raw, 'raw bytes, not a re-serialised body');
  assert.equal(out[0].json.timestamp, ts);
});

test('API key: a correctly signed request is accepted', () => {
  const { out } = routeApi({ method: 'me' });
  const r = authorize(out[0].json, apiAgencyRecord());
  assert.equal(r[0].json.response.status, 'OK');
  assert.equal(r[0].json.response.results[0].agentcode, 'GOSEE');
  assert.equal(r[0].json.response.results[0].keyversion, API_KEY_VERSION);
});

test('API key: a wrong signature is refused as AUTH and says nothing useful', () => {
  const { out } = routeApi({ method: 'me' }, { 'x-signature': 'deadbeef'.repeat(8) });
  const r = authorize(out[0].json, apiAgencyRecord());
  assert.equal(r[0].json.response.status, 'ERR');
  assert.equal(r[0].json.response.code, 'AUTH');
  assert.equal(r[0].json.httpStatus, 401);
  assert.equal(r[0].json.response.error, 'Invalid API key or signature.');
});

test('API key: tampering with the body after signing is refused', () => {
  const { out } = routeApi({ method: 'me' });
  const ctx = Object.assign({}, out[0].json, { rawBody: JSON.stringify({ method: 'booking' }) });
  const r = authorize(ctx, apiAgencyRecord());
  assert.equal(r[0].json.response.code, 'AUTH');
});

test('API key: a stale clock is refused and says so', () => {
  const { out } = routeApi({ method: 'me' });
  const stale = String(Math.floor(Date.now() / 1000) - 400);
  const ctx = Object.assign({}, out[0].json, { timestamp: stale, signature: sign(stale, out[0].json.rawBody) });
  const r = authorize(ctx, apiAgencyRecord());
  assert.match(r[0].json.response.error, /server clock/);
});

test('API key: a signature can only be used once', () => {
  const { out } = routeApi({ method: 'me', nonce: 'replay-test' });
  const first = authorize(out[0].json, apiAgencyRecord());
  assert.equal(first[0].json.response.status, 'OK');
  const second = authorize(out[0].json, apiAgencyRecord());
  assert.equal(second[0].json.response.status, 'ERR');
  assert.match(second[0].json.response.error, /already received/);
});

test('API key: a disabled agency, a missing agent code or a cancelled key are all refused', () => {
  for (const over of [{ api_enabled: 'false' }, { agent_code: '' }, { api_key_version: 0 }, { portal_enabled: 'false' }]) {
    const { out } = routeApi({ method: 'me', n: JSON.stringify(over) });
    const r = authorize(out[0].json, apiAgencyRecord(over));
    assert.equal(r[0].json.response.status, 'ERR', JSON.stringify(over));
    assert.equal(r[0].json.response.code, 'AUTH', JSON.stringify(over));
  }
});

test('API key: a key naming one agency cannot act as another', () => {
  const { out } = routeApi({ method: 'me', n: 'wrong-agency' });
  const r = authorize(out[0].json, { record: { id: 'someone_else', properties: apiAgencyRecord().record.properties } });
  assert.equal(r[0].json.response.code, 'AUTH');
});

test('API key: sign-in methods are refused', () => {
  const { out } = routeApi({ method: 'login.request', email: 'a@b.co' });
  const r = authorize(out[0].json, apiAgencyRecord());
  assert.equal(r[0].json.response.status, 'ERR');
  assert.match(r[0].json.response.error, /not used with an API key/);
});

test('API key: an unsigned call still gets the session answer, not the API answer', () => {
  const r = run('route-request.js', [{ json: { headers: {}, body: { method: 'me' } } }], {});
  assert.equal(r[0].json.response.code, 'AUTH');
  assert.equal(r[0].json.response.error, 'Please sign in again.');
});

test('API key: reads route to RCM and the caller cannot inject an agentcode', () => {
  const { out } = routeApi({ method: 'search', agentcode: 'SPOOF', displayfoo: 'x', pickup: 'AKL' });
  const r = authorize(out[0].json, apiAgencyRecord());
  assert.equal(r[0].json.route, 'rcm');
  assert.equal(r[0].json.rcmBody.agentcode, undefined);
  assert.equal(r[0].json.rcmBody.displayfoo, undefined);
  assert.equal(r[0].json.agency.agentCode, 'GOSEE');
});

test('API key: agentbookings routes to the register with the API agency as context', () => {
  const { out } = routeApi({ method: 'agentbookings' });
  const r = authorize(out[0].json, apiAgencyRecord());
  assert.equal(r[0].json.route, 'registry');
  assert.equal(r[0].json.agency.id, API_AGENCY_ID);
});

/* The drift that made this worth fixing in one shared file. Before, the API path carried
 * its own copy of the booking logic with no agentMode branch, so a partner booking would
 * have reached RCM as a direct Waka Campa booking: no agency, no commission. That is the
 * exact fault Max found on 19 Nov and that was only ever fixed on the portal side. */
function runAgentMode(file, input, nodes) {
  const cfg = Object.assign({}, config, { agentMode: 'agent', env: 'live' });
  const hdr = read('n8n/src/header.js').replace('__CONFIG__', JSON.stringify(cfg)).replace('__AUTH__', read('engine/auth.js'));
  const src = hdr + '\n' + read('n8n/src/route-agent-method.js') + '\n' + read('n8n/src/' + file);
  const $input = { first: () => input[0], all: () => input };
  const $ = (name) => ({ first: () => (nodes[name] || [])[0], all: () => nodes[name] || [] });
  return new Function('$input', '$', '$getWorkflowStaticData', 'console', src)($input, $, () => staticData, { log: () => {} });
}

test('API key: a booking attaches the agency and the agent in RCM, same as the portal', () => {
  const body = {
    method: 'booking', bookingtype: 2,
    customer: { lastname: 'Takagi', firstname: 'Fumiko', email: 'fumiko@example.com' },
    agentname: 'Rina Watanabe', agentemail: 'rina@gosee.example', agentrefno: 'GS-99',
    agentcode: 'SPOOF', remark: 'Late arrival'
  };
  const raw = JSON.stringify(body);
  const ts = nowTs();
  const ctx = { route: 'api_auth', agencyId: API_AGENCY_ID, timestamp: ts, signature: sign(ts, raw), rawBody: raw };
  const r = runAgentMode('authorize-api-request.js', [{ json: apiAgencyRecord() }], { 'Route Request': [{ json: ctx }] });

  assert.equal(r[0].json.route, 'rcm');
  const b = r[0].json.rcmBody;
  assert.equal(b.agentcode, 'GOSEE', 'RCM must hold the agency, not a remark');
  assert.equal(b.agentname, 'Rina Watanabe');
  assert.equal(b.agentemail, 'rina@gosee.example');
  assert.equal(b.agentrefno, 'GS-99');
  assert.equal(b.agentcollectedamount, undefined, 'left out unless the agency may override RCM');
  assert.equal(b.remark, 'Late arrival', 'no agency label is stuffed into the notes in agent mode');
});

test('API key: the portal and the API produce the same RCM booking for the same agency', () => {
  const customer = { lastname: 'Takagi', firstname: 'Fumiko', email: 'fumiko@example.com' };
  const body = { method: 'booking', bookingtype: 2, customer, agentrefno: 'SAME-1' };
  const raw = JSON.stringify(Object.assign({}, body, { agentname: 'Sam Lee', agentemail: 'sam@kiwitours.example' }));
  const ts = nowTs();
  const viaApi = runAgentMode('authorize-api-request.js', [{ json: apiAgencyRecord({ agent_code: 'KIWI1', name: 'Kiwi Tours' }) }],
    { 'Route Request': [{ json: { route: 'api_auth', agencyId: API_AGENCY_ID, timestamp: ts, signature: sign(ts, raw), rawBody: raw } }] });

  const sess = AUTH.signToken({ cid: 'ct_1', co: 'co_sess', em: 'sam@kiwitours.example', nm: 'Sam Lee' }, SECRET, 3600);
  staticData.agencies = staticData.agencies || {};
  staticData.agencies['co_sess'] = { id: 'co_sess', name: 'Kiwi Tours', agentCode: 'KIWI1', commissionPct: 12, canCancel: true, refreshedAt: Math.floor(Date.now() / 1000) };
  const viaPortal = runAgentMode('route-request.js', [{ json: { headers: { authorization: 'Bearer ' + sess }, body } }], {});

  for (const k of ['agentcode', 'agentname', 'agentemail', 'agentrefno', 'bookingtype']) {
    assert.deepEqual(viaApi[0].json.rcmBody[k], viaPortal[0].json.rcmBody[k], 'field ' + k + ' must match');
  }
});

/* ---------------------------------------------------------------------------
 * Mid-session permission changes.
 *
 * A signed-in agent's permissions used to come from a copy taken at sign-in and never
 * re-read, so anything taken away in GoHighLevel kept working for up to 12 hours. These
 * cover the refresh that closes that window.
 * ------------------------------------------------------------------------- */

const SESS_CO = 'co_ttl';
const sessToken = () => AUTH.signToken({ cid: 'ct_9', co: SESS_CO, em: 'sam@kiwitours.example', nm: 'Sam Lee' }, SECRET, 3600);
const sessAuth = () => ({ authorization: 'Bearer ' + sessToken() });
const seedCopy = (over, ageSeconds) => {
  staticData.agencies = staticData.agencies || {};
  staticData.agencies[SESS_CO] = Object.assign({
    id: SESS_CO, name: 'Kiwi Tours', agentCode: 'KIWI1', commissionPct: 15, canCancel: true, allowCollected: false,
    refreshedAt: Math.floor(Date.now() / 1000) - (ageSeconds || 0)
  }, over || {});
};
const sessRecord = (over) => ({ record: { id: SESS_CO, properties: Object.assign({
  name: 'Kiwi Tours', agent_code: 'KIWI1', commission_pct: 15, can_cancel: 'yes', portal_enabled: 'yes'
}, over || {}) } });

test('a fresh copy of the agency is used as is, with no extra read', () => {
  seedCopy({}, 5);
  const r = run('route-request.js', [{ json: { headers: sessAuth(), body: { method: 'step2', pickuplocationid: 1 } } }], {});
  assert.equal(r[0].json.route, 'rcm', 'goes straight to RCM');
  assert.equal(r[0].json.agency.agentCode, 'KIWI1');
});

test('a copy older than the TTL is re-read before anything runs', () => {
  seedCopy({}, 600);
  const r = run('route-request.js', [{ json: { headers: sessAuth(), body: { method: 'step2', pickuplocationid: 1 } } }], {});
  assert.equal(r[0].json.route, 'session_refresh');
  assert.equal(r[0].json.agencyId, SESS_CO);
  assert.equal(r[0].json.method, 'step2', 'the call is carried, not dropped');
  assert.deepEqual(r[0].json.params, { pickuplocationid: 1 });
  assert.equal(r[0].json.user.id, 'ct_9', 'the verified identity comes from the token');

  const resumed = run('resume-session.js', [{ json: sessRecord() }], { 'Route Request': [r[0]] });
  assert.equal(resumed[0].json.route, 'rcm', 'the original call carries on after the refresh');
  assert.equal(resumed[0].json.rcmBody.method, 'step2');
  assert.equal(staticData.agencies[SESS_CO].agentCode, 'KIWI1');
});

test('cancel taken away in GoHighLevel stops working on the next refresh', () => {
  seedCopy({ canCancel: true }, 600);
  const r = run('route-request.js', [{ json: { headers: sessAuth(), body: { method: 'cancelbooking', reservationref: 'REF123', reasonid: 2 } } }], {});
  assert.equal(r[0].json.route, 'session_refresh');

  const resumed = run('resume-session.js', [{ json: sessRecord({ can_cancel: 'no' }) }], { 'Route Request': [r[0]] });
  assert.equal(resumed[0].json.route, 'registry', 'cancel is decided in the register, as before');
  assert.equal(resumed[0].json.agency.canCancel, false, 'the record wins over the copy');
  assert.equal(staticData.agencies[SESS_CO].canCancel, false, 'and the copy is corrected');

  const booking = { id: 'rec_9', properties: { booking_json: JSON.stringify({
    source: 'agent_portal', agencyId: SESS_CO, reservationRef: 'REF123', reservationNo: 5123,
    status: 'confirmed', createdDate: '2026-11-01', pickupDate: '2026-12-01'
  }) } };
  const out = run('use-registry.js', [{ json: { records: [booking] } }], { 'Resume Session': [resumed[0]] });
  assert.equal(out[0].json.response.status, 'ERR');
  assert.match(out[0].json.response.error, /not set up to cancel/);
});

test('switching the portal off signs the agent out mid-session', () => {
  seedCopy({}, 600);
  const r = run('route-request.js', [{ json: { headers: sessAuth(), body: { method: 'step2' } } }], {});
  const resumed = run('resume-session.js', [{ json: sessRecord({ portal_enabled: 'no' }) }], { 'Route Request': [r[0]] });
  assert.equal(resumed[0].json.httpStatus, 401);
  assert.equal(resumed[0].json.response.code, 'AUTH');
  assert.equal(staticData.agencies[SESS_CO].disabled, true);

  /* While that copy is fresh the agent is turned away without a read. */
  const again = run('route-request.js', [{ json: { headers: sessAuth(), body: { method: 'step2' } } }], {});
  assert.equal(again[0].json.httpStatus, 401);
});

test('switching the portal back on works without the agent signing in again', () => {
  seedCopy({ disabled: true }, 600);
  const r = run('route-request.js', [{ json: { headers: sessAuth(), body: { method: 'step2' } } }], {});
  assert.equal(r[0].json.route, 'session_refresh', 'a disabled copy is re-read once it is stale');
  const resumed = run('resume-session.js', [{ json: sessRecord() }], { 'Route Request': [r[0]] });
  assert.equal(resumed[0].json.route, 'rcm');
  assert.equal(staticData.agencies[SESS_CO].disabled, undefined);
});

test('an agency with no agent code is treated as not set up', () => {
  seedCopy({}, 600);
  const r = run('route-request.js', [{ json: { headers: sessAuth(), body: { method: 'step2' } } }], {});
  const resumed = run('resume-session.js', [{ json: sessRecord({ agent_code: '' }) }], { 'Route Request': [r[0]] });
  assert.equal(resumed[0].json.httpStatus, 401);
});

test('if GoHighLevel does not answer, the copy carries the request and stays stale', () => {
  seedCopy({}, 600);
  const before = staticData.agencies[SESS_CO].refreshedAt;
  const r = run('route-request.js', [{ json: { headers: sessAuth(), body: { method: 'step2' } } }], {});
  const resumed = run('resume-session.js', [{ json: {} }], { 'Route Request': [r[0]] });
  assert.equal(resumed[0].json.route, 'rcm', 'a blip does not sign anyone out');
  assert.equal(staticData.agencies[SESS_CO].refreshedAt, before, 'the age is untouched so the next call retries');
});

test('no copy and no record means signed out', () => {
  staticData.agencies = staticData.agencies || {};
  delete staticData.agencies[SESS_CO];
  const r = run('route-request.js', [{ json: { headers: sessAuth(), body: { method: 'step2' } } }], {});
  assert.equal(r[0].json.route, 'session_refresh', 'a session lost to a restart is rebuilt from the record');
  const resumed = run('resume-session.js', [{ json: {} }], { 'Route Request': [r[0]] });
  assert.equal(resumed[0].json.httpStatus, 401);
});

test('a refreshed session rebuilt after a restart can still book', () => {
  delete staticData.agencies[SESS_CO];
  const body = { method: 'booking', bookingtype: 2, customer: { lastname: 'Test', firstname: 'Ana', email: 'ana@wakacampa.com' } };
  const r = run('route-request.js', [{ json: { headers: sessAuth(), body } }], {});
  assert.equal(r[0].json.route, 'session_refresh');
  const resumed = run('resume-session.js', [{ json: sessRecord() }], { 'Route Request': [r[0]] });
  assert.equal(resumed[0].json.post, 'booking');
  assert.equal(resumed[0].json.agency.agentCode, 'KIWI1');
  assert.equal(resumed[0].json.user.email, 'sam@kiwitours.example');
});
