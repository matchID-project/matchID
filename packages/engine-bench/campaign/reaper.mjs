import { check, hash, digest } from './reframe.mjs';
import { execFileSync } from 'node:child_process';
// Every expiry is a Unix second. An offset from T0 or a count of milliseconds
// falls outside these bounds and is refused before anything is armed.
export const epoch = (t) => Number.isSafeInteger(t) && t >= 1e9 && t < 1e11;
const unixNow = () => Date.now() / 1000;
function validate(scope) {
  check(
    hash(scope.run) &&
      scope.zone === 'fr-par-2' &&
      typeof scope.project === 'string' &&
      scope.project.length > 0 &&
      epoch(scope.expiry),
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
      body.detached === true &&
      hash(body.timer) &&
      digest(body) === id &&
      scope.arm === id,
  );
}
export async function arm(service, scope) {
  validate(scope);
  const timer = await service.install(scope);
  // Read back what was installed. A handle alone proves no expiry.
  check(
    hash(timer) &&
      (await service.active(scope)) === true &&
      (await service.elapses(scope)) === scope.expiry &&
      (await service.independent(scope)) === true,
    'timer',
  );
  const body = { ...scope, timer, detached: true };
  return { ...body, id: digest(body) };
}
export class Reaper {
  constructor(provider, receipt, scope, now = unixNow) {
    validateArm(receipt, scope);
    this.receipt = receipt;
    this.provider = provider;
    this.scope = scope;
    this.now = now;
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
    const mine = [...this.ids.values()]
      .filter((x) => x.slot === slot && this.owns(x))
      .sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind));
    for (const x of mine) {
      // Once frozen, the sweep alone removes resources.
      check(!this.frozen, 'frozen');
      try {
        await this.provider.remove(x);
        this.ids.delete(x.id);
      } catch {
        /* Try the others first. This one stays registered. */
      }
    }
    const survivors = mine.filter((x) => this.ids.has(x.id)).map((x) => x.id);
    if (survivors.length)
      throw Object.assign(Error('release incomplete'), { survivors });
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
        const asked = this.now();
        const proof = await p.independent(this.scope);
        if (
          ['run', 'zone', 'project'].every((k) => proof[k] === this.scope[k]) &&
          proof.complete === true &&
          proof.pending === 0 &&
          kinds.every((k) => proof[k] === 0) &&
          // Taken for this request. Allow 5 s between the two host clocks.
          Number.isFinite(proof.at) &&
          proof.at >= asked - 5 &&
          proof.at <= this.now() + 5
        ) {
          const receipt = {
            ...proof,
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
export function systemTimer(executable, exec = execFileSync, now = unixNow) {
  check(/^\/[\w./-]+$/.test(executable));
  const unit = (scope) => 'bench-expiry-' + scope.run;
  const show = (name, keys) =>
    Object.fromEntries(
      exec(
        '/usr/bin/systemctl',
        [
          'show',
          '--timestamp=unix',
          ...keys.flatMap((k) => ['-p', k]),
          name,
        ],
        { encoding: 'utf8' },
      )
        .split('\n')
        .filter(Boolean)
        .map((line) => [
          line.slice(0, line.indexOf('=')),
          line.slice(line.indexOf('=') + 1),
        ]),
    );
  return {
    install(scope) {
      validate(scope);
      const left = scope.expiry - now();
      check(left > 0 && left <= 86400, 'expiry');
      const args = [
        '--unit=' + unit(scope),
        '--slice=system.slice',
        '--on-calendar=@' + scope.expiry,
        '--timer-property=AccuracySec=1s',
        executable,
        scope.run,
      ];
      exec('/usr/bin/systemd-run', args);
      return digest(args);
    },
    active(scope) {
      const x = show(unit(scope) + '.timer', ['ActiveState', 'Unit']);
      return x.ActiveState === 'active' && x.Unit === unit(scope) + '.service';
    },
    elapses: (scope) =>
      Number(
        /^@(\d+)$/.exec(
          show(unit(scope) + '.timer', ['NextElapseUSecRealtime'])
            .NextElapseUSecRealtime,
        )?.[1],
      ),
    // Neither unit may stop with the supervisor or run in its session slice.
    independent(scope) {
      const own = ['PartOf', 'BindsTo'];
      const timer = show(unit(scope) + '.timer', own),
        job = show(unit(scope) + '.service', [...own, 'Slice', 'ExecStart']);
      return (
        [timer, job].every((x) => own.every((k) => x[k] === '')) &&
        job.Slice === 'system.slice' &&
        job.ExecStart?.includes(
          ' argv[]=' + executable + ' ' + scope.run + ' ;',
        ) === true
      );
    },
  };
}
