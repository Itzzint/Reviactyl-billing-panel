// Orchestrates billing changes together with the Pterodactyl panel.
// Database state is always committed first; panel calls follow. A failed panel call is stored
// on the subscription (provision_error) and retried by the renewal job, never silently dropped.
import { randomInt } from 'node:crypto';
import * as billing from './billing.js';
import * as auth from './auth.js';
import { audit } from './audit.js';
import { serverSuspendedText, serverDeletedText, invoiceIssuedText, invoiceReminderText } from './notify.js';
import { PterodactylError } from './pterodactyl.js';
import { BillingError, userRowById } from './billing.js';

// ---------------------------------------------------------------------------
// Nodes (locations) from the panel
// ---------------------------------------------------------------------------

/** Eggs the admin can choose for a plan, with their Docker images and default startup command. */
export async function listEggs(ptero) {
  return ptero.listEggs();
}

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
      // The egg the customer chose at purchase; older subscriptions use the plan's default egg.
      const build = {
        eggId: sub.ptero_egg_id ?? sub.plan.ptero_egg_id,
        dockerImage: sub.ptero_docker_image ?? sub.plan.ptero_docker_image,
        startup: sub.ptero_startup ?? sub.plan.ptero_startup,
      };
      const server = await ptero.createServer({
        name: `${sub.plan.name} · ${user.email}`.slice(0, 100),
        ownerId: owner,
        plan: sub.plan,
        build,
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
    // The new plan may not offer the egg the server uses: switch to its first egg.
    const options = JSON.parse(sub.plan.egg_options || '[]');
    const current = sub.ptero_egg_id ?? sub.plan.ptero_egg_id;
    if (options.length > 0 && !options.some((o) => o.eggId === current)) {
      await ptero.updateStartup(sub.ptero_server_id, options[0]);
      billing.setSubscriptionEgg(db, subscriptionId, options[0]);
    }
    billing.setServerState(db, subscriptionId, { error: null });
    return { ok: true };
  } catch (err) {
    billing.setServerState(db, subscriptionId, { error: err.message });
    return { ok: false, error: err.message };
  }
}

async function suspendServer(db, ptero, subscriptionId, serverId, now = Date.now()) {
  if (serverId == null) return { ok: true, skipped: true };
  try {
    await ptero.suspend(serverId);
    billing.setServerState(db, subscriptionId, { suspended: true, error: null }, now);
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
  audit(db, actor, 'customer.password_reset', user.email);

  const temporaryPassword = auth.generateTemporaryPassword();
  auth.setPassword(db, user.id, temporaryPassword);
  return { email: user.email, temporaryPassword };
}

/** The customer's active subscription and the egg options of its plan. Refuses when there is no active plan. */
function activeSubscriptionFor(db, userId) {
  const id = billing.subscriptionIdFor(db, userId);
  const sub = id == null ? null : billing.subscriptionById(db, id);
  if (!sub || sub.status !== 'active') throw new BillingError(409, 'Your plan must be active to change its server');
  return sub;
}

/** Customer: switches the server to another egg offered on the current plan. Applied at once, no charge. */
export async function switchEgg(db, ptero, userId, eggId) {
  const sub = activeSubscriptionFor(db, userId);
  const option = JSON.parse(sub.plan.egg_options || '[]').find((o) => o.eggId === eggId);
  if (!option) throw new BillingError(400, 'That egg is not offered on this plan');
  // The panel changes first; the record only follows a successful change.
  if (sub.ptero_server_id != null) await ptero.updateStartup(sub.ptero_server_id, option);
  billing.setSubscriptionEgg(db, sub.id, option);
  return option;
}

/** Customer: puts the server's startup command back to the default of its egg on the panel. */
export async function resetStartup(db, ptero, userId) {
  const sub = activeSubscriptionFor(db, userId);
  if (sub.ptero_server_id == null) throw new BillingError(409, 'Your server is not created yet');
  const eggId = sub.ptero_egg_id ?? sub.plan.ptero_egg_id;
  const egg = (await ptero.listEggs()).find((e) => e.id === eggId);
  if (!egg) throw new BillingError(409, 'The egg for your server is no longer on the panel');
  const current = {
    eggId,
    dockerImage: sub.ptero_docker_image ?? sub.plan.ptero_docker_image,
    startup: egg.startup,
  };
  await ptero.updateStartup(sub.ptero_server_id, current);
  billing.setSubscriptionEgg(db, sub.id, current);
  return current;
}

/** Admin: tries again to create or unsuspend a customer's server after a panel error. */
export async function retryProvisioning(db, ptero, actor, subscriptionId) {
  billing.requireAdmin(actor);
  const sub = billing.subscriptionById(db, subscriptionId);
  if (!sub) throw new BillingError(404, 'No such subscription');
  audit(db, actor, 'subscription.retry', sub.user_id);
  return syncSubscription(db, ptero, subscriptionId);
}

/** Runs the renewal job: advances billing, then makes the panel match. */
/**
 * Deletes servers that have been suspended for longer than their data is kept. Returns how many.
 * A server already gone from the panel counts as deleted.
 */
export async function deleteExpiredServers(db, ptero, now = Date.now(), notify = () => {}) {
  const due = billing.suspendedServersDueForDeletion(db, now - billing.SUSPENDED_DATA_MS);
  let deleted = 0;
  for (const row of due) {
    try {
      try {
        await ptero.deleteServer(row.ptero_server_id);
      } catch (err) {
        if (!(err instanceof PterodactylError && err.status === 404)) throw err;
      }
      billing.setServerDeleted(db, row.id);
      notify(row.user_id, ...Object.values(serverDeletedText()));
      deleted++;
    } catch (err) {
      billing.setServerState(db, row.id, { error: err.message });
    }
  }
  return deleted;
}

export async function runRenewals(db, ptero, now = Date.now(), notify = () => {}) {
  const { summary, actions } = billing.processRenewals(db, now);
  for (const action of actions) {
    if (action.type === 'suspend') {
      const sub = billing.subscriptionById(db, action.subscriptionId);
      await suspendServer(db, ptero, action.subscriptionId, action.serverId, now);
      if (sub) notify(sub.user_id, ...Object.values(serverSuspendedText()));
    }
    if (action.type === 'apply-plan') await applyPlanToServer(db, ptero, action.subscriptionId);
    if (action.type === 'invoice-issued') {
      const text = invoiceIssuedText(db, action.invoiceId);
      if (text) notify(action.userId, text.subject, text.text);
    }
  }
  for (const invoice of billing.invoicesDueSoon(db, now)) {
    const text = invoiceReminderText(db, invoice.id);
    if (text) notify(invoice.user_id, text.subject, text.text);
    billing.markReminded(db, invoice.id, now);
  }
  for (const id of billing.subscriptionsNeedingSync(db)) {
    await syncSubscription(db, ptero, id);
  }
  summary.deleted = await deleteExpiredServers(db, ptero, now, notify);
  return summary;
}
