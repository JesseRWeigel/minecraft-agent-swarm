// src/bot/bulletin.ts
// Shared in-memory team board. All bots run in one Node.js process, so the
// module singleton below is what every bot reads and writes. The structured
// signals (work claims, requests, offers) are the read side the team was
// missing: status alone told a bot what others did, not what they needed.

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface BotStatus {
  name: string;
  action: string;
  position: Vec3Like;
  thought: string;
  health: number;
  food: number;
  timestamp: number;
  /** Current multi-step goal, if any */
  goal?: string;
  /** Result of the last action */
  lastResult?: string;
}

/** What a bot is actively working on. Two claims collide on activity + target. */
export interface WorkClaim {
  activity: string;
  /** Resource or area being worked, e.g. "iron" or "oak_log". */
  target?: string;
  note?: string;
}

/** Something this bot needs from a teammate or the shared stash. */
export interface ResourceRequest {
  resource: string;
  count?: number;
  reason?: string;
}

/** Something this bot has banked or can hand over. */
export interface ResourceOffer {
  resource: string;
  count: number;
  location?: Vec3Like;
}

export interface DuplicateWork {
  name: string;
  claim: WorkClaim;
}

export interface Handoff {
  /** Bot that can supply the resource. */
  from: string;
  /** Bot that asked for it. */
  to: string;
  resource: string;
  offer: ResourceOffer;
  request: ResourceRequest;
}

export interface CoordinationSnapshot {
  duplicates: DuplicateWork[];
  handoffs: Handoff[];
  requests: Array<{ name: string; request: ResourceRequest }>;
}

interface Timed<T> {
  value: T;
  timestamp: number;
}

const STALE_MS = 30_000;
const REQUEST_TTL_MS = 120_000;
const OFFER_TTL_MS = 120_000;
const MAX_REQUEST_LINES = 4;
const MAX_ADVICE_LINES = 4;

function canonical(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

/** "raw_iron", "iron_ore" and "iron" are the same request from the reader's view. */
function resourceKey(value: string): string {
  return canonical(value).replace(/^raw_/, "").replace(/_ore$/, "");
}

function sameResource(left: string, right: string): boolean {
  const a = resourceKey(left);
  const b = resourceKey(right);
  return a.length > 0 && a === b;
}

function formatPosition(position: Vec3Like): string {
  return `(${Math.round(position.x)}, ${Math.round(position.y)}, ${Math.round(position.z)})`;
}

/** The board is a class so tests can own an isolated instance. */
export class BulletinBoard {
  private readonly statuses = new Map<string, BotStatus>();
  private readonly claims = new Map<string, Timed<WorkClaim>>();
  private readonly requests = new Map<string, Timed<ResourceRequest>[]>();
  private readonly offers = new Map<string, Timed<ResourceOffer>[]>();

  /** Update this bot's entry after every decision cycle. */
  updateStatus(status: BotStatus): void {
    if (!status?.name) return;
    this.statuses.set(status.name, status);
  }

  /** Get one bot's status — used by the viewer HUD. */
  getStatus(name: string): BotStatus | undefined {
    return this.statuses.get(name);
  }

  /** Get all teammates' statuses (excludes the requester). */
  getTeamStatus(excludeName: string): BotStatus[] {
    const result: BotStatus[] = [];
    for (const [name, status] of this.statuses) {
      if (name !== excludeName) result.push(status);
    }
    return result;
  }

  /** Format team status for injection into LLM context. */
  formatTeamBulletin(excludeName: string, now = Date.now()): string {
    const teammates = this.getTeamStatus(excludeName);
    if (teammates.length === 0) return "";

    const lines = teammates.map((t) => {
      const age = Math.round((now - t.timestamp) / 1000);
      const stale = age > STALE_MS / 1000 ? " [stale]" : "";
      return `- ${t.name}: ${t.action} at ${formatPosition(t.position)} — "${t.thought}"${stale}`;
    });

    return `\nTEAM STATUS (live):\n${lines.join("\n")}`;
  }

  /** Publish what this bot is doing right now. A missing name or activity clears nothing. */
  claimWork(name: string, claim: WorkClaim, now = Date.now()): void {
    if (!name || !claim?.activity?.trim()) return;
    this.claims.set(name, { value: { ...claim, activity: claim.activity.trim() }, timestamp: now });
  }

  releaseWork(name: string): void {
    this.claims.delete(name);
  }

  getWorkClaim(name: string, now = Date.now()): WorkClaim | undefined {
    const entry = this.claims.get(name);
    if (!entry) return undefined;
    if (now - entry.timestamp > STALE_MS) {
      this.claims.delete(name);
      return undefined;
    }
    return entry.value;
  }

  /** One active request per resource per bot; a new request replaces the old one. */
  requestResource(name: string, request: ResourceRequest, now = Date.now()): void {
    const key = resourceKey(request?.resource ?? "");
    if (!name || !key) return;
    const kept = (this.requests.get(name) ?? []).filter((entry) => resourceKey(entry.value.resource) !== key);
    kept.push({ value: { ...request, resource: request.resource.trim() }, timestamp: now });
    this.requests.set(name, kept);
  }

  clearResourceRequest(name: string, resource: string): void {
    const key = resourceKey(resource);
    const entries = this.requests.get(name);
    if (!entries) return;
    const kept = entries.filter((entry) => resourceKey(entry.value.resource) !== key);
    if (kept.length) this.requests.set(name, kept);
    else this.requests.delete(name);
  }

  /** One active offer per resource per bot; the newest count and location win. */
  offerResource(name: string, offer: ResourceOffer, now = Date.now()): void {
    const key = resourceKey(offer?.resource ?? "");
    if (!name || !key) return;
    const kept = (this.offers.get(name) ?? []).filter((entry) => resourceKey(entry.value.resource) !== key);
    kept.push({ value: { ...offer, resource: offer.resource.trim() }, timestamp: now });
    this.offers.set(name, kept);
  }

  clearResourceOffer(name: string, resource: string): void {
    const key = resourceKey(resource);
    const entries = this.offers.get(name);
    if (!entries) return;
    const kept = entries.filter((entry) => resourceKey(entry.value.resource) !== key);
    if (kept.length) this.offers.set(name, kept);
    else this.offers.delete(name);
  }

  private freshRequests(now: number): Array<{ name: string; request: ResourceRequest }> {
    const result: Array<{ name: string; request: ResourceRequest }> = [];
    for (const [name, entries] of this.requests) {
      const fresh = entries.filter((entry) => now - entry.timestamp <= REQUEST_TTL_MS);
      if (fresh.length) this.requests.set(name, fresh);
      else this.requests.delete(name);
      for (const entry of fresh) result.push({ name, request: entry.value });
    }
    return result;
  }

  private freshOffers(now: number): Array<{ name: string; offer: ResourceOffer }> {
    const result: Array<{ name: string; offer: ResourceOffer }> = [];
    for (const [name, entries] of this.offers) {
      const fresh = entries.filter((entry) => now - entry.timestamp <= OFFER_TTL_MS);
      if (fresh.length) this.offers.set(name, fresh);
      else this.offers.delete(name);
      for (const entry of fresh) result.push({ name, offer: entry.value });
    }
    return result;
  }

  /** All coordination signals relevant to one bot, with expired entries pruned. */
  snapshot(excludeName: string, now = Date.now()): CoordinationSnapshot {
    const duplicates: DuplicateWork[] = [];
    const ownClaim = this.getWorkClaim(excludeName, now);
    const ownTarget = ownClaim?.target ? resourceKey(ownClaim.target) : "";
    if (ownClaim && ownTarget) {
      for (const [name, entry] of this.claims) {
        if (name === excludeName || now - entry.timestamp > STALE_MS) continue;
        const other = entry.value;
        if (canonical(other.activity) !== canonical(ownClaim.activity)) continue;
        if (!other.target || resourceKey(other.target) !== ownTarget) continue;
        duplicates.push({ name, claim: other });
      }
    }

    const allRequests = this.freshRequests(now);
    const requests = allRequests.filter((entry) => entry.name !== excludeName);
    const myRequests = allRequests.filter((entry) => entry.name === excludeName);
    const offers = this.freshOffers(now);
    const myOffers = offers.filter((entry) => entry.name === excludeName);
    const otherOffers = offers.filter((entry) => entry.name !== excludeName);

    const handoffs: Handoff[] = [];
    const seen = new Set<string>();
    const addHandoff = (from: string, to: string, offer: ResourceOffer, request: ResourceRequest): void => {
      const key = `${from}|${to}|${resourceKey(request.resource)}`;
      if (seen.has(key)) return;
      seen.add(key);
      handoffs.push({ from, to, resource: request.resource, offer, request });
    };
    for (const offer of otherOffers) {
      for (const request of myRequests) {
        if (sameResource(offer.offer.resource, request.request.resource)) {
          addHandoff(offer.name, excludeName, offer.offer, request.request);
        }
      }
    }
    for (const request of requests) {
      for (const offer of myOffers) {
        if (sameResource(offer.offer.resource, request.request.resource)) {
          addHandoff(excludeName, request.name, offer.offer, request.request);
        }
      }
    }

    return { duplicates, handoffs, requests };
  }

  /** Structured prompt addition: what teammates need, where work overlaps, what can be handed over. */
  formatCoordinationAdvice(excludeName: string, now = Date.now()): string {
    const { duplicates, handoffs, requests } = this.snapshot(excludeName, now);
    const sections: string[] = [];

    if (requests.length) {
      const lines = requests.slice(0, MAX_REQUEST_LINES).map(({ name, request }) => {
        const count = request.count ? ` x${request.count}` : "";
        const reason = request.reason ? ` (${request.reason})` : "";
        return `- ${name} needs ${request.resource}${count}${reason}`;
      });
      sections.push(`TEAM REQUESTS:\n${lines.join("\n")}`);
    }

    if (duplicates.length) {
      const lines = duplicates
        .slice(0, MAX_ADVICE_LINES)
        .map(
          ({ name, claim }) =>
            `- ${name} is already ${claim.activity}${claim.target ? ` ${claim.target}` : ""}; pick another target or support them`,
        );
      sections.push(`AVOID DUPLICATE WORK:\n${lines.join("\n")}`);
    }

    if (handoffs.length) {
      const lines = handoffs
        .slice(0, MAX_ADVICE_LINES)
        .map(
          (handoff) =>
            `- ${handoff.from} has ${handoff.offer.count} ${handoff.offer.resource}` +
            `${handoff.offer.location ? ` at ${formatPosition(handoff.offer.location)}` : ""}` +
            ` for ${handoff.to} — collect it or ask for a handoff`,
        );
      sections.push(`HANDOFF OPPORTUNITIES:\n${lines.join("\n")}`);
    }

    return sections.length ? `\n${sections.join("\n\n")}` : "";
  }
}

const RESOURCE_TOKENS = [
  "iron",
  "gold",
  "diamond",
  "coal",
  "copper",
  "redstone",
  "lapis",
  "stone",
  "cobblestone",
  "wood",
  "logs",
  "log",
  "sand",
  "gravel",
  "dirt",
  "wheat",
  "carrot",
  "potato",
];

function canonicalTarget(value: string): string {
  return canonical(value).replace(/^raw_/, "").replace(/_ore$/, "");
}

function paramTarget(params: Record<string, unknown>): string | undefined {
  for (const key of ["blockType", "block", "item", "material", "resource", "crop"]) {
    const value = params[key];
    if (typeof value === "string" && canonicalTarget(value)) return canonicalTarget(value);
  }
  return undefined;
}

function goalTarget(goal: string | undefined): string | undefined {
  if (!goal) return undefined;
  const lower = goal.toLowerCase();
  for (const token of RESOURCE_TOKENS) {
    if (new RegExp(`\\b${token}\\b`).test(lower)) return canonicalTarget(token);
  }
  return undefined;
}

function makeClaim(activity: string, target?: string): WorkClaim {
  return target ? { activity, target } : { activity };
}

/**
 * Turn a decision into the claim worth broadcasting. Logistics and survival
 * actions are deliberately absent: two bots eating or walking to the stash is
 * not duplicated work. An unrecognised action releases a stale claim.
 */
export function inferWorkClaim(decision: {
  action: string;
  params?: Record<string, unknown>;
  goal?: string;
}): WorkClaim | null {
  const action = canonical(decision.action ?? "");
  const params = decision.params ?? {};
  const fallback = goalTarget(decision.goal);

  if (action === "mine_block" || action === "mine" || action === "mine_ore") {
    return makeClaim("mining", paramTarget(params) ?? fallback);
  }
  if (action === "gather_wood" || action === "chop_wood" || action === "collect_wood") {
    return makeClaim("gathering", paramTarget(params) ?? "wood");
  }
  if (action === "craft" || action === "craft_item") {
    return makeClaim("crafting", paramTarget(params) ?? fallback);
  }
  if (action === "build_shelter" || action === "place_block" || action === "build" || action === "build_bed") {
    return makeClaim("building", paramTarget(params) ?? fallback);
  }
  if (action === "farm" || action === "plant" || action === "harvest") {
    return makeClaim("farming", paramTarget(params) ?? fallback);
  }
  if (action === "attack" || action === "neural_combat") {
    return makeClaim("fighting");
  }
  return null;
}

// Module singleton used by the running bots. The class above is exported so a
// test can build a board without touching the live one.
const defaultBoard = new BulletinBoard();

export const updateBulletin = (status: BotStatus): void => defaultBoard.updateStatus(status);
export const getBotStatus = (name: string): BotStatus | undefined => defaultBoard.getStatus(name);
export const getTeamStatus = (excludeName: string): BotStatus[] => defaultBoard.getTeamStatus(excludeName);
export const formatTeamBulletin = (excludeName: string, now = Date.now()): string =>
  defaultBoard.formatTeamBulletin(excludeName, now);
export const claimWork = (name: string, claim: WorkClaim, now = Date.now()): void =>
  defaultBoard.claimWork(name, claim, now);
export const releaseWork = (name: string): void => defaultBoard.releaseWork(name);
export const requestResource = (name: string, request: ResourceRequest, now = Date.now()): void =>
  defaultBoard.requestResource(name, request, now);
export const clearResourceRequest = (name: string, resource: string): void =>
  defaultBoard.clearResourceRequest(name, resource);
export const offerResource = (name: string, offer: ResourceOffer, now = Date.now()): void =>
  defaultBoard.offerResource(name, offer, now);
export const clearResourceOffer = (name: string, resource: string): void =>
  defaultBoard.clearResourceOffer(name, resource);
export const getCoordinationSnapshot = (excludeName: string, now = Date.now()): CoordinationSnapshot =>
  defaultBoard.snapshot(excludeName, now);
export const formatCoordinationAdvice = (excludeName: string, now = Date.now()): string =>
  defaultBoard.formatCoordinationAdvice(excludeName, now);
