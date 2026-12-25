import { check, hash, digest } from './reframe.mjs';
import { execFileSync } from 'node:child_process';
function validate(scope) {
  check(
    hash(scope.run) &&
      scope.zone === 'fr-par-2' &&
      typeof scope.project === 'string' &&
      scope.project.length > 0 &&
      Number.isSafeInteger(scope.expiry) &&
      scope.expiry > 0,
  );
}
const kinds = ['server', 'volume', 'ip', 'rule'];
export function validateArm(receipt, scope) {
  validate(scope);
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
  validate(scope);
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
    for (const x of [...this.ids.values()].sort(
      (a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind),
    ))
      if (x.slot === slot && this.owns(x)) {
        await this.provider.remove(x);
        this.ids.delete(x.id);
      }
  }
  cleanup() {
    return (this.running ??= this.sweep().finally(() => {
      this.running = null;
    }));
  }
  async sweep() {
    let survivors = [],
      errors = [];
    this.frozen = true;
    const p = this.provider;
    await p.freeze(this.scope);
    for (let n = 0; n < 12; n++) {
      const state = await p.inventory(this.scope);
      check(state.complete === true && Array.isArray(state.resources));
      const resources = state.resources.filter((x) => this.owns(x));
      survivors = state.resources
        .filter((x) => x.run === this.scope.run)
        .map((x) => x.id);
      if (!survivors.length && state.pending === 0) {
        const proof = await p.independent(this.scope);
        if (
          proof.complete &&
          proof.pending === 0 &&
          kinds.every((k) => proof[k] === 0) &&
          Number.isFinite(proof.at)
        ) {
          const receipt = {
            ...proof,
            run: this.scope.run,
            errors,
            cost: (await p.cost?.(this.scope)) ?? null,
          };
          await p.close?.(receipt);
          return receipt;
        }
      }
      for (const x of resources.sort(
        (a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind),
      )) {
        try {
          await p.remove(x);
        } catch {
          errors.push({ id: x.id, attempt: n + 1 });
        }
      }
      await p.pause();
    }
    const incident = { survivors, errors, run: this.scope.run };
    await p.incident?.(incident);
    throw Object.assign(Error('cleanup unverified'), incident);
  }
}
export async function detached(reaper, clock) {
  await clock.until(reaper.scope.expiry);
  return reaper.cleanup();
}

// A scoped provider command speaks JSON on stdin/stdout. Invoke it without a
// shell so neither provider IDs nor project names become command options.
export function provider(command) {
  check(command.startsWith('/'));
  const api = { pause: () => new Promise((done) => setTimeout(done, 1000)) };
  for (const op of [
    'record',
    'freeze',
    'inventory',
    'remove',
    'independent',
    'cost',
    'close',
    'incident',
  ])
    api[op] = (value) =>
      JSON.parse(
        execFileSync(command, [op], {
          input: JSON.stringify(value),
          timeout: 15000,
          stdio: ['pipe', 'pipe', 'ignore'],
        }),
      );
  return api;
}
export function systemTimer(executable, exec = execFileSync) {
  check(executable.startsWith('/'));
  let unit;
  return {
    install(scope) {
      validate(scope);
      unit = 'bench-expiry-' + scope.run;
      const args = [
        '--unit=' + unit,
        '--on-calendar=@' + scope.expiry,
        '--timer-property=AccuracySec=1s',
        executable,
        scope.run,
      ];
      exec('/usr/bin/systemd-run', args);
      return digest(args);
    },
    active: () =>
      exec('/usr/bin/systemctl', ['is-active', unit + '.timer'], {
        encoding: 'utf8',
      }).trim() === 'active',
    independent: () =>
      exec(
        '/usr/bin/systemctl',
        ['show', '-p', 'PartOf', '--value', unit + '.timer'],
        { encoding: 'utf8' },
      ).trim() === '',
  };
}
