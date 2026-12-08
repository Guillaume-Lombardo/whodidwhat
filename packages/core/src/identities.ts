import type { Identity } from './types.js';

/** Interns mailmapped (name, email) pairs into dense ids, in order of first appearance. */
export class IdentityTable {
  private readonly ids = new Map<string, number>();
  readonly list: Identity[] = [];
  /** Identities interned since the last drain(), for streaming output. */
  private fresh: Identity[] = [];

  intern = (name: string, email: string): number => {
    const key = `${name}\0${email}`;
    let id = this.ids.get(key);
    if (id === undefined) {
      id = this.list.length;
      const identity = { id, name, email };
      this.ids.set(key, id);
      this.list.push(identity);
      this.fresh.push(identity);
    }
    return id;
  };

  /** Id of an already interned identity. */
  lookup(name: string, email: string): number | undefined {
    return this.ids.get(`${name}\0${email}`);
  }

  get(id: number): Identity {
    const identity = this.list[id];
    if (!identity) throw new Error(`unknown identity ${String(id)}`);
    return identity;
  }

  /** Returns the identities created since the previous call. */
  drain(): Identity[] {
    const out = this.fresh;
    this.fresh = [];
    return out;
  }
}
