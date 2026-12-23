import * as Y from 'yjs';

/** Cuts a Yjs update into updates of about `max` bytes; together, in any order, they are the same update. */
export function splitUpdate(update: Uint8Array, max: number): Uint8Array[] {
  if (update.length <= max) return [update];
  const { structs, ds } = Y.decodeUpdate(update);
  const out: Uint8Array[] = [];
  let run: typeof structs = [];
  let size = 0;
  const flush = () => {
    if (run.length > 0) out.push(encodeRun(run));
    run = [];
    size = 0;
  };
  for (const s of structs) {
    if (s instanceof Y.Skip) continue;
    const n = encodeRun([s]).length;
    const last = run.at(-1);
    if (last !== undefined && (size + n > max || last.id.client !== s.id.client || last.id.clock + last.length !== s.id.clock)) flush();
    run.push(s);
    size += n;
  }
  flush();
  if (ds.clients.size > 0) {
    const e = new Y.UpdateEncoderV1();
    e.writeLen(0);
    e.writeLen(ds.clients.size);
    for (const [client, items] of ds.clients) {
      e.writeLen(client);
      e.writeLen(items.length);
      for (const d of items) {
        e.writeLen(d.clock);
        e.writeLen(d.len);
      }
    }
    out.push(e.toUint8Array());
  }
  return out;
}

function encodeRun(run: ReturnType<typeof Y.decodeUpdate>['structs']): Uint8Array {
  const e = new Y.UpdateEncoderV1();
  const first = run[0]!;
  e.writeLen(1);
  e.writeLen(run.length);
  e.writeClient(first.id.client);
  e.writeLen(first.id.clock);
  for (const s of run) s.write(e, 0);
  e.writeLen(0);
  return e.toUint8Array();
}
