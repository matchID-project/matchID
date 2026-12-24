import { check, hash, digest } from './reframe.mjs';
const kinds = ['server', 'volume', 'ip', 'rule'];
export function validateArm(receipt, scope) {
  const { id, ...body } = receipt;
  check(
    hash(scope.run) &&
      body.run === scope.run &&
      body.project === scope.project &&
      scope.project &&
      body.zone === 'fr-par-2' &&
      body.expiry === scope.expiry &&
      Number.isSafeInteger(body.expiry) &&
      body.detached === true &&
      hash(body.timer) &&
      digest(body) === id &&
      scope.arm === id,
  );
}
export async function arm(service, scope) {
  const timer = await service.install(scope);
  check(
    hash(timer) &&
      (await service.active(timer)) &&
      (await service.independent()),
  );
  const body = { ...scope, timer, detached: true };
  return { ...body, id: digest(body) };
}
export class Reaper {
  constructor(provider, receipt, scope) {
    validateArm(receipt, scope);
    this.receipt = receipt;
    this.provider = provider;
    this.scope = scope;
    this.ids = new Map();
    this.frozen = false;
  }
  owns(x) {
    return (
      x.run === this.scope.run &&
      x.project === this.scope.project &&
      x.zone === this.scope.zone &&
      kinds.includes(x.kind) &&
      typeof x.id === 'string' &&
      x.id.length > 0 &&
      x.temporary === true
    );
  }
  async register(x) {
    check(this.owns(x) && !this.frozen);
    await this.provider.record(x);
    this.ids.set(x.id, x);
  }
  async release(slot) {
    check(slot);
    for (const x of this.ids.values())
      if (x.slot === slot && this.owns(x)) await this.provider.remove(x);
  }
  async cleanup() {
    this.frozen = true;
    const p = this.provider;
    await p.freeze(this.scope);
    for (let n = 0; n < 12; n++) {
      const state = await p.inventory(this.scope);
      check(state.complete === true && Array.isArray(state.resources));
      const resources = state.resources.filter((x) => this.owns(x));
      check(
        !state.resources.some((x) => x.run === this.scope.run && !this.owns(x)),
      );
      if (!resources.length && state.pending === 0) {
        const proof = await p.independent(this.scope);
        if (
          proof.complete &&
          proof.pending === 0 &&
          kinds.every((k) => proof[k] === 0) &&
          Number.isFinite(proof.at)
        )
          return proof;
      }
      for (const x of resources.sort(
        (a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind),
      )) {
        try {
          await p.remove(x);
        } catch {
          /* re-list before retry */
        }
      }
      await p.pause();
    }
    throw Error('cleanup unverified');
  }
}
export async function detached(reaper, clock) {
  await clock.until(reaper.scope.expiry);
  return reaper.cleanup();
}
