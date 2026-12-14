import { randomBytes } from 'node:crypto';

/**
 * Thin client for the Pterodactyl (and Reviactyl) Application API.
 * Requires an Application API key with read and write access to users and servers,
 * plus read access to nodes and locations.
 */
export class PterodactylError extends Error {
  constructor(status, message, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

const FEATURE_LIMITS = { databases: 1, allocations: 1, backups: 3 };

function limitsFor(plan) {
  return {
    memory: plan.memory_mb,
    swap: 0,
    disk: plan.disk_mb,
    io: 500,
    cpu: plan.cpu_pct,
    threads: null,
    oom_disabled: false,
  };
}

export class PterodactylClient {
  constructor({ baseUrl, apiKey, fetchImpl = fetch }) {
    if (!baseUrl || !apiKey) throw new Error('PterodactylClient needs baseUrl and apiKey');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
  }

  async request(method, path, body) {
    const res = await this.fetch(`${this.baseUrl}/api/application${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: 'Application/vnd.pterodactyl.v1+json',
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const message = data?.errors?.[0]?.detail ?? `Pterodactyl request failed (${res.status})`;
      throw new PterodactylError(res.status, message, data);
    }
    return data;
  }

  /** Every item of a paginated list endpoint. */
  async listAll(path) {
    const items = [];
    for (let page = 1; ; page++) {
      const sep = path.includes('?') ? '&' : '?';
      const data = await this.request('GET', `${path}${sep}per_page=100&page=${page}`);
      items.push(...data.data.map((d) => d.attributes));
      if (!data.meta?.pagination || page >= data.meta.pagination.total_pages) return items;
    }
  }

  /**
   * Every egg on the panel, with the Docker images it can run and its default startup command.
   * Nests and eggs come back together, so the nest name is kept with each egg.
   */
  async listEggs() {
    const eggs = [];
    for (let page = 1; ; page++) {
      const data = await this.request('GET', `/nests?include=eggs&per_page=100&page=${page}`);
      for (const nest of data.data) {
        for (const egg of nest.attributes.relationships?.eggs?.data ?? []) {
          const a = egg.attributes;
          eggs.push({
            id: a.id,
            name: a.name,
            nest: nest.attributes.name,
            startup: a.startup ?? '',
            defaultImage: a.docker_image ?? null,
            dockerImages: a.docker_images ?? {},
          });
        }
      }
      if (!data.meta?.pagination || page >= data.meta.pagination.total_pages) return eggs;
    }
  }

  /** Nodes with their capacity and how much of it is already allocated. */
  listNodes() {
    return this.listAll('/nodes');
  }

  /** Locations (the groups nodes belong to), keyed by ID. */
  async listLocations() {
    const locations = await this.listAll('/locations');
    return new Map(locations.map((l) => [l.id, l.short || l.long]));
  }

  /** Unassigned port allocations on a node. */
  async listFreeAllocations(nodeId) {
    const all = await this.listAll(`/nodes/${nodeId}/allocations`);
    return all.filter((a) => !a.assigned);
  }

  /** Returns the panel user ID for an email address, or null. */
  async findUserIdByEmail(email) {
    const data = await this.request('GET', `/users?filter[email]=${encodeURIComponent(email)}`);
    const match = data?.data?.find((u) => u.attributes.email.toLowerCase() === email.toLowerCase());
    return match ? match.attributes.id : null;
  }

  /**
   * Creates a panel user. It gets a random password nobody is shown. Billing never changes panel
   * passwords; the panel's own password is managed in the panel.
   */
  async createUser({ email, name }) {
    const base = email.split('@')[0].replace(/[^a-zA-Z0-9]/g, '').slice(0, 20) || 'customer';
    const username = `${base}${randomBytes(3).toString('hex')}`;
    const [firstName, ...rest] = name.split(' ');
    const data = await this.request('POST', '/users', {
      email,
      username,
      first_name: firstName.slice(0, 60) || 'Customer',
      last_name: rest.join(' ').slice(0, 60) || 'Customer',
      password: randomBytes(24).toString('base64url'),
    });
    return data.attributes.id;
  }

  /** Creates a server on a specific allocation (which fixes its node). Returns { id, identifier }. */
  async createServer({ name, ownerId, plan, build, allocationId }) {
    const data = await this.request('POST', '/servers', {
      name,
      user: ownerId,
      egg: build.eggId,
      docker_image: build.dockerImage,
      startup: build.startup,
      environment: {},
      limits: limitsFor(plan),
      feature_limits: FEATURE_LIMITS,
      allocation: { default: allocationId },
      start_on_completion: true,
    });
    return { id: data.attributes.id, identifier: data.attributes.identifier };
  }

  /** Returns the server's current attributes, including its allocation ID. */
  async getServer(serverId) {
    const data = await this.request('GET', `/servers/${serverId}`);
    return data.attributes;
  }

  /** Applies a plan's limits to an existing server, keeping its allocation. */
  async applyLimits(serverId, plan) {
    const server = await this.getServer(serverId);
    await this.request('PATCH', `/servers/${serverId}/build`, {
      allocation: server.allocation,
      ...limitsFor(plan),
      feature_limits: FEATURE_LIMITS,
    });
  }

  /** Changes a server's egg, Docker image and startup command (the panel's startup endpoint). */
  updateStartup(serverId, { eggId, dockerImage, startup }) {
    return this.request('PATCH', `/servers/${serverId}/startup`, {
      startup,
      environment: {},
      egg: eggId,
      image: dockerImage,
      skip_scripts: true,
    });
  }

  /** Deletes a server from the panel. Its files and data are removed. */
  deleteServer(serverId) {
    return this.request('DELETE', `/servers/${serverId}`);
  }

  suspend(serverId) {
    return this.request('POST', `/servers/${serverId}/suspend`);
  }

  unsuspend(serverId) {
    return this.request('POST', `/servers/${serverId}/unsuspend`);
  }
}
