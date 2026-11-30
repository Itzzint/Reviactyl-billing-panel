// Orchestrates billing changes together with the Pterodactyl panel.
// Database state is always committed first; panel calls follow. A failed panel call is stored
// on the subscription (provision_error) and retried by the renewal job, never silently dropped.
import { randomInt } from 'node:crypto';
import * as billing from './billing.js';
import * as auth from './auth.js';
import { BillingError, userRowById } from './billing.js';

// ---------------------------------------------------------------------------
// Nodes (locations) from the panel
// ---------------------------------------------------------------------------

/** Free capacity on a node, or null when the panel does not check overallocation (-1). */
function freeOf(total, overallocate, allocated) {
  if (overallocate < 0) return null;
  return Math.max(0, Math.round(total * (1 + overallocate / 100) - allocated));
}

/**
 * Every node on the panel, with its free capacity and whether it can take a new server now.
 * A node is unavailable when it is in maintenance or has no free port. Unavailable nodes are
 * still listed so the UI can show them, but they cannot be chosen.
 */
export async function listNodes(ptero) {
  const [nodes, locations] = await Promise.all([ptero.listNodes(), ptero.listLocations()]);
  return Promise.all(
    nodes.map(async (n) => {
      const allocated = n.allocated_resources ?? { memory: 0, disk: 0 };
      const freePorts = (await ptero.listFreeAllocations(n.id)).length;
      let unavailableReason = null;
      if (n.maintenance_mode) unavailableReason = 'Under maintenance';
      else if (freePorts === 0) unavailableReason = 'No free ports';
      return {
        id: n.id,
        name: n.name,
        locationId: n.location_id,
        locationName: locations.get(n.location_id) ?? `Location ${n.location_id}`,
        freeMemoryMb: freeOf(n.memory, n.memory_overallocate, allocated.memory),
        freeDiskMb: freeOf(n.disk, n.disk_overallocate, allocated.disk),
        freePorts,
        available: unavailableReason === null,
        unavailableReason,
      };
    })
  );
}

/** Which resource a node is short of for a plan ('memory' or 'disk'), or null when it has room. */
function shortageFor(node, plan) {
  if (node.freeMemoryMb !== null && node.freeMemoryMb < plan.memoryMb) return 'memory';
  if (node.freeDiskMb !== null && node.freeDiskMb < plan.diskMb) return 'disk';
  return null;
}

/** Refuses a chosen node that does not exist, is unavailable or has no room for the plan. */
async function validatePlacement(ptero, plan, nodeId) {
  const node = (await listNodes(ptero)).find((n) => n.id === nodeId);
  if (!node) throw new BillingError(400, 'That location does not exist on the panel');
  if (!node.available) throw new BillingError(409, `${node.name} is unavailable: ${node.unavailableReason.toLowerCase()}`);
  const short = shortageFor(node, plan);
  if (short) throw new BillingError(409, `${node.name} does not have enough free ${short} for ${plan.name}`);
}

/** Picks a random node that is available and has room for the plan. */
async function randomNode(ptero, plan) {
  const fitting = (await listNodes(ptero)).filter((n) => n.available && shortageFor(n, plan) === null);
  if (fitting.length === 0) throw new BillingError(409, `No location has room for ${plan.name} right now`);
  return fitting[randomInt(fitting.length)].id;
}

// ---------------------------------------------------------------------------
// Panel users and servers
// ---------------------------------------------------------------------------

export async function ensurePanelUser(db, ptero, userRow) {
  if (userRow.pterodactyl_user_id != null) return userRow.pterodactyl_user_id;
  const id =
    (await ptero.findUserIdByEmail(userRow.email)) ??
    (await ptero.createUser({ email: userRow.email, name: userRow.name }));
  billing.setPterodactylUser(db, userRow.id, id);
  return id;
}

/** Makes the panel match an active subscription: creates its server, or unsuspends it. */
export async function syncSubscription(db, ptero, subscriptionId) {
  const sub = billing.subscriptionById(db, subscriptionId);
  if (!sub || sub.status !== 'active') return { ok: true, skipped: true };
  try {
    if (sub.ptero_server_id == null) {
      if (sub.node_id == null) throw new Error('No location was chosen for this plan');
      const user = userRowById(db, sub.user_id);
      const owner = await ensurePanelUser(db, ptero, user);
      const ports = await ptero.listFreeAllocations(sub.node_id);
      if (ports.length === 0) throw new Error(`Location ${sub.node_id} has no free ports`);
      const server = await ptero.createServer({
        name: `${sub.plan.name} · ${user.email}`.slice(0, 100),
        ownerId: owner,
        plan: sub.plan,
        allocationId: ports[0].id,
      });
      billing.setServerState(db, subscriptionId, {
        serverId: server.id,
        identifier: server.identifier,
        suspended: false,
        error: null,
      });
    } else if (sub.suspended) {
      await ptero.unsuspend(sub.ptero_server_id);
      billing.setServerState(db, subscriptionId, { suspended: false, error: null });
    }
    return { ok: true };
  } catch (err) {
    billing.setServerState(db, subscriptionId, { error: err.message });
    return { ok: false, error: err.message };
  }
}

async function applyPlanToServer(db, ptero, subscriptionId) {
  const sub = billing.subscriptionById(db, subscriptionId);
  if (!sub || sub.ptero_server_id == null) return { ok: true, skipped: true };
  try {
    await ptero.applyLimits(sub.ptero_server_id, sub.plan);
    billing.setServerState(db, subscriptionId, { error: null });
    return { ok: true };
  } catch (err) {
    billing.setServerState(db, subscriptionId, { error: err.message });
    return { ok: false, error: err.message };
  }
}

async function suspendServer(db, ptero, subscriptionId, serverId) {
  if (serverId == null) return { ok: true, skipped: true };
  try {
    await ptero.suspend(serverId);
    billing.setServerState(db, subscriptionId, { suspended: true, error: null });
    return { ok: true };
  } catch (err) {
    billing.setServerState(db, subscriptionId, { error: err.message });
    return { ok: false, error: err.message };
  }
}

// ---------------------------------------------------------------------------
// Entry points used by the HTTP layer and the renewal job
// ---------------------------------------------------------------------------

export async function purchase(db, ptero, user, input, now = Date.now()) {
  const plan = billing.getPlan(db, input.planId);
  if (!plan.purchasable) {
    throw new BillingError(409, `${plan.name} is ${plan.statusText} and cannot be purchased right now`);
  }
  let nodeId;
  if (plan.placement === 'fixed') {
    const asked = input.nodeId;
    if (asked != null && asked !== '' && Number(asked) !== plan.nodeId) {
      throw new BillingError(400, 'This plan is placed on a fixed node, so the location cannot be changed');
    }
    nodeId = plan.nodeId;
    await validatePlacement(ptero, plan, nodeId);
  } else if (plan.placement === 'random' || input.nodeId === 'random') {
    nodeId = await randomNode(ptero, plan);
  } else {
    nodeId = Number(input.nodeId);
    if (!Number.isInteger(nodeId) || nodeId <= 0) throw new BillingError(400, 'Choose a location for your server');
    await validatePlacement(ptero, plan, nodeId);
  }

  const result = billing.purchase(db, user, { ...input, nodeId }, now);
  const provisioning = result.activated ? await syncSubscription(db, ptero, result.subscriptionId) : null;
  return { ...result, provisioning };
}

export async function changePlan(db, ptero, userId, input, now = Date.now()) {
  const result = billing.changePlan(db, userId, input, now);
  if (result.type === 'applied') {
    const sub = billing.getSubscription(db, userId);
    const provisioning = await applyPlanToServer(db, ptero, sub.id);
    return { ...result, provisioning };
  }
  return result;
}

export async function cancel(db, ptero, userId, now = Date.now()) {
  const result = billing.cancelSubscription(db, userId, now);
  if (result.type === 'ended') {
    const sub = billing.getSubscription(db, userId);
    await suspendServer(db, ptero, sub.id, result.serverId);
  }
  return result;
}

/** Makes the panel match one subscription event produced by a payment. */
async function provisionEvent(db, ptero, event) {
  if (event.subscriptionId == null) return null;
  let provisioning = null;
  if (event.event === 'upgraded') provisioning = await applyPlanToServer(db, ptero, event.subscriptionId);
  if (['activated', 'reactivated', 'upgraded'].includes(event.event)) {
    provisioning = await syncSubscription(db, ptero, event.subscriptionId);
  }
  return provisioning;
}

/**
 * A customer enters a top-up code. The credit is added and it pays any open invoices, which
 * activates purchases, applies upgrades or unsuspends servers in the panel as needed.
 */
export async function redeemCredit(db, ptero, user, code, now = Date.now()) {
  const { events, ...result } = billing.redeemBalanceCoupon(db, user, code, now);
  const paid = [];
  for (const event of events) {
    paid.push({ ...event, provisioning: await provisionEvent(db, ptero, event) });
  }
  return { ...result, events: paid };
}

/**
 * Admin-only reset of a customer's billing password. Sets a new random password, returned once for
 * the admin to pass on. Only the billing login changes; the panel password is never touched.
 */
export function resetCustomerPassword(db, actor, userId) {
  billing.requireAdmin(actor);
  const user = userRowById(db, userId);
  if (!user) throw new BillingError(404, 'No such customer');

  const temporaryPassword = auth.generateTemporaryPassword();
  auth.setPassword(db, user.id, temporaryPassword);
  return { email: user.email, temporaryPassword };
}

/** Runs the renewal job: advances billing, then makes the panel match. */
export async function runRenewals(db, ptero, now = Date.now()) {
  const { summary, actions } = billing.processRenewals(db, now);
  for (const action of actions) {
    if (action.type === 'suspend') await suspendServer(db, ptero, action.subscriptionId, action.serverId);
    if (action.type === 'apply-plan') await applyPlanToServer(db, ptero, action.subscriptionId);
  }
  for (const id of billing.subscriptionsNeedingSync(db)) {
    await syncSubscription(db, ptero, id);
  }
  return summary;
}
