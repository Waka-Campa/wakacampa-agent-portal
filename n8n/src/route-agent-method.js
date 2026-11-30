/*
 * Shared agent routing. ONE implementation used by both callers:
 *   - Route Request, for a portal session (Bearer token)
 *   - Authorize API Request, for a partner system (API key + signature)
 *
 * It lives in its own file because the two paths previously carried separate
 * copies of this logic and drifted: the API copy had no CONFIG.agentMode branch,
 * so a partner booking would have gone to RCM as a direct Waka Campa booking with
 * no agency and no commission, which is exactly the fault fixed on 19 Nov for the
 * portal. Keeping one copy makes that class of drift impossible.
 */
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/* Reads that go straight to the booking engine. RCM sees Waka Campa, never an agent: any agentcode from the caller is dropped. */
const PROXY = ['step1', 'vehiclecategorylocations', 'step2', 'search', 'step3', 'select', 'calctotal', 'locations', 'locationdetails',
  'categorytypes', 'categorylist', 'driverages', 'countries', 'cancelreasons', 'donotrent', 'packages', 'relocationspecials', 'customfields'];

const clean = (p) => {
  const o = {};
  for (const [k, v] of Object.entries(p)) if (!k.startsWith('display') && k !== 'expectedtotal' && k !== 'agentcode') o[k] = v;
  return o;
};

function routeAgentMethod(method, params, agency, user) {
  if (method === 'me') {
    return respond([{ agency: agency.name, agentcode: agency.agentCode, commissionpct: Number(agency.commissionPct || 0), cancancel: agency.canCancel !== false, user }]);
  }

  if (PROXY.includes(method)) {
    const p = clean(params);
    return [{ json: { route: 'rcm', api: 'web', post: 'plain', method, rcmBody: Object.assign({ method }, p), agency, user } }];
  }

  if (method === 'booking' || method === 'savebooking') {
    const p = clean(params);
    let customer = p.customer;
    if (typeof customer === 'string') { try { customer = JSON.parse(customer); } catch (e) { return respond(null, 'customer must be JSON'); } }
    if (!customer || !String(customer.lastname || '').trim() || !EMAIL_RE.test(String(customer.email || '').trim())) {
      return respond(null, 'customer.lastname and a valid customer.email are required');
    }
    if (![1, 2].includes(Number(p.bookingtype || 2))) return respond(null, 'bookingtype must be 1 (quote) or 2 (booking)');
    /* Staging shares the live RCM: only test hirers (@wakacampa.com) may be booked from here. */
    if (CONFIG.env !== 'live' && !/@wakacampa\.com$/i.test(String(customer.email).trim())) {
      return respond(null, 'Staging only accepts test bookings: the hirer email must end in @wakacampa.com');
    }
    p.customer = customer;
    p.bookingtype = Number(p.bookingtype || 2);
    const agent = { name: String(user.name || ''), email: String(user.email || ''), refNo: String(p.agentrefno || '').slice(0, 50) };
    /* Like RCM's "API: Allow define Collected Amt": only agencies allowed to may set their own collected amount. */
    if (agency.allowCollected && p.agentcollectedamount !== undefined && p.agentcollectedamount !== '' && isFinite(Number(p.agentcollectedamount))) agent.collected = Number(p.agentcollectedamount);
    /* Whatever the caller sent is dropped first. The agency is taken from the signed session or key, never from the request. */
    ['agentname', 'agentemail', 'agentrefno', 'agentcollectedamount', 'campaigncode', 'referralid'].forEach(k => delete p[k]);

    if (CONFIG.agentMode === 'agent') {
      /* RCM holds the Agency and the Agent. It then works out the commission and the collected
         amount from the agency's own rate, so neither is sent and no payment is posted.
         agentcollectedamount goes only when the agency is allowed to override RCM's figure -
         RCM's own guidance is to leave the field out entirely otherwise. */
      p.agentcode = String(agency.agentCode || '').slice(0, 20);
      if (agent.name) p.agentname = agent.name.slice(0, 60);
      if (agent.email) p.agentemail = agent.email.slice(0, 80);
      if (agent.refNo) p.agentrefno = agent.refNo;
      if (agent.collected !== undefined) p.agentcollectedamount = agent.collected;
      if (p.remark) p.remark = String(p.remark).slice(0, 250);
    } else {
      /* Booked as Waka Campa. The agency exists only as text in the booking notes. */
      const agencyLabel = String(agency.name).toUpperCase().includes('(' + String(agency.agentCode).toUpperCase() + ')') ? agency.name : `${agency.name} (${agency.agentCode})`;
      const label = `Agent booking: ${agencyLabel}${agent.refNo ? '. Agent ref ' + agent.refNo : ''}. Booked by ${agent.name || agent.email}.`;
      p.remark = (label + (p.remark ? ' Notes: ' + String(p.remark) : '')).slice(0, 250);
    }
    const display = {
      pickup: String(params.displaypickup || ''), dropoff: String(params.displaydropoff || ''),
      category: String(params.displaycategory || ''), total: Number(params.expectedtotal || 0),
      rental: Number(params.totalrateafterdiscount || 0)
    };
    return [{ json: { route: 'rcm', api: 'web', post: 'booking', method, rcmBody: Object.assign({ method: 'booking' }, p), agency, user, agent, display } }];
  }

  if (['agentbookings', 'bookinginfo', 'cancelbooking'].includes(method)) {
    return [{ json: { route: 'registry', method, params, agency, user } }];
  }

  return respond(null, `Unknown method '${method}'`);
}
